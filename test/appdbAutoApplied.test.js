'use strict';

// Tests for the AUTO-APPLY ledger in lib/appdb.js — the durable record behind "the Assistant wrote this
// field on its own, here is what was there before, and here is why it must not write it again".
//
// Human review used to be the thing standing between a friend's reply and the user's address book.
// It isn't any more: a grounded answer is applied automatically. So this ledger carries the weight of
// two promises — every automatic write can be TAKEN BACK, and a write the user took back does not come
// straight back on the next sweep. The cases below are the ways each of those could fail: a repeated
// sweep, a relaunch, an undo followed by another sweep, and a full-DB sync from the phone (which
// REPLACES the whole database and would recreate an unregistered table empty).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');

/** A fresh, isolated appdb file per test (initAppDb swaps the module-level handle). */
async function freshDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-autoapplied-')), 'dunbar.db');
  await appdb.initAppDb(file);
  return file;
}

function run(sql, params) {
  const res = appdb.handle({ op: 'run', sql, params });
  if (res && res.error) throw new Error(res.error);
}

function insertPerson(p) {
  run(
    `INSERT INTO people
       (id, name, initials, circle, cadence, channel_label, email, phone, mailing_address, score,
        contact_anchor_real, anchor_phase_zero, last_contact_at, created_at, hidden,
        birthday_month, birthday_day, birthday_year, message_count, in_contacts, source)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      p.id, p.name || 'Sam', 'S', p.circle || 'friends', p.cadence || 'monthly', '',
      p.email ?? null, p.phone ?? null, p.mailingAddress ?? null, 0, 1, 1,
      p.lastContactAt || 0, p.createdAt || 0, 0,
      p.birthdayMonth ?? null, p.birthdayDay ?? null, p.birthdayYear ?? null, 0, 0, 'seed',
    ],
  );
}

/** The stored values for one person, as the revert writes them. */
function readPerson(id) {
  const res = appdb.handle({
    op: 'all',
    sql: 'SELECT email, phone, mailing_address, birthday_month, birthday_day, birthday_year FROM people WHERE id = ?',
    params: [id],
  });
  return ((res && res.rows) || [])[0] || null;
}

test('auto-applied: the FIRST claim wins and every repeat loses', async () => {
  await freshDb();
  const meta = { token: 'tok-1', field: 'mailing_address', personId: 'p1', prior: '' };

  assert.strictEqual(appdb.claimAutoApplied('tok-1::mailing_address=123 main st', meta), true);
  assert.strictEqual(appdb.claimAutoApplied('tok-1::mailing_address=123 main st', meta), false);
  assert.strictEqual(appdb.claimAutoApplied('tok-1::mailing_address=123 main st', meta), false);
});

test('auto-applied: EXACTLY ONCE under a repeated sweep', async () => {
  await freshDb();
  const sig = 'tok-repeat::birthday=4/12';

  // The sweep re-derives the same answer from the same still-present reply on every pass: view open,
  // after a Discover run, the interval timer, a post-sync trigger. Only the first may write.
  let applies = 0;
  for (let i = 0; i < 25; i += 1) {
    if (appdb.claimAutoApplied(sig, { token: 'tok-repeat', field: 'birthday', personId: 'p1' })) applies += 1;
  }

  assert.strictEqual(applies, 1);
});

test('auto-applied: a released claim (failed apply) is retryable; a kept one is not', async () => {
  await freshDb();
  const sig = 'tok-2::email=sam@example.com';
  const meta = { token: 'tok-2', field: 'email', personId: 'p1' };

  assert.strictEqual(appdb.claimAutoApplied(sig, meta), true);
  // The app view wasn't ready, so the write never happened — hand the claim back.
  appdb.releaseAutoApplied(sig);
  assert.strictEqual(appdb.claimAutoApplied(sig, meta), true, 'retry allowed after a release');
  assert.strictEqual(appdb.claimAutoApplied(sig, meta), false, 'but not once it stuck');
});

test('auto-applied: fields are claimed independently, and a CORRECTED value gets its own claim', async () => {
  await freshDb();

  assert.strictEqual(
    appdb.claimAutoApplied('tok::mailing_address=123 main st', {
      token: 'tok', field: 'mailing_address', personId: 'p1',
    }),
    true,
  );
  assert.strictEqual(
    appdb.claimAutoApplied('tok::birthday=4/12', { token: 'tok', field: 'birthday', personId: 'p1' }),
    true,
    'a different field on the same request is a separate claim',
  );
  // A later message correcting the address normalizes differently → a new signature → still appliable.
  assert.strictEqual(
    appdb.claimAutoApplied('tok::mailing_address=125 main st', {
      token: 'tok', field: 'mailing_address', personId: 'p1',
    }),
    true,
    'a genuine correction is not mistaken for a repeat',
  );
});

test('auto-applied: an unknown field is refused rather than recorded un-revertably', async () => {
  await freshDb();

  // Only fields the revert knows how to put back may be claimed — otherwise we would write something
  // and then be unable to offer the undo we promised.
  assert.strictEqual(appdb.claimAutoApplied('t::nickname=sam', { token: 't', field: 'nickname', personId: 'p1' }), false);
  assert.strictEqual(appdb.claimAutoApplied('t::=x', { token: 't', field: '', personId: 'p1' }), false);
  assert.strictEqual(appdb.claimAutoApplied('', { token: 't', field: 'email', personId: 'p1' }), false);
  assert.strictEqual(appdb.claimAutoApplied('t::email=x', { token: 't', field: 'email', personId: '' }), false);
});

test('undo: RESTORES the previous value of a field that already had one', async () => {
  await freshDb();
  insertPerson({ id: 'p1', mailingAddress: '1 Old Road' });

  const sig = 'tok::mailing_address=2 new road';
  assert.strictEqual(
    appdb.claimAutoApplied(sig, { token: 'tok', field: 'mailing_address', personId: 'p1', prior: '1 Old Road' }),
    true,
  );
  // The apply lands (the repository write, simulated here).
  run('UPDATE people SET mailing_address = ? WHERE id = ?', ['2 New Road', 'p1']);
  assert.strictEqual(readPerson('p1').mailing_address, '2 New Road');

  const res = appdb.revertAutoApplied(sig);

  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.field, 'mailing_address');
  assert.strictEqual(res.personId, 'p1');
  assert.strictEqual(readPerson('p1').mailing_address, '1 Old Road', 'the old address is back');
});

test('undo: CLEARS a field that was empty before — the case the write bridge cannot express', async () => {
  // dunbar-app's updateFriend ignores blank input by design, so a field a friend filled in for the very
  // first time would be un-revertable through that seam. This is why the revert writes the column
  // directly. It is also the COMMON case: automatic requests ask for address + birthday precisely
  // because they're usually missing.
  await freshDb();
  insertPerson({ id: 'p1' }); // no address, no birthday

  const addrSig = 'tok::mailing_address=9 elm st';
  const bdaySig = 'tok::birthday=4/12';
  appdb.claimAutoApplied(addrSig, { token: 'tok', field: 'mailing_address', personId: 'p1', prior: '' });
  appdb.claimAutoApplied(bdaySig, { token: 'tok', field: 'birthday', personId: 'p1', prior: null });
  run('UPDATE people SET mailing_address = ?, birthday_month = ?, birthday_day = ? WHERE id = ?',
    ['9 Elm St', 4, 12, 'p1']);

  assert.strictEqual(appdb.revertAutoApplied(addrSig).ok, true);
  assert.strictEqual(appdb.revertAutoApplied(bdaySig).ok, true);

  const after = readPerson('p1');
  assert.strictEqual(after.mailing_address, null, 'the address is empty again');
  assert.strictEqual(after.birthday_month, null, 'and so is the birthday');
  assert.strictEqual(after.birthday_day, null);
});

test('undo: restores a structured birthday, year and all', async () => {
  await freshDb();
  insertPerson({ id: 'p1', birthdayMonth: 1, birthdayDay: 2, birthdayYear: 1990 });

  const sig = 'tok::birthday=4/12';
  appdb.claimAutoApplied(sig, {
    token: 'tok', field: 'birthday', personId: 'p1', prior: { month: 1, day: 2, year: 1990 },
  });
  run('UPDATE people SET birthday_month = ?, birthday_day = ?, birthday_year = ? WHERE id = ?', [4, 12, null, 'p1']);

  assert.strictEqual(appdb.revertAutoApplied(sig).ok, true);

  const after = readPerson('p1');
  assert.strictEqual(after.birthday_month, 1);
  assert.strictEqual(after.birthday_day, 2);
  assert.strictEqual(after.birthday_year, 1990);
});

test('undo: is idempotent — a second undo changes nothing and reports why', async () => {
  await freshDb();
  insertPerson({ id: 'p1', mailingAddress: '1 Old Road' });
  const sig = 'tok::mailing_address=2 new road';
  appdb.claimAutoApplied(sig, { token: 'tok', field: 'mailing_address', personId: 'p1', prior: '1 Old Road' });
  run('UPDATE people SET mailing_address = ? WHERE id = ?', ['2 New Road', 'p1']);

  assert.strictEqual(appdb.revertAutoApplied(sig).ok, true);
  const second = appdb.revertAutoApplied(sig);

  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.reason, 'already-undone');
  assert.strictEqual(readPerson('p1').mailing_address, '1 Old Road', 'still the reverted value');
});

test('undo: an unknown signature is refused, not silently treated as done', async () => {
  await freshDb();
  const res = appdb.revertAutoApplied('never::seen=this');
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, 'unknown');
});

test('undo: the value taken back can NEVER be re-applied by a later sweep', async () => {
  // THE point of keeping undone rows instead of deleting them. Without this, the reply is still sitting
  // in chat.db, so the very next pass would re-extract the same answer and quietly undo the undo.
  await freshDb();
  insertPerson({ id: 'p1', mailingAddress: '1 Old Road' });
  const sig = 'tok::mailing_address=2 new road';
  const meta = { token: 'tok', field: 'mailing_address', personId: 'p1', prior: '1 Old Road' };

  appdb.claimAutoApplied(sig, meta);
  appdb.revertAutoApplied(sig);

  assert.strictEqual(appdb.claimAutoApplied(sig, meta), false, 'the sweep cannot re-apply it');
  // Not even after many more passes.
  for (let i = 0; i < 10; i += 1) assert.strictEqual(appdb.claimAutoApplied(sig, meta), false);
  assert.strictEqual(readPerson('p1').mailing_address, '1 Old Road', 'the reverted value stands');
});

test('undo: only STILL-UNDOABLE writes are offered, so a row never shows a dead Undo', async () => {
  await freshDb();
  appdb.claimAutoApplied('t1::email=a@b.com', { token: 't1', field: 'email', personId: 'p1' });
  appdb.claimAutoApplied('t1::birthday=4/12', { token: 't1', field: 'birthday', personId: 'p1' });
  appdb.claimAutoApplied('t2::phone=+15551234567', { token: 't2', field: 'phone', personId: 'p2' });

  insertPerson({ id: 'p1' });
  appdb.revertAutoApplied('t1::email=a@b.com');

  const undoable = appdb.listUndoableAutoApplied();
  const byPerson = new Map();
  for (const u of undoable) byPerson.set(u.personId, [...(byPerson.get(u.personId) || []), u.field]);

  assert.deepStrictEqual(byPerson.get('p1'), ['birthday'], 'the undone email is gone from the offer');
  assert.deepStrictEqual(byPerson.get('p2'), ['phone']);
});

test('auto-applied: SURVIVES a full-DB hydrate from the phone', async () => {
  // THE regression this guards. hydrateFromBytes replaces the entire database with the peer's bytes,
  // which carry no desktop-local tables. Unregistered, this ledger would come back EMPTY — the user
  // would lose every undo, AND every value they had already taken back would become eligible to
  // re-apply itself on the next sweep.
  await freshDb();
  const sig = 'tok-synced::mailing_address=2 new road';
  const meta = { token: 'tok-synced', field: 'mailing_address', personId: 'p1', prior: '1 Old Road' };
  appdb.claimAutoApplied(sig, meta);
  appdb.revertAutoApplied(sig);

  // A "phone" database: a valid, schema-complete SQLite file that knows nothing of our ledger.
  const peerFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-peer-')), 'peer.db');
  await appdb.initAppDb(peerFile);
  const peerBytes = appdb.exportBytes();

  await freshDb();
  appdb.claimAutoApplied(sig, meta);
  appdb.revertAutoApplied(sig);
  appdb.hydrateFromBytes(peerBytes);

  assert.strictEqual(appdb.claimAutoApplied(sig, meta), false, 'the undo survived the sync');
});

test('auto-applied: the ledger is NOT part of the device-sync snapshot', async () => {
  // It describes what THIS Mac wrote and what the user took back here. It is not the phone's business.
  await freshDb();
  appdb.claimAutoApplied('tok-private::email=secret@example.com', {
    token: 'tok-private', field: 'email', personId: 'p1', prior: 'old@example.com',
  });

  const snapshot = JSON.stringify(appdb.readSnapshotJson());

  assert.ok(!snapshot.includes('assistant_auto_applied'), 'table is absent from the snapshot');
  assert.ok(!snapshot.includes('old@example.com'), 'and so is the prior value it holds');
});
