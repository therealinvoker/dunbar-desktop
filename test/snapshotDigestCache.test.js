'use strict';

// UNCHANGED-SYNC PROBE, desktop half. `GET /sync-digest.json` lets a paired phone learn the digest of the
// snapshot we WOULD serve, so an unchanged call-home skips downloading the whole ~17.7MB body. The cache
// behind it is only sound if its validity stamp can never say "unchanged" when the snapshot actually
// moved — a false "unchanged" silently drops a real sync, which is strictly worse than no optimisation.
//
// So the bulk of this file is one shape of test repeated across EVERY table the snapshot carries (plus one
// it deliberately doesn't): mutate, then assert the probe goes quiet. Over-invalidation is fine and
// expected — it costs an unnecessary full transfer. Under-invalidation is the bug class we're guarding.
//
// See the block comment above `snapshotStateStamp` in lib/appdb.js for why
// `dbGeneration : total_changes() : PRAGMA schema_version` is complete.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');
const { snapshotDigest } = require('../lib/snapshotDigest');

/** A fresh, schema-complete desktop DB in a temp dir. */
async function freshDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-digest-')), 'dunbar.db');
  await appdb.initAppDb(file);
  return file;
}

/** Seed one row in every table the snapshot carries, so each per-table mutation below has something to hit. */
function seedEverySyncedTable() {
  const run = (sql) => appdb.handle({ op: 'run', sql });
  run(
    "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at) " +
      "VALUES ('p1','Ada Lovelace','AL','inner','weekly','',0,0)",
  );
  run("INSERT INTO suppressed_identities (key,kind,created_at) VALUES ('namesrc:ada','namesrc',0)");
  run(
    "INSERT INTO touchpoints (id,person_id,kind,detail,occurred_at,source) VALUES ('t1','p1','text','',0,'manual')",
  );
  run(
    "INSERT INTO circles (key,label,short_label,position,cadence_days,created_at,updated_at) " +
      "VALUES ('inner','Inner','In',0,7,0,0)",
  );
  run("INSERT INTO settings (key,value) VALUES ('theme_pref','dark')");
  run(
    "INSERT INTO contact_points (id,person_id,kind,value,normalized_key,is_primary,created_at) " +
      "VALUES ('cp1','p1','email','ada@example.com','ada@example.com',1,0)",
  );
  run(
    "INSERT INTO relationships (id,person_id,name,normalized_name,relationship,source,created_at) " +
      "VALUES ('rel1','p1','Jamie','jamie','wife','assistant',0)",
  );
  run(
    "INSERT INTO person_tags (id,person_id,tag,normalized_key,source,created_at) " +
      "VALUES ('pt1','p1','Engineer','engineer','linkedin',0)",
  );
  run(
    "INSERT INTO shared_circles (id,name,created_by,created_at,my_role,circle_key,op_cursor) " +
      "VALUES ('sc1','Book Club','me',0,'owner','KEY1',0)",
  );
  run(
    "INSERT INTO shared_circle_members (id,shared_circle_id,participant_id,display_name,public_key,role,status,joined_at) " +
      "VALUES ('m1','sc1','me','Me','PUB','owner','active',0)",
  );
  run(
    "INSERT INTO shared_circle_contributions (id,shared_circle_id,contributor_id,name,updated_at,deleted) " +
      "VALUES ('sc1:me:c1','sc1','me','Casey',0,0)",
  );
}

test('digest probe: answers "don\'t know" until a snapshot has actually been served', async () => {
  await freshDb();
  appdb.resetSnapshotDigestCache();

  const beforeAnyServe = JSON.parse(appdb.readSnapshotDigestJson());

  // Nothing has been serialized yet, so there is nothing to vouch for. Null makes the phone do the full
  // fetch — which is what fills the cache. A probe must NEVER serialize just to have an answer.
  assert.strictEqual(beforeAnyServe.digest, null);
  assert.strictEqual(beforeAnyServe.dv, appdb.SNAPSHOT_DIGEST_VERSION);
  assert.strictEqual(beforeAnyServe.v, appdb.SYNC_SNAPSHOT_VERSION);
});

test('digest probe: after a serve, reports the digest of exactly the body that was served', async () => {
  await freshDb();
  seedEverySyncedTable();

  const served = appdb.readSnapshotJson();
  const probed = JSON.parse(appdb.readSnapshotDigestJson());

  assert.strictEqual(probed.digest, snapshotDigest(served));
});

test('digest probe: an unchanged database keeps vouching for the same digest across repeated probes', async () => {
  await freshDb();
  seedEverySyncedTable();
  appdb.readSnapshotJson();

  const first = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  const second = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  const third = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.ok(first);
  assert.strictEqual(second, first);
  assert.strictEqual(third, first);
});

test('digest probe: re-serialising an unchanged database reproduces the identical body (the claim the cache makes)', async () => {
  await freshDb();
  seedEverySyncedTable();

  const first = appdb.readSnapshotJson();
  const second = appdb.readSnapshotJson();

  // The cache asserts "the body I would serve now is the one I digested". That is only true if
  // serialisation is deterministic for a fixed database state — pin it.
  assert.strictEqual(second, first);
});

// ── Per-table invalidation ────────────────────────────────────────────────────────────────────────
// Every table the snapshot carries, plus the tombstone-only / settings-only / shared-circle cases that
// don't share one `updated_at` stamping discipline (which is exactly why a max(updated_at)+counts signal
// was rejected in favour of SQLite's own total_changes()).

const MUTATIONS = [
  [
    'people insert',
    "INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at) VALUES ('p2','Grace','G','inner','weekly','',0,0)",
  ],
  ['people update', "UPDATE people SET note = 'hello' WHERE id = 'p1'"],
  ['people delete', "DELETE FROM people WHERE id = 'p1'"],
  [
    'suppressed_identities insert (a permanent delete propagating)',
    "INSERT INTO suppressed_identities (key,kind,created_at) VALUES ('namesrc:grace','namesrc',1)",
  ],
  [
    'touchpoints insert',
    "INSERT INTO touchpoints (id,person_id,kind,detail,occurred_at,source) VALUES ('t2','p1','call','',1,'manual')",
  ],
  ['touchpoints delete', "DELETE FROM touchpoints WHERE id = 't1'"],
  [
    'circles insert',
    "INSERT INTO circles (key,label,short_label,position,cadence_days,created_at) VALUES ('close','Close','Cl',1,30,0)",
  ],
  ['circles reorder', "UPDATE circles SET position = 5, updated_at = 99 WHERE key = 'inner'"],
  // TOMBSTONE-ONLY: a soft delete writes nothing but deleted_at. It must invalidate, or a circle deleted
  // on the Mac would never disappear on the phone — one of the lost-sync bugs this session already fixed.
  ['circles TOMBSTONE only (soft delete)', "UPDATE circles SET deleted_at = 123 WHERE key = 'inner'"],
  // SETTINGS-ONLY: theme, name order, and every shared-circle mapping/tomb live here as bare key/value
  // rows with no timestamp column at all.
  ['settings insert', "INSERT INTO settings (key,value) VALUES ('name_order','last_first')"],
  ['settings update', "UPDATE settings SET value = 'light' WHERE key = 'theme_pref'"],
  ['settings delete', "DELETE FROM settings WHERE key = 'theme_pref'"],
  [
    'settings shared-circle MAPPING (makes a column read as shared)',
    "INSERT INTO settings (key,value) VALUES ('shared_circle_for:inner','sc1')",
  ],
  [
    'settings shared-circle DELETE TOMB (vetoes auto-join)',
    "INSERT INTO settings (key,value) VALUES ('shared_circle_deleted:sc1','1')",
  ],
  [
    'contact_points insert',
    "INSERT INTO contact_points (id,person_id,kind,value,normalized_key,is_primary,created_at) VALUES ('cp2','p1','phone','+15550100','15550100',0,0)",
  ],
  [
    'relationships insert',
    "INSERT INTO relationships (id,person_id,name,normalized_name,relationship,source,created_at) VALUES ('rel2','p1','Kim','kim','sister','assistant',0)",
  ],
  [
    'person_tags insert',
    "INSERT INTO person_tags (id,person_id,tag,normalized_key,source,created_at) VALUES ('pt2','p1','Berlin','berlin','location',0)",
  ],
  // SHARED-CIRCLE REGISTRY: rides the snapshot so a paired device auto-joins. A wiped/stale registry is
  // another bug already fixed the hard way, so its changes must never be missed.
  [
    'shared_circles registry insert',
    "INSERT INTO shared_circles (id,name,created_by,created_at,my_role,circle_key,op_cursor) VALUES ('sc2','Climbing','me',0,'owner','KEY2',0)",
  ],
  ['shared_circles registry rename', "UPDATE shared_circles SET name = 'Reading Club' WHERE id = 'sc1'"],
  ['shared_circles registry delete', "DELETE FROM shared_circles WHERE id = 'sc1'"],
  [
    'shared_circle_members roster insert',
    "INSERT INTO shared_circle_members (id,shared_circle_id,participant_id,display_name,public_key,role,status,joined_at) VALUES ('m2','sc1','peer','Peer','PUB2','member','active',0)",
  ],
  [
    'shared_circle_members roster status change',
    "UPDATE shared_circle_members SET status = 'removed' WHERE id = 'm1'",
  ],
  // POOLED CONTRIBUTIONS do NOT ride the JSON snapshot, so this write cannot change the served body — yet
  // it still invalidates, because the stamp watches the DATABASE rather than guessing which tables matter.
  // That's the conservative direction on purpose: the cost is one unnecessary full pass.
  [
    'shared_circle_contributions insert (not even in the snapshot — still invalidates)',
    "INSERT INTO shared_circle_contributions (id,shared_circle_id,contributor_id,name,updated_at,deleted) VALUES ('sc1:me:c2','sc1','me','Robin',5,0)",
  ],
  [
    'shared_circle_contributions TOMBSTONE only',
    "UPDATE shared_circle_contributions SET deleted = 1, updated_at = 7 WHERE id = 'sc1:me:c1'",
  ],
];

for (const [label, sql] of MUTATIONS) {
  test(`digest probe: ${label} invalidates the cached digest`, async () => {
    await freshDb();
    seedEverySyncedTable();
    appdb.readSnapshotJson();
    const cachedBefore = JSON.parse(appdb.readSnapshotDigestJson()).digest;

    appdb.handle({ op: 'run', sql });

    const cachedAfter = JSON.parse(appdb.readSnapshotDigestJson()).digest;

    assert.ok(cachedBefore, 'a digest was cached before the mutation');
    assert.strictEqual(cachedAfter, null, 'the mutation must make the probe answer "don\'t know"');
  });
}

test('digest probe: every mutation that DOES change the snapshot produces a different digest after the next serve', async () => {
  await freshDb();
  seedEverySyncedTable();
  const before = snapshotDigest(appdb.readSnapshotJson());

  // Walk the snapshot-carried mutations on ONE database, re-serving after each, and collect the digests.
  const digests = [];
  for (const [label, sql] of MUTATIONS) {
    if (label.startsWith('shared_circle_contributions')) continue; // deliberately not in the snapshot
    try {
      appdb.handle({ op: 'run', sql });
    } catch {
      // A later mutation may reference a row an earlier delete removed; a no-op write is fine here, the
      // per-table tests above are what pin invalidation.
      continue;
    }
    digests.push(snapshotDigest(appdb.readSnapshotJson()));
  }

  const unchangedFromStart = digests.filter((d) => d === before);

  assert.ok(digests.length > 10, 'exercised the snapshot-carried mutations');
  assert.deepStrictEqual(unchangedFromStart, [], 'no mutation left the snapshot digest untouched');
});

test('digest probe: a rolled-back transaction still invalidates (over-invalidation is the safe direction)', async () => {
  await freshDb();
  seedEverySyncedTable();
  appdb.readSnapshotJson();

  appdb.handle({ op: 'begin' });
  appdb.handle({ op: 'run', sql: "INSERT INTO settings (key,value) VALUES ('scratch','1')" });
  appdb.handle({ op: 'rollback' });

  const afterRollback = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  // SQLite's total_changes() counts the rolled-back row too, so we conservatively forget a digest that
  // was in fact still valid. That costs one full transfer; the alternative risks skipping a real sync.
  assert.strictEqual(afterRollback, null);
});

test('digest probe: a schema migration invalidates even though it changes no rows', async () => {
  await freshDb();
  seedEverySyncedTable();
  appdb.readSnapshotJson();
  const stampBefore = appdb.snapshotStateStamp();

  // The app view runs createSchema/migrations through the IPC bridge on every boot. An ADD COLUMN adds a
  // field to every row of the emitted snapshot while touching zero rows, so total_changes() alone would
  // miss it — PRAGMA schema_version is what catches this.
  appdb.handle({ op: 'run', sql: 'ALTER TABLE people ADD COLUMN probe_only_col TEXT' });

  const stampAfter = appdb.snapshotStateStamp();
  const afterMigration = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.notStrictEqual(stampAfter, stampBefore);
  assert.strictEqual(afterMigration, null);
});

test('digest probe: hydrating from peer bytes re-prices the cache instead of leaving it empty', async () => {
  // THE BUG THAT MADE THE PROBE USELESS IN PRODUCTION. Every paired pass ends with the phone pushing its
  // DB here, and a hydrate replaces the handle — so the cache `/sync-snapshot.json` had filled seconds
  // earlier was destroyed within the same pass, every pass. The device log showed the cycle verbatim:
  // snapshot served → `/sync-push` → hydrating → next probe `digest: null` → another 17.7MB transfer,
  // with the phone's gate ARMED the whole time and nothing to match against. The pre-hydrate digest must
  // still NOT survive (the handle really did change), but the probe has to have a fresh answer.
  await freshDb();
  seedEverySyncedTable();
  appdb.readSnapshotJson();
  const cachedBefore = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  appdb.hydrateFromBytes(appdb.exportBytes());

  const cachedAfter = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.ok(cachedBefore);
  assert.ok(cachedAfter, 'a hydrate must leave the probe able to answer, not force another full transfer');
  assert.strictEqual(cachedAfter, snapshotDigest(appdb.readSnapshotJson()));
});

test('digest probe: the digest served after a hydrate is the one the NEXT snapshot body would hash to', async () => {
  // The round trip the phone actually performs: probe, then (on a miss) pull, and compare. Whatever the
  // probe vouches for has to be exactly what a `/sync-snapshot.json` fetch would produce for the same
  // state, or the phone can never get a hit no matter how correct its own gate is.
  await freshDb();
  seedEverySyncedTable();
  appdb.readSnapshotJson();
  appdb.hydrateFromBytes(appdb.exportBytes());

  const probed = JSON.parse(appdb.readSnapshotDigestJson());
  const pulled = appdb.readSnapshotJson();

  assert.strictEqual(probed.digest, snapshotDigest(pulled));
  assert.strictEqual(probed.dv, appdb.SNAPSHOT_DIGEST_VERSION);
});

test('digest probe: a desktop write after the hydrate still invalidates (no stale vouching)', async () => {
  // The refill must not become a way to vouch for a state the DB has since left — the iMessage importer
  // and the app view both write between passes, and each of those genuinely changes the body.
  await freshDb();
  seedEverySyncedTable();
  appdb.readSnapshotJson();
  appdb.hydrateFromBytes(appdb.exportBytes());

  const afterHydrate = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  appdb.handle({ op: 'run', sql: "UPDATE people SET note = 'imported' WHERE id = 'p1'" });
  const afterWrite = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.ok(afterHydrate);
  assert.strictEqual(afterWrite, null);
});

test('digest probe: a re-serve after a mutation re-arms the cache with the NEW digest', async () => {
  await freshDb();
  seedEverySyncedTable();
  const firstBody = appdb.readSnapshotJson();

  appdb.handle({ op: 'run', sql: "UPDATE people SET note = 'changed' WHERE id = 'p1'" });
  const whileStale = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  const secondBody = appdb.readSnapshotJson();
  const afterReserve = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.strictEqual(whileStale, null);
  assert.strictEqual(afterReserve, snapshotDigest(secondBody));
  assert.notStrictEqual(snapshotDigest(secondBody), snapshotDigest(firstBody));
});

test('digest probe: the stamp is a generation:changes:schema triple that advances on every write', async () => {
  await freshDb();

  const initial = appdb.snapshotStateStamp();
  appdb.handle({ op: 'run', sql: "INSERT INTO settings (key,value) VALUES ('k','1')" });
  const afterWrite = appdb.snapshotStateStamp();
  appdb.handle({ op: 'run', sql: "UPDATE settings SET value = '2' WHERE key = 'k'" });
  const afterUpdate = appdb.snapshotStateStamp();

  assert.match(initial, /^\d+:\d+:\d+$/);
  assert.notStrictEqual(afterWrite, initial);
  assert.notStrictEqual(afterUpdate, afterWrite);
});

// ── Real ~17MB phone snapshot ─────────────────────────────────────────────────────────────────────
// The synthetic fixtures above are a few rows; production is ~4,700 people and ~8,400 touchpoints. These
// run against an actual phone backup when one is present on this machine (they're user-local files, not
// committed), because the whole point of the endpoint is the behaviour at 17MB.

/** Newest `phone-*.sqlite` backup on this machine, or null when none exists (CI / a fresh checkout). */
function findPhoneBackup() {
  const dir = path.join(os.homedir(), 'Library', 'Application Support', 'Dunbar', 'backups');
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('phone-') && f.endsWith('.sqlite'))
      .sort();
    if (files.length === 0) return null;
    return path.join(dir, files[files.length - 1]);
  } catch {
    return null;
  }
}

test('digest probe: on a real ~17MB phone snapshot, an unchanged database is vouched for and any edit invalidates', async (t) => {
  const backup = findPhoneBackup();
  if (!backup) {
    t.skip('no local phone-*.sqlite backup to test against');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-digest-real-'));
  const file = path.join(dir, 'dunbar.db');
  fs.copyFileSync(backup, file);
  await appdb.initAppDb(file);

  const body = appdb.readSnapshotJson();
  const vouched = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  appdb.handle({ op: 'run', sql: "INSERT INTO settings (key,value) VALUES ('probe_only_key','1')" });
  const afterEdit = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.ok(body.length > 1_000_000, `expected a multi-MB real snapshot, got ${body.length} chars`);
  assert.strictEqual(vouched, snapshotDigest(body));
  assert.strictEqual(afterEdit, null);
});

test('digest probe: a real 17MB snapshot survives the push round trip with the SAME digest', async (t) => {
  // The property the whole optimisation rests on, at production size. A paired pass ends with the phone
  // pushing its DB back, so the digest the phone memoised (of the body it just pulled) is only useful if
  // the desktop still vouches for that exact string AFTER hydrating those bytes. It does: `SELECT *`
  // returns rowid order and a sql.js export/import preserves rowids, so an unchanged database re-serialises
  // to identical bytes. That is what turns the refill above into a hit on the very NEXT pass rather than
  // the one after it — and if it ever stopped holding, the phone would silently full-pull forever again.
  const backup = findPhoneBackup();
  if (!backup) {
    t.skip('no local phone-*.sqlite backup to test against');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-digest-roundtrip-'));
  const file = path.join(dir, 'dunbar.db');
  fs.copyFileSync(backup, file);
  await appdb.initAppDb(file);

  const served = snapshotDigest(appdb.readSnapshotJson());
  appdb.hydrateFromBytes(appdb.exportBytes());
  const afterPush = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  appdb.hydrateFromBytes(appdb.exportBytes());
  const afterSecondPush = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.strictEqual(afterPush, served, 'the phone offers the digest of the body it pulled — it must match');
  assert.strictEqual(afterSecondPush, served, 'and stay matched, or the steady state would last one pass');
});

test('digest probe: answering a probe on a real snapshot is orders of magnitude cheaper than serialising one', async (t) => {
  const backup = findPhoneBackup();
  if (!backup) {
    t.skip('no local phone-*.sqlite backup to test against');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-digest-cost-'));
  const file = path.join(dir, 'dunbar.db');
  fs.copyFileSync(backup, file);
  await appdb.initAppDb(file);
  appdb.readSnapshotJson(); // arm the cache the way a real full sync does

  const serializeStart = process.hrtime.bigint();
  appdb.readSnapshotJson();
  const serializeMs = Number(process.hrtime.bigint() - serializeStart) / 1e6;
  const probeStart = process.hrtime.bigint();
  appdb.readSnapshotDigestJson();
  const probeMs = Number(process.hrtime.bigint() - probeStart) / 1e6;

  // The whole design rests on the probe NOT serialising. A generous 10× margin keeps this from flaking on
  // a loaded machine while still failing loudly if someone makes the probe serialise.
  assert.ok(
    probeMs * 10 < serializeMs,
    `probe (${probeMs.toFixed(2)}ms) should be far cheaper than a serialize (${serializeMs.toFixed(2)}ms)`,
  );
});

// ── STARTUP WARM ─────────────────────────────────────────────────────────────────────────────────
// The cache is module state, so it starts empty on every launch, and until the warm existed the only
// things that filled it happened INSIDE a sync pass (a snapshot serve, and the post-hydrate refill).
// So the FIRST probe of every session answered `digest: null`, the phone read that as "no basis for
// comparison", and pulled the whole body it already had. Observed 2026-08-20: desktop up at 07:26:30,
// and the 07:30 pass went `digest: null` → 23.9MB served → push. The pull was pure waste.

test('digest warm: a cold process can answer the FIRST probe instead of forcing a full pull', async () => {
  // The regression this exists to prevent. `resetSnapshotDigestCache()` reproduces the one state a
  // freshly-launched desktop is in: schema-complete, data loaded, nothing serialized yet.
  await freshDb();
  seedEverySyncedTable();
  appdb.resetSnapshotDigestCache();

  const coldProbe = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  const warmed = appdb.warmSnapshotDigestCache();
  const warmProbe = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.strictEqual(coldProbe, null, 'precondition: a cold cache really does answer "don\'t know"');
  assert.strictEqual(warmed.ok, true);
  assert.ok(warmProbe, 'the first probe after a warm must carry a digest, or the phone re-pulls for nothing');
});

test('digest warm: vouches for exactly the body a snapshot fetch would serve', async () => {
  // A warmed digest is only useful if it is the SAME string the phone would compute over a real pull —
  // it memoises the digest of a body it downloaded, so anything else can never produce a hit.
  await freshDb();
  seedEverySyncedTable();
  appdb.resetSnapshotDigestCache();

  appdb.warmSnapshotDigestCache();
  const probed = JSON.parse(appdb.readSnapshotDigestJson());

  assert.strictEqual(probed.digest, snapshotDigest(appdb.readSnapshotJson()));
  assert.strictEqual(probed.dv, appdb.SNAPSHOT_DIGEST_VERSION);
});

test('digest warm: a write after the warm still invalidates — warming cannot vouch for a state we left', async () => {
  // The safety property. Warming earlier must not become a way to keep vouching once the DB moves: a
  // digest that outlived its state would let the phone SKIP a pull it needed, which is data loss rather
  // than wasted bytes. The warm goes through the same stamped `readSnapshotJson` a serve does, so the
  // ordinary invalidation applies to it unchanged.
  await freshDb();
  seedEverySyncedTable();
  appdb.resetSnapshotDigestCache();

  appdb.warmSnapshotDigestCache();
  const afterWarm = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  appdb.handle({ op: 'run', sql: "UPDATE people SET note = 'written after the warm' WHERE id = 'p1'" });
  const afterWrite = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.ok(afterWarm);
  assert.strictEqual(afterWrite, null);
});

test('digest warm: is idempotent and leaves the same digest a repeated warm would', async () => {
  await freshDb();
  seedEverySyncedTable();
  appdb.resetSnapshotDigestCache();

  appdb.warmSnapshotDigestCache();
  const first = JSON.parse(appdb.readSnapshotDigestJson()).digest;
  appdb.warmSnapshotDigestCache();
  const second = JSON.parse(appdb.readSnapshotDigestJson()).digest;

  assert.ok(first);
  assert.strictEqual(second, first);
});

test('digest warm: reports failure rather than throwing when there is no database to read', () => {
  // Called during startup, immediately before the sync server binds — so it must never be the thing
  // that fails a launch. A dead warm degrades to the pre-warm behaviour (probe answers null).
  //
  // A FRESH MODULE INSTANCE is how we reach the one state that matters: `db` is module-scoped, so this
  // is literally the process-launch condition, warmed before `initAppDb()` has run.
  delete require.cache[require.resolve('../lib/appdb')];
  const coldModule = require('../lib/appdb');
  delete require.cache[require.resolve('../lib/appdb')];

  const warmed = coldModule.warmSnapshotDigestCache();

  assert.strictEqual(warmed.ok, false);
  assert.strictEqual(JSON.parse(coldModule.readSnapshotDigestJson()).digest, null);
});

test('digest warm: costs one serialize on a production-size database', async (t) => {
  // Prices the thing we added to startup, at real size, so a regression that makes it dramatically more
  // expensive is visible. The budget is deliberately loose — this is a cost record, not a perf gate.
  const backup = findPhoneBackup();
  if (!backup) {
    t.skip('no local phone-*.sqlite backup to test against');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-digest-warm-'));
  const file = path.join(dir, 'dunbar.db');
  fs.copyFileSync(backup, file);
  await appdb.initAppDb(file);
  appdb.resetSnapshotDigestCache();

  const warmed = appdb.warmSnapshotDigestCache();

  assert.strictEqual(warmed.ok, true);
  assert.ok(
    warmed.ms < 5000,
    `a startup warm should cost one serialize, not ${warmed.ms}ms — it runs before the sync server binds`,
  );
});
