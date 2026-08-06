// Pure decision logic for the left-rail nav highlight (which `.navtab` reads as active).
//
// The rail's active item is normally derived from the embedded app <webview>'s current route, which
// renderer.js POLLS (~700ms) — so the route the renderer knows about lags the user's click by up to a
// poll. That lag makes the highlight flash the PREVIOUS tab on a click (e.g. Insights → Assistant →
// Settings briefly re-lighting Insights) before the new route arrives. To hide the lag, a click lights
// its target OPTIMISTICALLY and the polled route only CONFIRMS (or, for a redirect, corrects) it once
// the webview actually moves. This module owns the SIDE-EFFECT-FREE decisions behind that:
//   - `pathMatchesName`  : does a (group-stripped) route belong to an app tab?
//   - `isTabActive`      : should a given tab be lit, honoring an optimistic pick + open chrome view?
//   - `shouldClearOptimistic` : has the webview's route left the pre-click path (so trust it again)?
// renderer.js stays thin DOM glue and the decision is unit-testable under `node --test`.
//
// UMD shim: attaches to `window.DunbarNavHighlight` in the Electron chrome (loaded via <script> before
// renderer.js) and to `module.exports` under Node for the tests — same pattern as railBadge.js.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DunbarNavHighlight = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  /**
   * Whether a webview route belongs to the app tab `name`. The route may arrive group-stripped
   * ("/insights") or with its expo-router group ("/(tabs)/insights"), so we match the trailing
   * segment — mirroring how renderer.js published these routes historically.
   *
   * @param {unknown} path
   * @param {unknown} name
   * @returns {boolean}
   */
  function pathMatchesName(path, name) {
    if (typeof path !== 'string' || typeof name !== 'string' || name === '') return false;
    return path === `/${name}` || path.endsWith(`/${name}`);
  }

  /**
   * Whether a single nav tab should read as active.
   *
   * A tab is EITHER a chrome view (`view`, e.g. the Assistant page, which is not an app route) or an
   * app tab (`name`, backed by a webview route). Precedence:
   *   1. A chrome-view tab lights iff that chrome view is open.
   *   2. While any chrome view is open, app tabs are all off (the chrome view owns the selection).
   *   3. Otherwise, if a click made an optimistic pick, ONLY that tab lights (the lagging route can't
   *      flash the previous tab in the gap before the webview navigates).
   *   4. Otherwise the active tab is derived from the current route — the webview-initiated path.
   *
   * @param {{ view?: string, name?: string }} tab
   * @param {{ currentPath?: string, openChromeView?: string|null, optimisticName?: string|null }} state
   * @returns {boolean}
   */
  function isTabActive(tab, state) {
    const { currentPath, openChromeView, optimisticName } = state || {};
    if (tab && tab.view) return openChromeView === tab.view;
    if (openChromeView) return false;
    if (optimisticName) return tab && tab.name === optimisticName;
    return pathMatchesName(currentPath, tab && tab.name);
  }

  /**
   * Whether an optimistic nav pick can be dropped: true once the webview's freshly-polled route has
   * LEFT the path it was on at click time. Until then the poll is still reporting the previous tab (the
   * lag we're papering over) and must not override the optimistic highlight; once it moves, the poll is
   * trusted again — confirming the click, or following a webview-side redirect elsewhere.
   *
   * @param {unknown} polledPath  the route the webview just reported
   * @param {unknown} fromPath    the route the webview was on when the click happened
   * @returns {boolean}
   */
  function shouldClearOptimistic(polledPath, fromPath) {
    return typeof polledPath === 'string' && polledPath !== fromPath;
  }

  return {
    pathMatchesName,
    isTabActive,
    shouldClearOptimistic,
  };
});
