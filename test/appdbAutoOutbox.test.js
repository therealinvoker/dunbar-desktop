'use strict';

// Tests for the AUTOMATED-OUTBOX ledger in lib/appdb.js — the durable record behind "exactly one
// automatic message per person, and exactly one acknowledgement per request, ever".
//
// The ledger is the only thing standing between a friend and a duplicate "thank you, I've updated your
// information". Everything here is about the ways that duplicate could sneak out: a repeated sweep, a
// relaunch, and — the subtle one — a full-DB sync from the phone, which REPLACES the whole database and
// would recreate an unregistered table empty.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appdb = require('../lib/appdb');

/** A fresh, isolated appdb file per test (initAppDb swaps the module-level handle). */
async function freshDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-outbox-')), 'dunbar.db');
  await appdb.initAppDb(file);
  return file;
}

test('outbox: the FIRST claim wins and every repeat loses', async () => {
  await freshDb();

  assert.strictEqual(appdb.claimAutoOutbox('ack', 'tok-1'), true, 'first claim goes ahead');
  assert.strictEqual(appdb.claimAutoOutbox('ack', 'tok-1'), false, 'second claim is refused');
  assert.strictEqual(appdb.claimAutoOutbox('ack', 'tok-1'), false, 'and stays refused');
});

test('outbox: EXACTLY ONCE under a repeated sweep', async () => {
  await freshDb();

  // Simulate the sweep running many times over the same matched request — on view open, after a
  // Discover run, on a re-scan. Only the first pass may send.
  let sends = 0;
  for (let i = 0; i < 25; i += 1) {
    if (appdb.claimAutoOutbox('ack', 'tok-repeat', { personId: 'p1' })) sends += 1;
  }

  assert.strictEqual(sends, 1);
});

test('outbox: the two kinds are independent, and each person/request is its own claim', async () => {
  await freshDb();

  // A person can be auto-REQUESTED and later ACKNOWLEDGED — same subject, different one-shots.
  assert.strictEqual(appdb.claimAutoOutbox('request', 'p1'), true);
  assert.strictEqual(appdb.claimAutoOutbox('ack', 'p1'), true, 'a different kind is a different claim');
  assert.strictEqual(appdb.claimAutoOutbox('request', 'p2'), true, 'a different person is free');
  assert.strictEqual(appdb.claimAutoOutbox('request', 'p1'), false, 'but never the same one twice');
});

test('outbox: a released claim (failed send) can be retried; a kept one cannot', async () => {
  await freshDb();

  assert.strictEqual(appdb.claimAutoOutbox('ack', 'tok-2'), true);
  // The Messages send failed — hand the claim back so a transient error doesn't burn the one-shot.
  appdb.releaseAutoOutbox('ack', 'tok-2');
  assert.strictEqual(appdb.claimAutoOutbox('ack', 'tok-2'), true, 'retry allowed after a release');
  // This time it succeeded, so it must never be retried again.
  assert.strictEqual(appdb.claimAutoOutbox('ack', 'tok-2'), false);
});

test('outbox: rate-cap counting is windowed by sent_at', async () => {
  await freshDb();
  const now = Date.now();

  appdb.claimAutoOutbox('request', 'old', { sentAt: now - 40 * 60 * 60 * 1000 }); // ~40h ago
  appdb.claimAutoOutbox('request', 'recent-1', { sentAt: now - 60 * 60 * 1000 }); // 1h ago
  appdb.claimAutoOutbox('request', 'recent-2', { sentAt: now - 2 * 60 * 60 * 1000 }); // 2h ago
  appdb.claimAutoOutbox('ack', 'other-kind', { sentAt: now });

  const dayAgo = now - 24 * 60 * 60 * 1000;
  assert.strictEqual(appdb.countAutoOutboxSince('request', dayAgo), 2, 'only the in-window requests');
  assert.strictEqual(appdb.countAutoOutboxSince('request', 0), 3, 'all of them from the epoch');
  assert.strictEqual(appdb.countAutoOutboxSince('ack', dayAgo), 1, 'kinds are counted separately');
});

test('outbox: listing refs backs the "never ask the same person twice" filter', async () => {
  await freshDb();

  appdb.claimAutoOutbox('request', 'p1');
  appdb.claimAutoOutbox('request', 'p2');
  appdb.claimAutoOutbox('ack', 'tok-a');

  assert.deepStrictEqual(appdb.listAutoOutboxRefs('request').sort(), ['p1', 'p2']);
  assert.deepStrictEqual(appdb.listAutoOutboxRefs('ack'), ['tok-a']);
});

test('outbox: SURVIVES a full-DB hydrate from the phone', async () => {
  // THE regression this guards. hydrateFromBytes replaces the entire database with the peer's bytes,
  // which carry no desktop-local tables. If this ledger were not registered in
  // SELF_UPDATE_LOCAL_TABLES it would come back EMPTY and every phone sync would re-authorize a
  // duplicate thank-you to every friend already acknowledged.
  await freshDb();
  appdb.claimAutoOutbox('ack', 'tok-synced', { personId: 'p1' });
  appdb.claimAutoOutbox('request', 'p1');

  // A "phone" database: a valid, schema-complete SQLite file that knows nothing of our ledger.
  const peerFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-peer-')), 'peer.db');
  await appdb.initAppDb(peerFile);
  const peerBytes = appdb.exportBytes();

  // Back to the desktop handle, then adopt the peer's bytes.
  await freshDb();
  appdb.claimAutoOutbox('ack', 'tok-synced', { personId: 'p1' });
  appdb.claimAutoOutbox('request', 'p1');
  appdb.hydrateFromBytes(peerBytes);

  assert.strictEqual(
    appdb.claimAutoOutbox('ack', 'tok-synced'),
    false,
    'the acknowledgement claim survived the sync — no duplicate thank-you',
  );
  assert.strictEqual(
    appdb.claimAutoOutbox('request', 'p1'),
    false,
    'the request claim survived too — nobody is auto-asked a second time',
  );
});

test('outbox: garbage refs are refused rather than sharing one row', async () => {
  await freshDb();

  assert.strictEqual(appdb.claimAutoOutbox('ack', ''), false);
  assert.strictEqual(appdb.claimAutoOutbox('ack', null), false);
  assert.strictEqual(appdb.claimAutoOutbox('', 'tok'), false);
});

test('outbox: the ledger is NOT part of the device-sync snapshot', async () => {
  // It describes what THIS Mac has sent. Shipping it to the phone would be meaningless at best and
  // would let a peer's copy overwrite local truth at worst.
  await freshDb();
  appdb.claimAutoOutbox('ack', 'tok-private', { personId: 'p1' });

  const snapshot = JSON.stringify(appdb.readSnapshotJson());

  assert.ok(!snapshot.includes('assistant_auto_outbox'), 'table is absent from the snapshot');
  assert.ok(!snapshot.includes('tok-private'), 'and so is its content');
});
