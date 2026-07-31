'use strict';

// Main-process proxy for the app view's shared-circle relay calls — pure + unit-testable (no Electron).
//
// The embedded app view (dunbar-app on desktop) talks to the shared-circle relay (thedunbar.app) to
// create circles + mint invites. Inside the <webview> those requests go through Chromium's network
// stack; on a network running a TLS-inspection proxy, Chromium rejects the proxy's re-signed cert and
// EVERY relay call fails at TLS — so nothing persists and the user sees "Couldn't create the invite".
// The MAIN process (plain Node) uses the OS trust store, so its fetch succeeds where the webview's
// does not (like curl/Node on the same machine). main.js exposes this over IPC ('relay-fetch') and the
// app's relay-fetch.ts routes relay requests through it on web.
//
// SECURITY: this must NOT become a general-purpose proxy out of the sandboxed app view, so it is
// scoped to the relay host over HTTPS only. Everything else (and every malformed input) is refused
// with a serializable error envelope; the app maps that to its normal best-effort null/false.

/** Hosts the relay proxy will talk to. The app's SHARED_CIRCLE_RELAY_BASE_URL defaults to this host. */
const RELAY_FETCH_ALLOWED_HOSTS = new Set(['thedunbar.app']);

/** Abort a proxied relay request after this long so a hung request can't wedge the channel. */
const RELAY_FETCH_TIMEOUT_MS = 15000;

/** A refusal/transport-failure envelope (status 0). The app treats it like a failed fetch. */
function errorEnvelope(error) {
  return { ok: false, status: 0, statusText: '', body: '', error };
}

/**
 * True only for an HTTPS URL whose host is in {@link RELAY_FETCH_ALLOWED_HOSTS}. Never throws on a
 * malformed/nullish input. Deliberately narrow so the app view can't proxy arbitrary origins.
 */
function isAllowedRelayUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && RELAY_FETCH_ALLOWED_HOSTS.has(parsed.hostname);
}

/**
 * Perform one relay request in Node and return a serializable response envelope
 * `{ ok, status, statusText, body, error? }`. `req` is `{ url, init }` where `init` mirrors the
 * subset the app sends (`method`, `headers`, `body`). Never throws — a refused host or a transport
 * error resolves to a status-0 envelope. `fetchImpl` is injectable for tests (defaults to global fetch).
 */
async function performRelayFetch(req = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : RELAY_FETCH_TIMEOUT_MS;
  const { url, init } = req || {};

  if (!isAllowedRelayUrl(url)) return errorEnvelope('host_not_allowed');
  if (typeof fetchImpl !== 'function') return errorEnvelope('fetch_unavailable');

  const method = init && typeof init.method === 'string' ? init.method : 'GET';
  const headers = init && init.headers && typeof init.headers === 'object' ? init.headers : {};
  const body = init && typeof init.body === 'string' ? init.body : undefined;

  try {
    const res = await fetchImpl(String(url), {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, statusText: res.statusText, body: text };
  } catch (err) {
    return errorEnvelope(err && err.message ? err.message : String(err));
  }
}

module.exports = {
  RELAY_FETCH_ALLOWED_HOSTS,
  RELAY_FETCH_TIMEOUT_MS,
  isAllowedRelayUrl,
  performRelayFetch,
};
