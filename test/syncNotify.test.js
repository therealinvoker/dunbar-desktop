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

test('buildSyncSuccess reports the people before → after growth', () => {
  const { title, body } = syncNotify.buildSyncSuccess(
    { people: 880, circles: 6, touchpoints: 867 },
    { people: 4213, circles: 6, touchpoints: 867 },
  );

  assert.strictEqual(title, 'Synced with your phone');
  assert.strictEqual(body, '880 → 4,213 people');
});

test('buildSyncSuccess appends circles/touchpoints ONLY when they changed', () => {
  const { body } = syncNotify.buildSyncSuccess(
    { people: 880, circles: 6, touchpoints: 100 },
    { people: 4213, circles: 8, touchpoints: 240 },
  );

  assert.strictEqual(body, '880 → 4,213 people · 6 → 8 circles · 100 → 240 touchpoints');
});

test('buildSyncSuccess says "already up to date" when nothing changed', () => {
  const { body } = syncNotify.buildSyncSuccess(
    { people: 4213, circles: 8, touchpoints: 240 },
    { people: 4213, circles: 8, touchpoints: 240 },
  );

  assert.strictEqual(body, '4,213 people · already up to date');
});

test('buildSyncSuccess still leads with the people count when only circles changed', () => {
  const { body } = syncNotify.buildSyncSuccess(
    { people: 4213, circles: 6, touchpoints: 240 },
    { people: 4213, circles: 8, touchpoints: 240 },
  );

  assert.strictEqual(body, '4,213 people · 6 → 8 circles');
});

test('buildSyncSuccess tolerates missing before (fresh/zero counts)', () => {
  const { body } = syncNotify.buildSyncSuccess(undefined, { people: 12, circles: 5, touchpoints: 0 });

  assert.strictEqual(body, '0 → 12 people · 0 → 5 circles');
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
  assert.match(generic, /interrupted the sync/i);
});

test('buildSyncFailure wraps the reason with a clear title', () => {
  const { title, body } = syncNotify.buildSyncFailure(new Error('Timed out fetching the database from your phone. Try again.'));

  assert.strictEqual(title, "Sync didn't finish");
  assert.match(body, /timed out/i);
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
  // The one case we STAY quiet: the user is already looking at a focused, visible window.
  assert.strictEqual(syncNotify.shouldNotifyNatively(focusedVisible), false);
});
