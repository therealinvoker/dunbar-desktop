'use strict';

// Desktop half of the "which bundle is the phone running?" header. The three cases the sync
// investigation actually needs to distinguish — a phone on an OTA, a phone on the embedded bundle, and
// a phone that sends no identity at all (i.e. an old bundle) — plus the once-per-pass suppression that
// keeps the log readable.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  NO_IDENTITY,
  REPEAT_QUIET_MS,
  noteClientIdentity,
  normalizeIdentity,
  resetClientIdentity,
} = require('../lib/clientIdentity');

const OTA = 'p=ios; app=1.3.1; build=37; rt=1.3.1; ch=production; ota=019fd3c1-95dd-7b00-bf16-9dc1733ecde4';
const EMBEDDED = 'p=ios; app=1.3.1; build=37; rt=1.3.1; ch=production; ota=embedded';

test.beforeEach(() => resetClientIdentity());

test('logs the reported identity when a phone on an OTA checks in', () => {
  const result = noteClientIdentity(OTA, { now: 1000, remote: '192.168.1.42' });

  assert.equal(result.level, 'log');
  assert.match(result.line, /ota=019fd3c1-95dd-7b00-bf16-9dc1733ecde4/);
  assert.match(result.line, /192\.168\.1\.42/);
});

test('logs the embedded-launch case, which means no OTA has been applied', () => {
  const result = noteClientIdentity(EMBEDDED, { now: 1000 });

  assert.equal(result.level, 'log');
  assert.match(result.line, /ota=embedded/);
});

test('warns unmistakably when a request arrives with NO identity header', () => {
  // The whole point: once a bundle that sends the header has shipped, silence means old bundle.
  const result = noteClientIdentity(undefined, { now: 1000, remote: '192.168.1.42' });

  assert.equal(result.level, 'warn');
  assert.match(result.line, /PHONE SENT NO CLIENT IDENTITY/);
  assert.match(result.line, /OLD BUNDLE/);
});

test('treats a blank header the same as a missing one', () => {
  const result = noteClientIdentity('   ', { now: 1000 });

  assert.match(result.line, /PHONE SENT NO CLIENT IDENTITY/);
});

test('suppresses repeats of the same identity within one pass', () => {
  // One call-home fires a digest probe, then a snapshot pull, then a push — three identical headers.
  const probe = noteClientIdentity(OTA, { now: 1000 });
  const snapshot = noteClientIdentity(OTA, { now: 1200 });
  const push = noteClientIdentity(OTA, { now: 3000 });

  assert.notEqual(probe, null);
  assert.equal(snapshot, null);
  assert.equal(push, null);
});

test('re-logs the same identity once the quiet window has elapsed', () => {
  noteClientIdentity(OTA, { now: 1000 });

  const later = noteClientIdentity(OTA, { now: 1000 + REPEAT_QUIET_MS });

  assert.equal(later.level, 'log');
});

test('shouts when the phone moves from one bundle to another', () => {
  noteClientIdentity(EMBEDDED, { now: 1000 });

  const changed = noteClientIdentity(OTA, { now: 1100 });

  assert.equal(changed.level, 'warn');
  assert.match(changed.line, /PHONE BUNDLE CHANGED/);
  assert.match(changed.line, /was: ota=embedded/);
  assert.match(changed.line, /now: ota=019fd3c1-95dd-7b00-bf16-9dc1733ecde4/);
});

test('a change is never suppressed by the quiet window', () => {
  noteClientIdentity(OTA, { now: 1000 });

  const changed = noteClientIdentity(EMBEDDED, { now: 1001 });

  assert.equal(changed.level, 'warn');
});

test('reports a phone dropping BACK to no identity as a change, not as silence', () => {
  // A rollback to an older bundle mid-investigation must not read as "nothing happened".
  noteClientIdentity(OTA, { now: 1000 });

  const changed = noteClientIdentity(undefined, { now: 1100 });

  assert.equal(changed.level, 'warn');
  assert.match(changed.line, /PHONE BUNDLE CHANGED/);
  assert.match(changed.line, /now: ota=\(none\)/);
});

test('normalizeIdentity flattens a repeated header and strips CR/LF', () => {
  const flattened = normalizeIdentity(['p=ios', 'ota=embedded']);
  const stripped = normalizeIdentity('p=ios\r\nota=embedded');
  const missing = normalizeIdentity(undefined);

  assert.equal(flattened, 'p=ios; ota=embedded');
  assert.equal(stripped, 'p=ios ota=embedded');
  assert.equal(missing, NO_IDENTITY);
});
