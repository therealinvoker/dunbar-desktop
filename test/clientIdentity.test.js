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

// ── PER-PEER SCOPING ─────────────────────────────────────────────────────────
// This server answers two different clients: the phone over the LAN, and this Mac's own app view over
// loopback. The app view sends NO identity header by design (dunbar-app's `clientIdentityHeaders()` is
// empty on web — X-Dunbar-Client is not CORS-safelisted, so sending it would make every app-view sync
// request preflighted and this server 404s the preflight). A process-wide memo read that permanent,
// expected absence as the phone losing its bundle:
//
//   PHONE BUNDLE CHANGED · was: ota=01a01fd9-… · now: ota=(none)
//
// fired immediately before a request from 127.0.0.1, while the only real phone in the log was correctly
// on ota=01a01fd9-… from 192.168.1.176.

test('loopback traffic with no header does not fire the banner — the app view cannot send one', () => {
  const quiet = noteClientIdentity(undefined, { now: 1000, remote: '127.0.0.1' });

  assert.equal(quiet, null, 'absence from loopback is the expected steady state, not a finding');
});

test('loopback traffic does not disturb the phone-s remembered identity', () => {
  // The exact false positive from the log: phone checks in, the app view then probes over loopback, and
  // the phone checks in again on the SAME bundle. Nothing changed, so nothing may be reported as a change.
  const phone = noteClientIdentity(OTA, { now: 1000, remote: '192.168.1.176' });
  const appView = noteClientIdentity(undefined, { now: 1100, remote: '127.0.0.1' });
  const phoneAgain = noteClientIdentity(OTA, { now: 1000 + REPEAT_QUIET_MS, remote: '192.168.1.176' });

  assert.equal(phone.level, 'log');
  assert.equal(appView, null);
  assert.equal(phoneAgain.level, 'log', 're-logged by the quiet window, NOT as a change');
  assert.doesNotMatch(phoneAgain.line, /PHONE BUNDLE CHANGED/);
});

test('IPv6 loopback and IPv4-mapped loopback are both recognised as this Mac', () => {
  assert.equal(noteClientIdentity(undefined, { now: 1000, remote: '::1' }), null);
  assert.equal(noteClientIdentity(undefined, { now: 1100, remote: '::ffff:127.0.0.1' }), null);
});

test('a GENUINE bundle change still fires the banner, and names the client', () => {
  // The signal being protected. Same peer, different bundle — still shouted.
  noteClientIdentity(EMBEDDED, { now: 1000, remote: '192.168.1.176' });

  const changed = noteClientIdentity(OTA, { now: 1100, remote: '192.168.1.176' });

  assert.equal(changed.level, 'warn');
  assert.match(changed.line, /PHONE BUNDLE CHANGED/);
  assert.match(changed.line, /client: 192\.168\.1\.176/);
  assert.match(changed.line, /was: ota=embedded/);
  assert.match(changed.line, /now: ota=019fd3c1-95dd-7b00-bf16-9dc1733ecde4/);
});

test('a real phone that sends no header is STILL reported — absence over the LAN means old bundle', () => {
  // The loopback exemption must not become a blanket "ignore missing headers". On native the header is
  // unconditional, so a LAN request without one is a genuine finding.
  const result = noteClientIdentity(undefined, { now: 1000, remote: '192.168.1.176' });

  assert.equal(result.level, 'warn');
  assert.match(result.line, /PHONE SENT NO CLIENT IDENTITY/);
});

test('an IPv4-mapped address is the same client as its plain form, not a second one', () => {
  noteClientIdentity(OTA, { now: 1000, remote: '192.168.1.176' });

  const mapped = noteClientIdentity(OTA, { now: 1100, remote: '::ffff:192.168.1.176' });

  assert.equal(mapped, null, 'one client, one memo entry — so the quiet window applies');
});

test('two different phones are tracked independently', () => {
  noteClientIdentity(OTA, { now: 1000, remote: '192.168.1.176' });

  const second = noteClientIdentity(EMBEDDED, { now: 1100, remote: '192.168.1.42' });

  assert.equal(second.level, 'log', 'a different peer on a different bundle is not a change');
  assert.doesNotMatch(second.line, /PHONE BUNDLE CHANGED/);
});

test('a loopback request WITH an identity is logged normally', () => {
  // Only ABSENCE is exempt on loopback. If the app view ever does identify itself, that is worth seeing.
  const result = noteClientIdentity('p=web; ota=n/a', { now: 1000, remote: '127.0.0.1' });

  assert.equal(result.level, 'log');
  assert.match(result.line, /ota=n\/a/);
});

test('normalizeIdentity flattens a repeated header and strips CR/LF', () => {
  const flattened = normalizeIdentity(['p=ios', 'ota=embedded']);
  const stripped = normalizeIdentity('p=ios\r\nota=embedded');
  const missing = normalizeIdentity(undefined);

  assert.equal(flattened, 'p=ios; ota=embedded');
  assert.equal(stripped, 'p=ios ota=embedded');
  assert.equal(missing, NO_IDENTITY);
});
