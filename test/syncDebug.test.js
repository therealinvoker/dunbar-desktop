'use strict';

// Desktop half of the phone's `userDataVersion` diagnostic (X-Dunbar-Sync-Debug). The phone measures
// which foreground job advances the counter that gates its cheap /sync-digest.json probe, but it logs on
// the PHONE — and this terminal is the only log we can read. These cases cover what a human must be able
// to conclude from one glance: what moved the gate, which job moved it, whether the movement arrived
// inline or asynchronously (a completely different fix), and why the probe was or wasn't offered.

const test = require('node:test');
const assert = require('node:assert/strict');

const { REPEAT_QUIET_MS, noteSyncDebug, resetSyncDebug } = require('../lib/clientIdentity');

const CLEAN = 'fg=0; def=0; init=0; gate=armed; v=7; merged=7';
const CULPRIT = 'fg=2; def=0; init=0; gate=withheld; v=41; merged=39; job=backfillContactThumbnails:2';

test.beforeEach(() => resetSyncDebug());

test('names the job that moved the gate, and the comparison that withheld the probe', () => {
  const result = noteSyncDebug(CULPRIT, { now: 1000, remote: '192.168.1.42' });

  assert.equal(result.level, 'log');
  assert.match(result.line, /moved userDataVersion by 2 inline, 0 deferred/);
  assert.match(result.line, /digest gate: withheld \(version now 41, last merged at 39\)/);
  assert.match(result.line, /moved by: backfillContactThumbnails:2/);
});

test('calls out a dead total_changes() when no suppressed rows were ever counted', () => {
  // `rows=0` after a pass that applied a ~24k-row snapshot means SQLite's row counter isn't reaching the
  // phone's store — which disables the async-delivery credit AND the watermark reseat at once. That is a
  // different fix from either of them, so the log has to say it rather than leave it to be inferred.
  const result = noteSyncDebug(`${CULPRIT}; rows=0`, { now: 1000 });

  assert.match(result.line, /suppressed rows counted so far: 0 — total_changes\(\) is NOT reaching the store/);
});

test('reports a healthy suppressed-row count without the warning', () => {
  const result = noteSyncDebug(`${CULPRIT}; rows=24202`, { now: 1000 });

  assert.match(result.line, /suppressed rows counted so far: 24202/);
  assert.doesNotMatch(result.line, /NOT reaching the store/);
});

test('names the counted TABLE and says to trust it over the job attribution', () => {
  // The two attributions disagreed on the device and the job one was wrong: a calendar-import `settings`
  // write delivered a tick late was reported against `syncDailyNudgeFromSettings`, a job that writes
  // nothing, and the search went to the notification code for a round. The log has to say which of the two
  // to believe, because reading them as equally reliable is exactly what cost that round.
  const result = noteSyncDebug(`${CULPRIT}; tbl=settings:2`, { now: 1000 });

  assert.match(result.line, /tables actually counted: settings:2 — trust this over "moved by"/);
});

test('reports every counted table so two writers are both visible', () => {
  const result = noteSyncDebug(`${CULPRIT}; tbl=settings:2; tbl=people:1`, { now: 1000 });

  assert.match(result.line, /tables actually counted: settings:2, people:1/);
});

test('says nothing about tables when an older bundle omits the field', () => {
  const result = noteSyncDebug(CULPRIT, { now: 1000 });

  assert.doesNotMatch(result.line, /tables actually counted/);
});

test('says nothing about suppressed rows when an older bundle omits the field', () => {
  const result = noteSyncDebug(CULPRIT, { now: 1000 });

  assert.doesNotMatch(result.line, /suppressed rows/);
});

test('reports a clean, armed pass so a good result is visible too', () => {
  const result = noteSyncDebug(CLEAN, { now: 1000 });

  assert.equal(result.level, 'log');
  assert.match(result.line, /moved userDataVersion by 0 inline, 0 deferred/);
  assert.match(result.line, /digest gate: armed/);
  assert.match(result.line, /moved by: nothing/);
});

test('lists every mover when more than one job wrote', () => {
  const result = noteSyncDebug('fg=4; def=0; gate=withheld; job=pullSharedCircles:1; job=autoSyncContacts:3', {
    now: 1000,
  });

  assert.match(result.line, /moved by: pullSharedCircles:1, autoSyncContacts:3/);
});

test('BANNERS deferred movement, because that redirects the fix from the jobs to store.ts', () => {
  const result = noteSyncDebug('fg=0; def=4; gate=withheld; v=12; merged=8', { now: 1000 });

  assert.equal(result.level, 'warn');
  assert.match(result.line, /SYNC SUPPRESSION IS LEAKING/);
  assert.match(result.line, /\+4 AFTER its suppression scope closed/);
});

test('does NOT banner a zero deferred delta — that is the suppression working', () => {
  const result = noteSyncDebug(CLEAN, { now: 1000 });

  assert.equal(result.level, 'log');
  assert.doesNotMatch(result.line, /LEAKING/);
});

test('stays silent when the header is absent, since that only means a non-debug build', () => {
  assert.equal(noteSyncDebug(undefined, { now: 1000 }), null);
  assert.equal(noteSyncDebug('', { now: 1000 }), null);
  assert.equal(noteSyncDebug(null, { now: 1000 }), null);
});

test('logs once per pass rather than once per request', () => {
  const first = noteSyncDebug(CLEAN, { now: 1000 });
  const duplicate = noteSyncDebug(CLEAN, { now: 2000 });

  assert.ok(first);
  assert.equal(duplicate, null);
});

test('re-logs the same value once the quiet window has passed', () => {
  noteSyncDebug(CLEAN, { now: 1000 });

  const later = noteSyncDebug(CLEAN, { now: 1000 + REPEAT_QUIET_MS + 1 });

  assert.ok(later);
});

test('always logs a CHANGED diagnostic immediately, since that is the new observation', () => {
  noteSyncDebug(CLEAN, { now: 1000 });

  const changed = noteSyncDebug(CULPRIT, { now: 1001 });

  assert.ok(changed);
  assert.match(changed.line, /moved by: backfillContactThumbnails:2/);
});

test('tolerates a malformed value without throwing, reporting what it could parse', () => {
  const result = noteSyncDebug('garbage without fields', { now: 1000 });

  assert.equal(result.level, 'log');
  assert.match(result.line, /moved userDataVersion by \?/);
  assert.match(result.line, /digest gate: \?/);
});

test('collapses a CR/LF a malformed sender slipped in, so the log cannot be split', () => {
  const result = noteSyncDebug('fg=1;\r\ndef=0; gate=armed', { now: 1000 });

  assert.ok(!result.line.includes('\r'));
});

test('reads an array-valued header (a repeated header) as one value', () => {
  const result = noteSyncDebug(['fg=1; def=0', 'gate=armed'], { now: 1000 });

  assert.match(result.line, /moved userDataVersion by 1 inline, 0 deferred/);
});
