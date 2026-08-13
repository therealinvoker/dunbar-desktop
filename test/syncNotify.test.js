'use strict';

// Desktop sync-completion messaging: count formatting, success/failure copy selection, and the
// native-banner decision. Pure logic, so it runs under plain `node --test` with no Electron.

const test = require('node:test');
const assert = require('node:assert');

const syncNotify = require('../lib/syncNotify');

test('formatCount adds thousands separators and coerces non-finite input to 0', () => {
  assert.strictEqual(syncNotify.formatCount(4213), '4,213');
  assert.strictEqual(syncNotify.formatCount(880), '880');
  assert.strictEqual(syncNotify.formatCount(0), '0');
  assert.strictEqual(syncNotify.formatCount(undefined), '0');
  assert.strictEqual(syncNotify.formatCount(NaN), '0');
});

test('countNoun pairs a formatted magnitude with the right noun form', () => {
  assert.strictEqual(syncNotify.countNoun(1, 'person', 'people'), '1 person');
  assert.strictEqual(syncNotify.countNoun(2, 'person', 'people'), '2 people');
  assert.strictEqual(syncNotify.countNoun(0, 'person', 'people'), '0 people');
  assert.strictEqual(syncNotify.countNoun(4213, 'person', 'people'), '4,213 people');
  // Magnitude only — the caller supplies the direction, so no "-5 people" can ever be rendered.
  assert.strictEqual(syncNotify.countNoun(-5, 'person', 'people'), '5 people');
  assert.strictEqual(syncNotify.countNoun(undefined, 'person', 'people'), '0 people');
});

test('describeSyncDelta reports one phrase per CHANGED count and omits the rest', () => {
  const grew = syncNotify.describeSyncDelta(
    { people: 4214, circles: 8, touchpoints: 5142 },
    { people: 4215, circles: 8, touchpoints: 5442 },
  );
  const unchanged = syncNotify.describeSyncDelta(
    { people: 4213, circles: 8, touchpoints: 240 },
    { people: 4213, circles: 8, touchpoints: 240 },
  );

  assert.deepStrictEqual(grew, ['1 person added', '300 new touchpoints']);
  assert.deepStrictEqual(unchanged, []);
});

test('hasSyncDelta is the boolean "did any count move" gate main.js uses to stay silent', () => {
  // Something moved → worth announcing.
  assert.strictEqual(
    syncNotify.hasSyncDelta(
      { people: 4214, circles: 8, touchpoints: 5142 },
      { people: 4215, circles: 8, touchpoints: 5142 },
    ),
    true,
  );
  // A touchpoint-only move still counts.
  assert.strictEqual(
    syncNotify.hasSyncDelta(
      { people: 4213, circles: 8, touchpoints: 240 },
      { people: 4213, circles: 8, touchpoints: 241 },
    ),
    true,
  );
  // Nothing moved → the routine-background no-op that must stay silent.
  assert.strictEqual(
    syncNotify.hasSyncDelta(
      { people: 4213, circles: 8, touchpoints: 240 },
      { people: 4213, circles: 8, touchpoints: 240 },
    ),
    false,
  );
});

test('buildSyncSuccess reports what the sync CHANGED, singular and plural', () => {
  const one = syncNotify.buildSyncSuccess(
    { people: 4214, circles: 8, touchpoints: 5142 },
    { people: 4215, circles: 8, touchpoints: 5143 },
  );
  const many = syncNotify.buildSyncSuccess(
    { people: 4214, circles: 8, touchpoints: 5142 },
    { people: 4216, circles: 8, touchpoints: 5442 },
  );

  assert.strictEqual(one.title, 'Paired with your phone');
  assert.strictEqual(one.body, '1 person added · 1 new touchpoint');
  assert.strictEqual(many.body, '2 people added · 300 new touchpoints');
});

test('buildSyncSuccess keeps thousands separators on large deltas', () => {
  const { body } = syncNotify.buildSyncSuccess(
    { people: 880, circles: 6, touchpoints: 1000 },
    { people: 4213, circles: 6, touchpoints: 1_234_567 },
  );

  assert.strictEqual(body, '3,333 people added · 1,233,567 new touchpoints');
});

test('buildSyncSuccess drops the counts that did not move (no "0 people added")', () => {
  const peopleOnly = syncNotify.buildSyncSuccess(
    { people: 4214, circles: 8, touchpoints: 5142 },
    { people: 4215, circles: 8, touchpoints: 5142 },
  );
  const touchpointsOnly = syncNotify.buildSyncSuccess(
    { people: 4214, circles: 8, touchpoints: 5142 },
    { people: 4214, circles: 8, touchpoints: 5787 },
  );
  const circlesOnly = syncNotify.buildSyncSuccess(
    { people: 4213, circles: 6, touchpoints: 240 },
    { people: 4213, circles: 8, touchpoints: 240 },
  );

  assert.strictEqual(peopleOnly.body, '1 person added');
  assert.strictEqual(touchpointsOnly.body, '645 new touchpoints');
  assert.strictEqual(circlesOnly.body, '2 circles added');
});

test('buildSyncSuccess says "Already up to date" when NOTHING changed', () => {
  const { title, body } = syncNotify.buildSyncSuccess(
    { people: 4213, circles: 8, touchpoints: 240 },
    { people: 4213, circles: 8, touchpoints: 240 },
  );
  const lonely = syncNotify.buildSyncSuccess({ people: 1 }, { people: 1 });
  const empty = syncNotify.buildSyncSuccess({ people: 0 }, { people: 0 });

  assert.strictEqual(title, 'Paired with your phone');
  // The people total stays as a sanity check that the sync really did read a populated database.
  assert.strictEqual(body, 'Already up to date · 4,213 people');
  assert.strictEqual(lonely.body, 'Already up to date · 1 person');
  assert.strictEqual(empty.body, 'Already up to date · 0 people');
});

test('buildSyncSuccess degrades a shrinking count into honest English, never a negative', () => {
  const { body } = syncNotify.buildSyncSuccess(
    { people: 4215, circles: 8, touchpoints: 5787 },
    { people: 4214, circles: 8, touchpoints: 5142 },
  );
  const mixed = syncNotify.buildSyncSuccess(
    { people: 4214, circles: 8, touchpoints: 5143 },
    { people: 4216, circles: 8, touchpoints: 5142 },
  );

  assert.doesNotMatch(body, /-\d/);
  assert.strictEqual(body, '1 person removed · 645 fewer touchpoints');
  assert.strictEqual(mixed.body, '2 people added · 1 fewer touchpoint');
});

test('buildSyncSuccess tolerates missing before (fresh/zero counts)', () => {
  const { body } = syncNotify.buildSyncSuccess(undefined, { people: 12, circles: 5, touchpoints: 0 });

  assert.strictEqual(body, '12 people added · 5 circles added');
});

test('buildSyncSuccess says "Circles updated" when only circle assignments moved (no count delta)', () => {
  const { title, body } = syncNotify.buildSyncSuccess(
    { people: 4216, circles: 8, touchpoints: 5142 },
    { people: 4216, circles: 8, touchpoints: 5142 },
    { circlesChanged: true },
  );

  assert.strictEqual(title, 'Paired with your phone');
  assert.strictEqual(body, 'Circles updated');
});

test('buildSyncSuccess keeps "Already up to date" when nothing (not even circles) changed', () => {
  const noCircles = syncNotify.buildSyncSuccess(
    { people: 4216, circles: 8, touchpoints: 5142 },
    { people: 4216, circles: 8, touchpoints: 5142 },
    { circlesChanged: false },
  );
  const noOptions = syncNotify.buildSyncSuccess(
    { people: 4216, circles: 8, touchpoints: 5142 },
    { people: 4216, circles: 8, touchpoints: 5142 },
  );

  assert.strictEqual(noCircles.body, 'Already up to date · 4,216 people');
  assert.strictEqual(noOptions.body, 'Already up to date · 4,216 people');
});

test('buildSyncSuccess: counts LEAD — a real delta is reported even when circles also changed', () => {
  const both = syncNotify.buildSyncSuccess(
    { people: 4216, circles: 8, touchpoints: 5142 },
    { people: 4217, circles: 8, touchpoints: 5442 },
    { circlesChanged: true },
  );
  const deltaOnly = syncNotify.buildSyncSuccess(
    { people: 4216, circles: 8, touchpoints: 5142 },
    { people: 4217, circles: 8, touchpoints: 5442 },
  );

  // The count delta wins outright; "Circles updated" is suppressed (the whole-DB circle signal is
  // ambiguous once membership changed), so both read the same delta copy.
  assert.strictEqual(both.body, '1 person added · 300 new touchpoints');
  assert.strictEqual(deltaOnly.body, both.body);
});

test('buildSyncSuccessMessage threads circlesChanged into the composed message body', () => {
  const circlesOnly = syncNotify.buildSyncSuccessMessage(
    { people: 4216, circles: 8, touchpoints: 5142 },
    { people: 4216, circles: 8, touchpoints: 5142 },
    [],
    { circlesChanged: true },
  );

  assert.strictEqual(circlesOnly.kind, 'success');
  assert.strictEqual(circlesOnly.title, 'Paired with your phone');
  assert.strictEqual(circlesOnly.body, 'Circles updated');
  assert.strictEqual(circlesOnly.text, 'Circles updated');
  assert.deepStrictEqual(circlesOnly.details, []);
});

test('formatSyncProgress is determinate with a known total and clamps to 0..100', () => {
  const half = syncNotify.formatSyncProgress(3_332_096, 6_664_192);
  const done = syncNotify.formatSyncProgress(6_664_192, 6_664_192);
  const over = syncNotify.formatSyncProgress(9_000_000, 6_664_192);

  assert.deepStrictEqual(half, { indeterminate: false, percent: 50, received: 3_332_096, total: 6_664_192 });
  assert.strictEqual(done.percent, 100);
  assert.strictEqual(over.percent, 100);
});

test('formatSyncProgress falls back to indeterminate when the total is unknown', () => {
  const unknown = syncNotify.formatSyncProgress(527_504, 0);
  const missing = syncNotify.formatSyncProgress(527_504, undefined);

  assert.deepStrictEqual(unknown, { indeterminate: true, percent: null, received: 527_504, total: 0 });
  assert.strictEqual(missing.indeterminate, true);
  assert.strictEqual(missing.percent, null);
});

test('createSyncProgressThrottle emits the first tick, every ~5%, and the terminal 100%', () => {
  let clock = 1000;
  const throttle = syncNotify.createSyncProgressThrottle({ minPercentStep: 5, now: () => clock });
  const total = 1000;

  const first = throttle(10, total); // 1% — first tick always emits
  const tinyStep = throttle(20, total); // 2% — below the 5% step, skipped
  const bigStep = throttle(70, total); // 7% — crosses the step, emits
  const done = throttle(1000, total); // 100% — terminal, always emits
  const doneAgain = throttle(1000, total); // 100% again — skipped

  assert.strictEqual(first.percent, 1);
  assert.strictEqual(tinyStep, null);
  assert.strictEqual(bigStep.percent, 7);
  assert.strictEqual(done.percent, 100);
  assert.strictEqual(doneAgain, null);
});

test('createSyncProgressThrottle time-gates an indeterminate transfer (no percent to step on)', () => {
  let clock = 0;
  const throttle = syncNotify.createSyncProgressThrottle({ minIntervalMs: 250, now: () => clock });

  const first = throttle(1000, 0); // first tick emits
  clock = 100;
  const tooSoon = throttle(2000, 0); // 100ms later — under the gate, skipped
  clock = 400;
  const later = throttle(3000, 0); // 400ms — past the gate, emits

  assert.strictEqual(first.indeterminate, true);
  assert.strictEqual(tooSoon, null);
  assert.strictEqual(later.indeterminate, true);
  assert.strictEqual(later.received, 3000);
});

test('classifySyncFailure maps each failure mode to a distinct actionable reason', () => {
  const timeout = syncNotify.classifySyncFailure(new Error('Timed out fetching the database from your phone. Try again.'));
  const aborted = syncNotify.classifySyncFailure(new Error('Transfer aborted after 131768/4194304 bytes — keep the phone screen open.'));
  const truncated = syncNotify.classifySyncFailure(new Error('Truncated database from your phone (131768/4194304 bytes). Try again.'));
  const closed = syncNotify.classifySyncFailure(new Error('Connection to your phone closed after 131768/4194304 bytes before the database finished.'));
  const expired = syncNotify.classifySyncFailure(new Error('That link expired or was already used — re-open the QR on your phone.'));
  const unreachable = syncNotify.classifySyncFailure(new Error("Couldn't reach your phone — make sure both devices are on the same Wi-Fi."));
  const byCode = syncNotify.classifySyncFailure(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
  const generic = syncNotify.classifySyncFailure(new Error('some other weirdness'));

  assert.match(timeout, /timed out/i);
  assert.match(aborted, /cut off/i);
  assert.match(truncated, /cut off/i);
  assert.match(closed, /cut off/i);
  assert.match(expired, /expired/i);
  assert.match(unreachable, /same Wi-Fi/i);
  assert.match(byCode, /same Wi-Fi/i);
  assert.match(generic, /interrupted pairing/i);
});

test('buildSyncFailure wraps the reason with a clear title', () => {
  const { title, body } = syncNotify.buildSyncFailure(new Error('Timed out fetching the database from your phone. Try again.'));

  assert.strictEqual(title, "Pairing didn't finish");
  assert.match(body, /timed out/i);
});

test('composeSyncMessage normalizes the payload every channel renders', () => {
  const message = syncNotify.composeSyncMessage({
    kind: 'success',
    title: 'Paired with your phone',
    body: '1 person added · 300 new touchpoints',
  });

  assert.deepStrictEqual(message, {
    kind: 'success',
    title: 'Paired with your phone',
    body: '1 person added · 300 new touchpoints',
    details: [],
    text: '1 person added · 300 new touchpoints',
    dismissAfterMs: 8000,
  });
});

test('composeSyncMessage carries caller-supplied detail lines and flattens them into `text`', () => {
  const { details, text } = syncNotify.composeSyncMessage({
    title: 'Paired with your phone',
    body: '1 person added · 300 new touchpoints',
    details: ['12 people joined a circle', '2 circle conflicts kept as they were'],
  });

  assert.deepStrictEqual(details, ['12 people joined a circle', '2 circle conflicts kept as they were']);
  assert.strictEqual(
    text,
    '1 person added · 300 new touchpoints · 12 people joined a circle · 2 circle conflicts kept as they were',
  );
});

test('composeSyncMessage accepts a lone detail string and drops empty/non-string lines', () => {
  const single = syncNotify.composeSyncMessage({ title: 't', body: 'b', details: '  one line  ' });
  const sparse = syncNotify.composeSyncMessage({ title: 't', body: 'b', details: ['keep', '', '   ', null, undefined, 7] });

  assert.deepStrictEqual(single.details, ['one line']);
  assert.deepStrictEqual(sparse.details, ['keep']);
});

test('composeSyncMessage defaults to the success kind and its auto-dismiss delay', () => {
  const defaulted = syncNotify.composeSyncMessage({ title: 't', body: 'b' });
  const error = syncNotify.composeSyncMessage({ kind: 'error', title: 't', body: 'b' });
  const bogus = syncNotify.composeSyncMessage({ kind: 'catastrophe', title: 't', body: 'b' });

  assert.strictEqual(defaulted.kind, 'success');
  assert.strictEqual(defaulted.dismissAfterMs, 8000);
  assert.strictEqual(bogus.kind, 'success');
  // Failures are actionable, so the toast must PERSIST until the user dismisses it.
  assert.strictEqual(error.kind, 'error');
  assert.strictEqual(error.dismissAfterMs, 0);
});

test('buildSyncSuccessMessage wraps the counts headline and appends detail lines', () => {
  const { kind, title, body, details, text } = syncNotify.buildSyncSuccessMessage(
    { people: 880, circles: 6, touchpoints: 100 },
    { people: 4213, circles: 6, touchpoints: 240 },
    ['12 people joined a circle'],
  );

  assert.strictEqual(kind, 'success');
  assert.strictEqual(title, 'Paired with your phone');
  assert.strictEqual(body, '3,333 people added · 140 new touchpoints');
  assert.deepStrictEqual(details, ['12 people joined a circle']);
  assert.strictEqual(text, '3,333 people added · 140 new touchpoints · 12 people joined a circle');
});

test('buildSyncFailureMessage wraps the actionable reason as a persistent error message', () => {
  const { kind, title, body, dismissAfterMs } = syncNotify.buildSyncFailureMessage(
    new Error('Timed out fetching the database from your phone. Try again.'),
  );

  assert.strictEqual(kind, 'error');
  assert.strictEqual(title, "Pairing didn't finish");
  assert.match(body, /timed out/i);
  assert.strictEqual(dismissAfterMs, 0);
});

test('shouldNotifyNatively: fire when there is no window, or it is destroyed/hidden/minimized/unfocused', () => {
  const focusedVisible = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true };
  const unfocused = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => false };
  const minimized = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => true, isFocused: () => true };
  const hidden = { isDestroyed: () => false, isVisible: () => false, isMinimized: () => false, isFocused: () => true };
  const destroyed = { isDestroyed: () => true, isVisible: () => true, isMinimized: () => false, isFocused: () => true };

  assert.strictEqual(syncNotify.shouldNotifyNatively(null), true);
  assert.strictEqual(syncNotify.shouldNotifyNatively(destroyed), true);
  assert.strictEqual(syncNotify.shouldNotifyNatively(hidden), true);
  assert.strictEqual(syncNotify.shouldNotifyNatively(minimized), true);
  assert.strictEqual(syncNotify.shouldNotifyNatively(unfocused), true);
  // The one case we STAY quiet: the user is already looking at a focused, visible window — the
  // always-visible toast is right there, so a banner repeating it would be pure duplication.
  assert.strictEqual(syncNotify.shouldNotifyNatively(focusedVisible), false);
});

test('shouldNotifyNatively: an UNDELIVERED toast forces the banner even on a focused window', () => {
  const focusedVisible = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true };

  // Toast delivered (explicitly or by default) → the focused window stays quiet.
  assert.strictEqual(syncNotify.shouldNotifyNatively(focusedVisible, { toastDelivered: true }), false);
  assert.strictEqual(syncNotify.shouldNotifyNatively(focusedVisible, {}), false);
  // Toast could NOT be delivered (renderer gone / IPC threw) → the banner is the only feedback left.
  assert.strictEqual(syncNotify.shouldNotifyNatively(focusedVisible, { toastDelivered: false }), true);
  assert.strictEqual(syncNotify.shouldNotifyNatively(null, { toastDelivered: false }), true);
});
