'use strict';

// Unit tests for renderer/assistantFront.js — the PURE decision logic behind the Assistant fronted-
// overlay watcher. It decides (a) whether a SIGNAL-based dismiss (`overlay-dismissing` ipc / polled
// `__dunbarOverlayDismissing` flag) landing just after an open is spurious and should be ignored, so a
// stale/echoed signal can't flash-then-vanish a just-opened /person-overlay drawer; and (b) whether a
// dismiss is a STACKED CHILD POP (another /person-overlay is still beneath, so keep the front armed) vs.
// the last overlay leaving (lower). No DOM/IPC (the UMD shim exports the API under node).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PRIMED_FRONT_DISMISS_GRACE_MS,
  shouldSuppressPrimedFrontDismiss,
  primedFrontDismissAction,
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

// ── primedFrontDismissAction: the full open/child-pop/close transition matrix ─────────────────────
// The pure decision the fronting watcher applies to a teardown trigger. `revealedAt`/`now` are chosen so
// the post-reveal grace has elapsed (a genuine, settled front) unless a test is specifically exercising
// the grace, so depth is the variable under test.
const SETTLED = { revealedAt: 10_000, now: 10_000 + PRIMED_FRONT_DISMISS_GRACE_MS + 5_000 };

test('route-leave always lowers, regardless of depth (a genuine navigation away is honored at once)', () => {
  // Assistant ← parent overlay dismissed: route truly left /person-overlay → lower.
  assert.equal(primedFrontDismissAction({ reason: 'route-left', overlayDepth: 1, ...SETTLED }), 'lower');
  // Even if depth still read ≥ 2, a real route-leave is never gated (belt-and-suspenders).
  assert.equal(primedFrontDismissAction({ reason: 'route-left', overlayDepth: 2, ...SETTLED }), 'lower');
  assert.equal(primedFrontDismissAction({ reason: 'route-left', overlayDepth: 0 }), 'lower');
});

test('signal for the last/only overlay lowers (parent → dismiss → back to Assistant, anti-flash)', () => {
  // depth 1 = only Jon's drawer is up; dismissing it must lower to the Assistant.
  assert.equal(primedFrontDismissAction({ reason: 'signal', overlayDepth: 1, ...SETTLED }), 'lower');
  // depth 0 (nothing left mounted) also lowers.
  assert.equal(primedFrontDismissAction({ reason: 'signal', overlayDepth: 0, ...SETTLED }), 'lower');
});

test('signal while a parent overlay is stacked beneath is IGNORED (child pop keeps the front armed)', () => {
  // depth 2 = Michelle over Jon; dismissing Michelle pops back to Jon's overlay → stay fronted.
  assert.equal(primedFrontDismissAction({ reason: 'signal', overlayDepth: 2, ...SETTLED }), 'ignore');
  // Deeper stacks (a chain of family taps) behave the same.
  assert.equal(primedFrontDismissAction({ reason: 'signal', overlayDepth: 4, ...SETTLED }), 'ignore');
});

test('a just-after-open signal is still ignored as spurious even at depth 1 (grace wins over depth)', () => {
  const revealedAt = 10_000;
  assert.equal(
    primedFrontDismissAction({ reason: 'signal', overlayDepth: 1, revealedAt, now: revealedAt + 50 }),
    'ignore',
  );
});

test('a missing/non-numeric depth degrades to the single-overlay lower (older app export)', () => {
  // An app that does not publish __dunbarOverlayDepth → treat as not-stacked → lower on a real signal
  // rather than sticking fronted forever.
  assert.equal(primedFrontDismissAction({ reason: 'signal', overlayDepth: undefined, ...SETTLED }), 'lower');
  assert.equal(primedFrontDismissAction({ reason: 'signal', ...SETTLED }), 'lower');
});

test('full transition matrix: Assistant → parent → child → dismiss child → dismiss parent', () => {
  const revealedAt = 1_000;
  const settled = (extra) => ({ revealedAt, now: revealedAt + 10_000, ...extra });
  // Open parent (depth 1) then push child (depth 2): no teardown trigger fires on open, but if a stray
  // signal arrived while stacked it would be ignored.
  assert.equal(primedFrontDismissAction(settled({ reason: 'signal', overlayDepth: 2 })), 'ignore');
  // Dismiss CHILD (still depth 2 at the beforeRemove) → ignore → parent stays fronted.
  assert.equal(primedFrontDismissAction(settled({ reason: 'signal', overlayDepth: 2 })), 'ignore');
  // Now only the parent remains (depth 1); dismiss PARENT → lower back to the Assistant.
  assert.equal(primedFrontDismissAction(settled({ reason: 'signal', overlayDepth: 1 })), 'lower');
  // And the corresponding route-leave (parent gone) also lowers.
  assert.equal(primedFrontDismissAction(settled({ reason: 'route-left', overlayDepth: 0 })), 'lower');
});
