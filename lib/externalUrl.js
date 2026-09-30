'use strict';

// Shared policy: which http(s) URLs from the embedded app view (<webview>) should be handed to the
// OS (shell.openExternal → default browser) instead of being navigated in-app.
//
// Custom OS schemes (sms:/tel:/mailto:/maps:/…) and the narrow Gmail/Outlook web-compose allowlist are
// classified elsewhere (EXTERNAL_SCHEME_RE + lib/mailCompose). THIS decides the plain http(s) case: a
// link a friend put in a message, or a link-preview card. The app is served from a loopback origin
// (http://127.0.0.1:<port>/), so ANY absolute http(s) URL whose host is not that loopback origin is an
// external link that must open in the real browser. Without this, the app's `Linking.openURL(https…)`
// (→ `window.open(url,'_blank')`) is DROPPED by the popup-less <webview> and the click silently no-ops.
//
// Deliberately excludes loopback + same-origin so genuine in-app navigation (which never uses
// window.open anyway) is untouched. Relative/opaque URLs throw in the URL parser → treated as in-app.

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

/**
 * True when `rawUrl` is an absolute http(s) link to a host OTHER than the app's own loopback origin —
 * i.e. an external link that should open in the default browser.
 *
 * @param {unknown} rawUrl   The URL as seen at the window.open / anchor-click site.
 * @param {string|null} [appOrigin]  The app view's own origin (e.g. `http://127.0.0.1:51733`); when
 *   provided, a same-origin URL is treated as in-app. Loopback hosts are excluded regardless.
 * @returns {boolean}
 */
function isExternalHttpUrl(rawUrl, appOrigin) {
  let u;
  try {
    u = new URL(String(rawUrl == null ? '' : rawUrl));
  } catch {
    // Relative ('/route'), bare, or opaque → in-app navigation, never external.
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (LOOPBACK_HOSTS.has(u.hostname)) return false; // the embedded app is served from loopback
  if (appOrigin && u.origin === appOrigin) return false; // same-origin = in-app navigation
  return true;
}

module.exports = { isExternalHttpUrl, LOOPBACK_HOSTS };
