'use strict';

// Routing helpers for the embedded app <webview>. The app is an expo-router SPA, so its URL tracks
// the route the user navigated to — which means "reload the app view" is not always the same thing
// as "put the app back the way it was". See `appViewReplayRoute`.

/** The app's top-level tabs, as they appear in the guest's published pathname. */
const TAB_ROUTES = ['/circles', '/today', '/where', '/insights', '/settings'];

/**
 * The route to REPLAY on top of the app root after reloading the app view, or `null` when reloading
 * in place is fine.
 *
 * Opening a friend pushes `/person/<id>` into the guest's history, so a reload re-requests that
 * path, the static server SPA-falls back to index.html, and expo-router rebuilds its stack from the
 * URL alone — a stack whose ONLY entry is the panel route. Panel routes present as a transparent
 * modal precisely because they expect the tab to stay painted behind them, so with no tab in the
 * stack the drawer's scrim dims an empty navigator: the blank dark board that appeared when a sync
 * completed with a friend open. Reloading at the root and re-navigating rebuilds the ordinary
 * two-entry stack (tab, then panel).
 *
 * The root and the tabs need no replay — reloading them in place already lands somewhere whole — and
 * onboarding is a full-screen flow with no tab beneath it by design.
 */
function appViewReplayRoute(path) {
  if (typeof path !== 'string') return null;
  const clean = path.split('?')[0].split('#')[0].replace(/\/+$/, '');
  if (!clean || clean === '/') return null;
  // The `(tabs)` group may or may not appear depending on how the route was reached.
  if (TAB_ROUTES.includes(clean.replace('/(tabs)', ''))) return null;
  if (clean.startsWith('/onboarding')) return null;
  return clean;
}

module.exports = { TAB_ROUTES, appViewReplayRoute };
