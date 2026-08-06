'use strict';

// Unit tests for the persisted sync port (node:test, no Electron) — the one file that keeps a phone's
// pairing alive across desktop restarts. Every case here traces to the same live failure: the desktop
// bound a different port than the phone had stored, the phone's direct dial hit a dead socket, and sync
// went silent behind "Couldn't reach your Mac" until the user re-paired by QR.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SYNC_PORT_FILENAME,
  EPHEMERAL_PORT_FLOOR,
  syncPortPath,
  isBindablePort,
  isEphemeralRangePort,
  readPreferredSyncPort,
  writePreferredSyncPort,
  describePersistedSyncPort,
} = require('../lib/syncPort');

/** A throwaway stand-in for Electron's userData directory. */
function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-syncport-'));
}

test('a persisted port is read back on the next launch, so the phone keeps its coords', () => {
  const dir = tempUserData();

  writePreferredSyncPort(dir, 62348);
  const preferred = readPreferredSyncPort(dir);

  assert.equal(preferred, 62348);
});

test('a bound port is persisted even when it did NOT move', () => {
  // The old call site skipped the write when the port matched, so a first run whose write failed (or a
  // file deleted underneath us) never got a second chance to record the port a phone is paired to.
  const dir = tempUserData();
  writePreferredSyncPort(dir, 62348);
  fs.rmSync(syncPortPath(dir));

  const rewrote = writePreferredSyncPort(dir, 62348);
  const preferred = readPreferredSyncPort(dir);

  assert.equal(rewrote, true);
  assert.equal(preferred, 62348);
});

test('a first run reports no preference rather than throwing', () => {
  const dir = tempUserData();

  const preferred = readPreferredSyncPort(dir);

  assert.equal(preferred, undefined);
});

test('a malformed or out-of-range file is ignored, never bound', () => {
  const dir = tempUserData();

  fs.writeFileSync(syncPortPath(dir), 'not-a-port');
  const garbage = readPreferredSyncPort(dir);
  fs.writeFileSync(syncPortPath(dir), '99999');
  const tooBig = readPreferredSyncPort(dir);
  fs.writeFileSync(syncPortPath(dir), '0');
  const zero = readPreferredSyncPort(dir);

  assert.equal(garbage, undefined);
  assert.equal(tooBig, undefined);
  assert.equal(zero, undefined);
});

test('surrounding whitespace in the file is tolerated', () => {
  const dir = tempUserData();

  fs.writeFileSync(syncPortPath(dir), '  62348\n');
  const preferred = readPreferredSyncPort(dir);

  assert.equal(preferred, 62348);
});

test('an unwritable location degrades to false instead of crashing the launch', () => {
  // Persistence is an optimisation for the phone's fast path; mDNS still bridges the gap. A launch must
  // never fail because this file could not be written.
  const wrote = writePreferredSyncPort(path.join(os.tmpdir(), 'dunbar-syncport-does-not-exist'), 62348);

  assert.equal(wrote, false);
});

test('a bogus port is refused before it can be written over a good one', () => {
  const dir = tempUserData();
  writePreferredSyncPort(dir, 62348);

  const wroteZero = writePreferredSyncPort(dir, 0);
  const wroteUndefined = writePreferredSyncPort(dir, undefined);
  const preferred = readPreferredSyncPort(dir);

  assert.equal(wroteZero, false);
  assert.equal(wroteUndefined, false);
  assert.equal(preferred, 62348);
});

test('the file lives at userData/sync-server-port and is owner-only', () => {
  const dir = tempUserData();

  writePreferredSyncPort(dir, 62348);
  const stat = fs.statSync(syncPortPath(dir));

  assert.equal(path.basename(syncPortPath(dir)), SYNC_PORT_FILENAME);
  assert.equal(stat.mode & 0o777, 0o600);
});

test('a port MOVE is described as the pairing-breaking event it is', () => {
  // This line is the breadcrumb that later explains a "phone can't reach the Mac" report, so it has to
  // name BOTH ports and say what it costs.
  const moved = describePersistedSyncPort(55432, 62348);

  assert.match(moved, /62348/);
  assert.match(moved, /55432/);
  assert.match(moved, /mDNS/);
});

test('an unchanged rewrite and a first run stay quiet-toned so they cannot cry wolf', () => {
  const unchanged = describePersistedSyncPort(62348, 62348);
  const firstRun = describePersistedSyncPort(62348, undefined);

  assert.match(unchanged, /unchanged/);
  assert.doesNotMatch(unchanged, /→/);
  assert.match(firstRun, /first run/);
  assert.doesNotMatch(firstRun, /→/);
});

test('the ephemeral range is recognised, so a re-stealable port can be called out', () => {
  // `listen(0)` mints from the OS ephemeral range — the same range macOS draws outbound source ports
  // from — which is why a "stable" port picked that way keeps getting squatted while Dunbar is closed.
  const minted = isEphemeralRangePort(55432);
  const reserved = isEphemeralRangePort(EPHEMERAL_PORT_FLOOR - 1);

  assert.equal(minted, true);
  assert.equal(reserved, false);
  assert.equal(isBindablePort(62348), true);
  assert.equal(isBindablePort(70000), false);
});
