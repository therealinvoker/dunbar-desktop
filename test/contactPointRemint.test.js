'use strict';

// CONTACT-POINT RE-MINT, the driver of the ~35MB-per-idle-sync loop.
//
// `createSchema()` runs from `hydrateFromBytes`, so the contact-points backfill re-runs on EVERY
// `/sync-push`. It guards with `INSERT OR IGNORE` on a deterministic id — but the row id is not the
// thing that has to be unique. The same email can already live under a DIFFERENT id: the calendar
// importer mints `cp_cal_<email>_email_primary`, and an identity merge carries an absorbed person's
// points onto the survivor keeping their original ids. In both cases the id-keyed ignore does not
// fire and the backfill inserts a duplicate — again on every push.
//
// That mattered far beyond a stray row, because `hasSnapshotDelta` (dunbar-app `paired-sync.ts`)
// keys contact points by row id. Nine such duplicates on the real pair made EVERY idle pass a
// non-empty delta, so the phone auto-applied, pushed its whole 17MB DB back, and the hydrate both
// dropped the desktop's digest cache and re-minted the nine — a loop that fed itself and made the
// `/sync-digest.json` probe permanently unable to help.
//
// These tests pin the two halves of the fix: the backfill matches on the normalized VALUE, and the
// dedupe collapses duplicates already written.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');

async function freshDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-remint-')), 'dunbar.db');
  await appdb.initAppDb(file);
}

const run = (sql) => appdb.handle({ op: 'run', sql });
const rows = (sql) => appdb.handle({ op: 'all', sql }).rows;

function addPerson(id, email) {
  run(
    `INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at,email)
     VALUES ('${id}','${id}','XX','inner','weekly','',0,0,'${email}')`,
  );
}

/** Contact-point ids for a person, sorted — the exact granularity `hasSnapshotDelta` compares at. */
function pointIds(personId) {
  return rows(`SELECT id FROM contact_points WHERE person_id = '${personId}' ORDER BY id`).map((r) => r.id);
}

test('contact points: a push hydrate does not re-mint an email already held under another id', async () => {
  await freshDb();
  addPerson('p1', 'ada@example.com');
  // The calendar importer's id scheme — the same email, a different row id. This is the shape that
  // defeated `INSERT OR IGNORE` on the live pair.
  run(
    `INSERT INTO contact_points (id,person_id,kind,value,normalized_key,is_primary,label,created_at)
     VALUES ('cp_cal_ada@example.com_email_primary','p1','email','ada@example.com','ada@example.com',1,NULL,0)`,
  );

  const before = pointIds('p1');
  appdb.hydrateFromBytes(appdb.exportBytes());
  const afterOnePush = pointIds('p1');
  appdb.hydrateFromBytes(appdb.exportBytes());
  const afterTwoPushes = pointIds('p1');

  assert.deepStrictEqual(before, ['cp_cal_ada@example.com_email_primary']);
  assert.deepStrictEqual(afterOnePush, before, 'a push must not add a second row for the same email');
  assert.deepStrictEqual(afterTwoPushes, before, 'and must not accumulate across repeated passes');
});

test('contact points: duplicates already on disk are collapsed to the row the peer also kept', async () => {
  await freshDb();
  addPerson('p1', 'ada@example.com');
  run(
    `INSERT INTO contact_points (id,person_id,kind,value,normalized_key,is_primary,label,created_at)
     VALUES ('cp_cal_ada@example.com_email_primary','p1','email','ada@example.com','ada@example.com',1,NULL,0),
            ('cp_p1_email_primary','p1','email','ada@example.com','ada@example.com',1,NULL,0)`,
  );

  // The dedupe runs from createSchema, so a hydrate (or any open) applies it.
  appdb.hydrateFromBytes(appdb.exportBytes());

  // Lowest id wins the tie, deterministically, so a phone holding only its own copy of this email
  // lands on the SAME surviving id and the two sides stop reading each other as a delta. Against the
  // live pair all nine real duplicates resolved to exactly the row the phone had already kept.
  assert.deepStrictEqual(pointIds('p1'), ['cp_cal_ada@example.com_email_primary']);
});

test('contact points: the backfill still seeds a primary when nothing holds the value yet', async () => {
  // The guard must not disable the backfill itself — a person whose email has no contact point at
  // all still gets one, which is the whole reason this migration exists.
  await freshDb();
  addPerson('p1', 'grace@example.com');

  appdb.hydrateFromBytes(appdb.exportBytes());

  assert.deepStrictEqual(pointIds('p1'), ['cp_p1_email_primary']);
});

test('contact points: a genuinely different email for the same person is left alone', async () => {
  // Over-collapsing would silently drop a handle the user can still see, which is worse than the
  // duplicate this fixes. Only the SAME normalized value may be collapsed.
  await freshDb();
  addPerson('p1', 'ada@example.com');
  run(
    `INSERT INTO contact_points (id,person_id,kind,value,normalized_key,is_primary,label,created_at)
     VALUES ('cp_work','p1','email','ada@work.example','ada@work.example',0,'Work',0)`,
  );

  appdb.hydrateFromBytes(appdb.exportBytes());

  assert.deepStrictEqual(pointIds('p1'), ['cp_p1_email_primary', 'cp_work']);
});

test('contact points: a stable snapshot means the digest survives the push that used to wipe it', async () => {
  // The end-to-end point of the fix. With the re-mint gone, the body the desktop would serve is
  // unchanged by the phone's push, so the digest the phone memoised still matches on the next pass —
  // which is what turns an idle sync from ~35MB into a ~90-byte probe.
  await freshDb();
  addPerson('p1', 'ada@example.com');
  run(
    `INSERT INTO contact_points (id,person_id,kind,value,normalized_key,is_primary,label,created_at)
     VALUES ('cp_cal_ada@example.com_email_primary','p1','email','ada@example.com','ada@example.com',1,NULL,0)`,
  );
  appdb.readSnapshotJson();
  const served = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  appdb.hydrateFromBytes(appdb.exportBytes());
  const afterPush = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.ok(served);
  assert.strictEqual(afterPush, served);
});
