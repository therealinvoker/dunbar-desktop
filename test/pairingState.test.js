'use strict';

// Unit tests for lib/pairingState.js — the PURE predicate that decides whether a phone is paired with
// this Mac from a userData/backups directory listing (a phone snapshot == a converge/push happened).
// The fs read lives in main.js; this covers the decision with plain arrays.

const test = require('node:test');
const assert = require('node:assert/strict');

const { pairedFromSnapshotNames } = require('../lib/pairingState');
const { backupFileName } = require('../lib/phoneBackup');

test('a real phone snapshot name → paired', () => {
  const name = backupFileName(new Date('2026-07-28T04:33:01.123Z'));
  assert.equal(pairedFromSnapshotNames([name]), true);
});

test('paired when a snapshot sits among unrelated files', () => {
  const name = backupFileName(new Date('2026-01-02T03:04:05.006Z'));
  assert.equal(pairedFromSnapshotNames(['.DS_Store', 'notes.txt', name]), true);
});

test('no snapshot files → not paired', () => {
  assert.equal(pairedFromSnapshotNames(['.DS_Store', 'random.sqlite', 'phone.txt']), false);
});

test('empty / missing directory listing → not paired', () => {
  assert.equal(pairedFromSnapshotNames([]), false);
  assert.equal(pairedFromSnapshotNames(undefined), false);
  assert.equal(pairedFromSnapshotNames(null), false);
});

test('a look-alike name that is not our exact pattern → not paired', () => {
  // Missing the milliseconds group / wrong suffix must NOT count as a snapshot.
  assert.equal(pairedFromSnapshotNames(['phone-2026-07-28T04-33-01Z.sqlite']), false);
  assert.equal(pairedFromSnapshotNames(['phone-2026-07-28T04-33-01-123Z.db']), false);
});
