'use strict';

// PURE parser for incoming macOS custom-scheme deep links (`dunbar://…`). Kept dependency-free and
// Electron-free so it can be unit-tested with `node --test` (see test/deepLink.test.js). main.js wires
// the OS `open-url` / `second-instance` events into this, then drives the embedded app view to the
// matching expo-router join screen via the SAME `dunbar:navigate` bridge the top-bar tabs use.
//
// Contract (fixed — the website's circle-invite page hands off to match it):
//   • query form: dunbar://circle-invite?token=<token>
//   • path  form: dunbar://circle-invite/<token>            (accepted for robustness)
// The token shape + route mirror dunbar-app for REFERENCE ONLY — do NOT import from dunbar-app here so
// this module stays standalone/pure. See dunbar-app/src/lib/shared-circles/invite-link.ts
// (`parseCircleInviteToken`) and src/app/circle-invite/[token].tsx for the app-side route
// (`/circle-invite/<token>`), and info-request.ts (`parseFriendUpdateToken`) for friend-update.

// Only our custom scheme is handled here. A website UNIVERSAL link
// (`https://thedunbar.app/circle-invite/<token>`) is intentionally NOT our concern — the desktop app
// is only the OS handler for the custom scheme; universal links are the mobile app's job.
const SCHEME = 'dunbar';

// base62-ish, 16–256 chars — identical to dunbar-app's CIRCLE_INVITE_TOKEN_RE / FRIEND_UPDATE_TOKEN_RE.
const TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/;

// Recognized deep-link kinds → the app-view route prefix they navigate to. circle-invite is the
// REQUIRED deliverable; friend-update rides along because it shares the exact same token shape AND has
// a matching expo-router route (dunbar-app/src/app/friend-update/[token].tsx), so recognizing it here
// is trivial and low-risk. Anything not in this map (e.g. the sync `dunbar://import?…` link) → null,
// keeping the invite path cleanly separate from the sync handoff parsing.
const KIND_ROUTE_PREFIX = {
  'circle-invite': 'circle-invite',
  'friend-update': 'friend-update',
};

/**
 * Parse an incoming `dunbar://…` link into a recognized deep-link, or `null`.
 *
 * Accepts both the query form (`dunbar://circle-invite?token=<token>`) and the path form
 * (`dunbar://circle-invite/<token>`), tolerating a trailing slash, extra query params, or a hash.
 * Returns `null` for a non-`dunbar` scheme, an unrecognized kind, a missing token, or a token that
 * doesn't match the accepted shape — so a malformed/unrelated link is never mis-routed.
 *
 * @param {string} url
 * @returns {{ kind: 'circle-invite' | 'friend-update', token: string } | null}
 */
function parseDeepLink(url) {
  if (typeof url !== 'string' || url.trim() === '') return null;
  const raw = url.trim();

  // Require our exact custom scheme (case-insensitive). Reject http(s)/other schemes outright.
  const schemeMatch = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (!schemeMatch || schemeMatch[1].toLowerCase() !== SCHEME) return null;

  const withoutScheme = raw.slice(schemeMatch[0].length);
  const [beforeHash] = withoutScheme.split('#');
  const [pathPart, queryPart = ''] = beforeHash.split('?');
  const segments = pathPart.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const kind = segments[0].toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(KIND_ROUTE_PREFIX, kind)) return null;

  // Prefer the path segment after the marker (`dunbar://circle-invite/<token>`); fall back to the
  // `?token=` query param (the primary custom-scheme form). URLSearchParams handles decoding, so a
  // token is never double-decoded.
  let token = segments[1];
  if (!token && queryPart) {
    try {
      token = new URLSearchParams(queryPart).get('token') || '';
    } catch {
      token = '';
    }
  }
  if (!token || !TOKEN_RE.test(token)) return null;
  return { kind, token };
}

/**
 * Build the embedded app-view route (expo-router) for a parsed deep link, or `null`. This is the same
 * route the Expo app itself uses, so navigating to it via the `dunbar:navigate` bridge lands on the
 * join/responder screen.
 *
 * @param {{ kind: string, token: string } | null} parsed
 * @returns {string | null}
 */
function routeForDeepLink(parsed) {
  if (!parsed || !parsed.token) return null;
  const prefix = KIND_ROUTE_PREFIX[parsed.kind];
  if (!prefix) return null;
  return `/${prefix}/${parsed.token}`;
}

module.exports = { parseDeepLink, routeForDeepLink, TOKEN_RE, SCHEME };
