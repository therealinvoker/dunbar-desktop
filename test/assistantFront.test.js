'use strict';

// Unit tests for renderer/assistantFront.js — the PURE guard behind the Assistant fronted-overlay
// watcher that decides whether a SIGNAL-based dismiss (`overlay-dismissing` ipc / polled
// `__dunbarOverlayDismissing` flag) landing just after an open is spurious and should be ignored, so a
// stale/echoed signal can't flash-then-vanish a just-opened /person-overlay drawer. No DOM/IPC (the UMD
// shim exports the API under node).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PRIMED_FRONT_DISMISS_GRACE_MS,
  shouldSuppressPrimedFrontDismiss,
} = require('../renderer/assistantFront');

test('grace window is a small positive budget, well under any human dismiss', () => {
  assert.equal(typeof PRIMED_FRONT_DISMISS_GRACE_MS, 'number');
  assert.ok(PRIMED_FRONT_DISMISS_GRACE_MS > 0 && PRIMED_FRONT_DISMISS_GRACE_MS <= 1000);
});

test('suppresses a signal that lands within the grace of the reveal (the flash-then-vanish case)', () => {
  const revealedAt = 10_000;
  // A stale/echoed overlay-dismissing arriving 50ms after the drawer revealed → ignore it.
  assert.equal(
    shouldSuppressPrimedFrontDismiss({ revealedAt, now: revealedAt + 50 }),
    true,
  );
  // Right at open (0ms elapsed) is also suppressed.
  assert.equal(shouldSuppressPrimedFrontDismiss({ revealedAt, now: revealedAt }), true);
  // Just inside the window.
  assert.equal(
    shouldSuppressPrimedFrontDismiss({ revealedAt, now: revealedAt + PRIMED_FRONT_DISMISS_GRACE_MS - 1 }),
    true,
  );
});

test('honors a genuine dismiss once the grace has elapsed (anti-flash hide unchanged)', () => {
  const revealedAt = 10_000;
  // At the boundary the grace has elapsed → do NOT suppress.
  assert.equal(
    shouldSuppressPrimedFrontDismiss({ revealedAt, now: revealedAt + PRIMED_FRONT_DISMISS_GRACE_MS }),
    false,
  );
  // A real user dismiss lands seconds later → honored immediately.
  assert.equal(shouldSuppressPrimedFrontDismiss({ revealedAt, now: revealedAt + 3_000 }), false);
});

test('never suppresses before a reveal has happened (the "seen open" gate owns that window)', () => {
  // revealedAt falsy/zero → the front has not been lifted yet; the watcher's seenOpen gate handles it.
  assert.equal(shouldSuppressPrimedFrontDismiss({ revealedAt: 0, now: 123 }), false);
  assert.equal(shouldSuppressPrimedFrontDismiss({ revealedAt: undefined, now: 123 }), false);
});

test('respects a caller-supplied grace budget', () => {
  const revealedAt = 1_000;
  assert.equal(
    shouldSuppressPrimedFrontDismiss({ revealedAt, now: revealedAt + 100, graceMs: 200 }),
    true,
  );
  assert.equal(
    shouldSuppressPrimedFrontDismiss({ revealedAt, now: revealedAt + 100, graceMs: 50 }),
    false,
  );
});

test('is defensive against a non-finite / missing clock (never suppresses)', () => {
  assert.equal(shouldSuppressPrimedFrontDismiss({ revealedAt: 10, now: NaN }), false);
  assert.equal(shouldSuppressPrimedFrontDismiss({ revealedAt: 10 }), false);
  assert.equal(shouldSuppressPrimedFrontDismiss(), false);
});
