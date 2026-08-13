// Pure decision logic for the Assistant "fronted overlay" watcher (openAssistantFrontedRoute in
// renderer.js), split out so it can be unit-tested under `node --test`.
//
// A primed /person-overlay/<id> front is lifted over the Assistant on open (prime-then-reveal) and
// torn back down (hide-then-lower) when the app dismisses the drawer. The shell learns of a dismiss
// two ways:
//   1. SIGNAL — the guest's early `overlay-dismissing` ipc (from React Navigation `beforeRemove`) or
//      its polled `window.__dunbarOverlayDismissing` flag. This fires BEFORE the route changes so the
//      webview can hide before the underlying tab repaints (the anti-flash fast path).
//   2. ROUTE-LEAVE — the guest route no longer satisfies the `/person-overlay` match.
//
// The SIGNAL path is inherently racy right after an open: a stale `overlay-dismissing` echoed from a
// just-dismissed PREVIOUS overlay, or a spurious `beforeRemove` while expo-router reconciles the freshly
// pushed screen, can arrive in the first moments after we reveal the drawer and tear down the overlay we
// just opened — the "flash then vanish" symptom. A GENUINE user dismiss always lands well after the
// drawer has animated in (human reaction time), so a signal that arrives within a short grace window of
// the reveal is treated as spurious and ignored. Route-LEAVE is never gated by this — a real navigation
// away is always honored immediately, so a genuinely-gone drawer never stays stuck fronted.
//
// UMD shim: attaches to `window.DunbarAssistantFront` in the Electron chrome (loaded via <script> before
// renderer.js) and to `module.exports` under Node for the tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DunbarAssistantFront = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // Grace window (ms) after a primed front is REVEALED during which a SIGNAL-based dismiss is ignored
  // as spurious. Comfortably longer than the open/reveal reconcile settling, yet far shorter than any
  // real user dismiss (which requires seeing the drawer animate in and then acting), so a genuine
  // dismiss — always well past this window — keeps its immediate anti-flash hide unchanged.
  const PRIMED_FRONT_DISMISS_GRACE_MS = 400;

  /**
   * Whether a SIGNAL-based primed-front dismiss (`overlay-dismissing` ipc or the polled
   * `__dunbarOverlayDismissing` flag) should be SUPPRESSED because the overlay was revealed too
   * recently for the signal to be a genuine dismiss. Returns false when the front has not been revealed
   * yet (`revealedAt` falsy/≤0) — the watcher's existing "seen open" gate already covers the pre-reveal
   * window — and false once the grace has elapsed, so a real dismiss is honored normally.
   * @param {{ revealedAt?: number, now?: number, graceMs?: number }} args
   * @returns {boolean}
   */
  function shouldSuppressPrimedFrontDismiss(args) {
    const { revealedAt, now, graceMs } = args || {};
    const grace = typeof graceMs === 'number' ? graceMs : PRIMED_FRONT_DISMISS_GRACE_MS;
    if (!revealedAt || revealedAt <= 0) return false;
    if (typeof now !== 'number' || !Number.isFinite(now)) return false;
    return now - revealedAt < grace;
  }

  return { PRIMED_FRONT_DISMISS_GRACE_MS, shouldSuppressPrimedFrontDismiss };
});
