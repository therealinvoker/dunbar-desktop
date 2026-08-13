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
// The SIGNAL path is racy in two ways that this module arbitrates:
//
//   a. JUST AFTER OPEN — a stale `overlay-dismissing` echoed from a just-dismissed PREVIOUS overlay, or
//      a spurious `beforeRemove` while expo-router reconciles the freshly pushed screen, can arrive in
//      the first moments after we reveal and tear down the overlay we just opened (the "flash then
//      vanish" symptom). A GENUINE user dismiss always lands well after the drawer has animated in, so a
//      signal within a short grace window of the reveal is treated as spurious and ignored.
//
//   b. STACKED CHILD POP — the friend drawer can PUSH another `/person-overlay/<child>` on top of a
//      parent `/person-overlay/<parent>` (tapping a linked family member). Dismissing the CHILD fires
//      `beforeRemove` for that child exactly like any dismiss, but it pops back to the PARENT overlay —
//      which is still a transparent `/person-overlay` route, so nothing opaque repaints behind it and the
//      front must STAY armed with the parent drawer visible. The guest publishes how many overlay screens
//      are stacked (`window.__dunbarOverlayDepth`); when depth ≥ 2 the dismiss returns to a parent
//      overlay, so a SIGNAL is ignored (no hide, no lower) and the guest animates child→parent inside the
//      still-fronted webview. Only when the LAST overlay leaves (depth ≤ 1) does a signal lower the front.
//
// Route-LEAVE is NEVER gated by either rule — a real navigation away from the `/person-overlay` family is
// always honored immediately, so a genuinely-gone drawer never stays stuck fronted. (A child→parent pop
// never triggers route-leave because the route still matches `/person-overlay`.)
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

  /**
   * Decide what the fronting watcher should do with a primed-front teardown trigger. This is the single
   * place the child-pop-vs-real-dismiss transition matrix is encoded, so the watcher stays a thin driver.
   *
   * @param {{
   *   reason?: 'signal' | 'route-left',
   *   overlayDepth?: number,   // number of stacked /person-overlay screens the guest currently reports
   *   revealedAt?: number,     // ms timestamp the ACTIVE front was revealed (0/undefined = not yet)
   *   now?: number,            // current ms clock
   *   graceMs?: number,        // optional grace override (tests)
   * }} args
   * @returns {'lower' | 'ignore'}
   *   - 'lower'  → hide-then-lower the front (a genuine dismiss / navigation away).
   *   - 'ignore' → leave the front exactly as-is (spurious just-after-open signal, OR a stacked child pop
   *                that returns to a parent overlay which must stay visible).
   *
   * Rules, in order:
   *   1. ROUTE-LEAVE always lowers — the guest route genuinely left the `/person-overlay` family.
   *   2. A SIGNAL within the post-reveal grace is spurious → ignore (see shouldSuppressPrimedFrontDismiss).
   *   3. A SIGNAL while ≥ 2 overlays are stacked is a CHILD pop back to a parent overlay → ignore, so the
   *      parent drawer stays fronted and the guest animates the child out beneath it.
   *   4. Otherwise (the last/only overlay is leaving) → lower, preserving the anti-flash hide.
   * A missing/non-numeric `overlayDepth` (e.g. an older app export that doesn't publish it) defaults to
   * "not stacked", so behavior degrades to the pre-depth single-overlay lower rather than sticking.
   */
  function primedFrontDismissAction(args) {
    const { reason, overlayDepth, revealedAt, now, graceMs } = args || {};
    if (reason === 'route-left') return 'lower';
    if (shouldSuppressPrimedFrontDismiss({ revealedAt, now, graceMs })) return 'ignore';
    if (typeof overlayDepth === 'number' && overlayDepth >= 2) return 'ignore';
    return 'lower';
  }

  return {
    PRIMED_FRONT_DISMISS_GRACE_MS,
    shouldSuppressPrimedFrontDismiss,
    primedFrontDismissAction,
  };
});
