'use strict';

// Main-process proxy for the app view's shared-circle relay calls — pure-ish + unit-testable.
//
// The embedded app view (dunbar-app on desktop) talks to the shared-circle relay (thedunbar.app) to
// create circles + mint invites. Inside the <webview> those requests go through Chromium's network
// stack; on a network running a TLS-inspection proxy, Chromium rejects the proxy's re-signed cert and
// EVERY relay call fails at TLS — so nothing persists and the user sees "Couldn't create the invite".
//
// Moving the call to the MAIN process is necessary but NOT sufficient on its own: Electron main's
// global `fetch` is undici, whose TLS trusts only Node's BUNDLED (Mozilla) CA set — it does NOT read
// the macOS keychain where the corp proxy's root CA is installed. So under an ACTIVE inspection proxy
// undici would reject the re-signed thedunbar.app cert exactly like the webview did (it happens to
// succeed when the proxy is not intercepting, which is why a naive fetch "works sometimes"). We
// therefore make these calls over the `https` module with an explicit CA set that is the UNION of the
// bundled roots AND the OS/system trust store (via `tls.getCACertificates`) — so the relay is reachable
// whether or not the proxy is active, WITHOUT globally weakening TLS or trusting anything the OS
// doesn't. Verification stays ON.
//
// SECURITY: this must NOT become a general-purpose proxy out of the sandboxed app view, so it is
// scoped to the relay host over HTTPS only. Every other input (and every malformed one) is refused
// with a serializable error envelope; the app maps that to its normal best-effort null/false.

const https = require('node:https');
const tls = require('node:tls');

/** Hosts the relay proxy will talk to. The app's SHARED_CIRCLE_RELAY_BASE_URL defaults to this host. */
const RELAY_FETCH_ALLOWED_HOSTS = new Set(['thedunbar.app']);

/** Abort a proxied relay request after this long so a hung request can't wedge the channel. */
const RELAY_FETCH_TIMEOUT_MS = 15000;

/** A refusal/transport-failure envelope (status 0). The app treats it like a failed fetch. */
function errorEnvelope(error) {
  return { ok: false, status: 0, statusText: '', body: '', error };
}

/**
 * The CA set the relay calls trust: the UNION of Node's bundled roots, the OS/system trust store, and
 * any NODE_EXTRA_CA_CERTS. Including the system store is what lets us reach the relay through a corp
 * TLS-inspection proxy (whose root is in the macOS keychain) while still fully verifying the cert.
 * Cached after the first build. Returns `undefined` on a runtime without `tls.getCACertificates`
 * (older Node), in which case the https default (bundled roots) is used unchanged.
 */
let cachedCa;
function getRelayCaCertificates() {
  if (cachedCa !== undefined) return cachedCa || undefined;
  if (typeof tls.getCACertificates !== 'function') {
    cachedCa = null;
    return undefined;
  }
  const seen = new Set();
  const out = [];
  for (const bucket of ['default', 'system', 'extra']) {
    let certs;
    try {
      certs = tls.getCACertificates(bucket);
    } catch {
      certs = null;
    }
    if (Array.isArray(certs)) {
      for (const cert of certs) {
        if (!seen.has(cert)) {
          seen.add(cert);
          out.push(cert);
        }
      }
    }
  }
  cachedCa = out.length ? out : null;
  return cachedCa || undefined;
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
 * Perform one HTTPS request via the `https` module with the merged system CA set, resolving to a
 * serializable envelope `{ ok, status, statusText, body }`. Rejects (throws) on a transport/TLS error
 * so {@link performRelayFetch} can log it and map it to a status-0 envelope. `caOverride` is injectable
 * for tests; a `null` override explicitly forces the https default (bundled roots).
 */
function httpsRelayFetch(url, init = {}, opts = {}) {
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : RELAY_FETCH_TIMEOUT_MS;
  const ca = opts.caOverride === undefined ? getRelayCaCertificates() : opts.caOverride || undefined;
  const method = typeof init.method === 'string' ? init.method : 'GET';
  const headers = init.headers && typeof init.headers === 'object' ? init.headers : {};
  const body = typeof init.body === 'string' ? init.body : undefined;

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = https.request(String(url), { method, headers, ca }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 0;
        resolve({ ok: status >= 200 && status < 300, status, statusText: res.statusMessage || '', body: text });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`relay request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Perform one relay request and return a serializable response envelope
 * `{ ok, status, statusText, body, error? }`. `req` is `{ url, init }` where `init` mirrors the subset
 * the app sends (`method`, `headers`, `body`). Never throws — a refused host or a transport error
 * resolves to a status-0 envelope. Logs a durable, low-noise `[relay-fetch]` line for the request and
 * its outcome so the desktop terminal reveals exactly what happens on each share. `transport` is
 * injectable for tests (defaults to {@link httpsRelayFetch}).
 */
async function performRelayFetch(req = {}, opts = {}) {
  const transport = opts.transport || httpsRelayFetch;
  const { url, init } = req || {};
  const normalizedInit = {
    method: init && typeof init.method === 'string' ? init.method : 'GET',
    headers: init && init.headers && typeof init.headers === 'object' ? init.headers : {},
    body: init && typeof init.body === 'string' ? init.body : undefined,
  };

  if (!isAllowedRelayUrl(url)) {
    console.log(`[relay-fetch] refused (host not allowed): ${String(url)}`);
    return errorEnvelope('host_not_allowed');
  }

  console.log(`[relay-fetch] -> ${normalizedInit.method} ${String(url)}`);
  try {
    const result = await transport(String(url), normalizedInit, { timeoutMs: opts.timeoutMs });
    console.log(`[relay-fetch] <- ${result.status} ${result.statusText || ''} (${String(url)})`);
    return {
      ok: !!result.ok,
      status: result.status,
      statusText: result.statusText || '',
      body: typeof result.body === 'string' ? result.body : '',
    };
  } catch (err) {
    // A TLS/cert failure surfaces here (e.g. UNABLE_TO_VERIFY_LEAF_SIGNATURE,
    // SELF_SIGNED_CERT_IN_CHAIN, CERT_*, ECONNRESET). Log the full chain so the terminal disambiguates
    // "bridge not called" (no line) from "main fetch failed" (this line with the cert error).
    const cause = err && err.cause;
    const detail =
      `name=${err && err.name} code=${err && err.code} message=${err && err.message}` +
      (cause ? ` causeCode=${cause.code} causeMsg=${cause.message}` : '');
    console.log(`[relay-fetch] !! transport error (${String(url)}): ${detail}`);
    return errorEnvelope(err && err.message ? err.message : String(err));
  }
}

module.exports = {
  RELAY_FETCH_ALLOWED_HOSTS,
  RELAY_FETCH_TIMEOUT_MS,
  isAllowedRelayUrl,
  getRelayCaCertificates,
  httpsRelayFetch,
  performRelayFetch,
};
