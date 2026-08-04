'use strict';

// Main-process REVERSE geocoder for the app view's Where rail — the coords→place-name lookup.
//
// The embedded app view (dunbar-app on desktop) turns a focused pin's / viewport's COORDINATE into
// place names (city / region) so the rail can operate at city scale. Its default path is a browser
// `fetch` to OpenStreetMap's Nominatim `reverse` endpoint. Inside the <webview> that path is BROKEN:
// the renderer is a web origin (http://127.0.0.1:<port>), so Chromium enforces CORS and Nominatim's
// `/reverse` returns NO `Access-Control-Allow-Origin` header → the browser blocks the response and
// every lookup fails ("centerCity=none"). (On the phone, React Native has no CORS, so it works.)
// The same origin also can't set an identifying `User-Agent`, and a corp TLS-inspection proxy can
// reject the re-signed cert.
//
// Routing the call through the MAIN process fixes all of that: Node `https` is NOT subject to browser
// CORS, lets us send a COMPLIANT `User-Agent`, and trusts the UNION of Node's bundled roots + the
// OS/system trust store (reusing relayFetch's `getRelayCaCertificates`) so the request succeeds
// whether or not an inspection proxy is active, WITHOUT weakening TLS. Verification stays ON.
//
// This DELIBERATELY returns the RAW Nominatim payload (parsed JSON) — not a distilled result — so the
// app's `reverse-geocode.ts` keeps its rich `parseReverseGeocode` (neighborhood→city climb, region
// aggregates, municipal-suffix normalization) as the single source of truth. Mirrors lib/forwardGeocode.js.
//
// SECURITY: this only ever talks to Nominatim over HTTPS and only sends the requested coordinate (no
// key, no account, no PII). Every failure path resolves to `null` (never throws) so the app degrades
// to a neutral label exactly as the browser path does.

const https = require('node:https');
const { getRelayCaCertificates } = require('./relayFetch');
const { FORWARD_GEOCODE_USER_AGENT } = require('./forwardGeocode');

/** OpenStreetMap Nominatim's no-key reverse geocoder. */
const REVERSE_GEOCODE_ENDPOINT = 'https://nominatim.openstreetmap.org/reverse';

/**
 * The COMPLIANT identifying User-Agent Nominatim's usage policy REQUIRES (browser fetch can't set it,
 * which is a key reason the webview path is throttled/blocked). Reused from the forward geocoder so the
 * app identifies itself identically on both Nominatim endpoints.
 */
const REVERSE_GEOCODE_USER_AGENT = FORWARD_GEOCODE_USER_AGENT;

/**
 * Reverse-geocode zoom (Nominatim `zoom` = detail level). 14 ≈ suburb/quarter granularity; kept in
 * lockstep with the app's `reverse-geocode.ts` REVERSE_ZOOM so the desktop path returns the same shape.
 */
const REVERSE_GEOCODE_ZOOM = 14;

/** Abort a reverse-geocode request after this long so a hung request can't wedge the channel. */
const REVERSE_GEOCODE_TIMEOUT_MS = 10000;

/** Coerce a coordinate field to a finite number, or null. */
function toNumber(value) {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * Build the Nominatim `reverse` URL for `{ lat, lng }` (jsonv2 + full address breakdown), or null when
 * the coordinate is non-finite so {@link reverseGeocode} can short-circuit without a request.
 */
function buildReverseGeocodeUrl(lat, lng) {
  const la = toNumber(lat);
  const ln = toNumber(lng);
  if (la === null || ln === null) return null;
  return `${REVERSE_GEOCODE_ENDPOINT}?format=jsonv2&lat=${la}&lon=${ln}&zoom=${REVERSE_GEOCODE_ZOOM}&addressdetails=1`;
}

/**
 * Perform one HTTPS GET to Nominatim via the `https` module with the merged system CA set and a
 * compliant User-Agent, resolving to `{ status, body }`. Rejects (throws) on a transport/TLS error so
 * {@link reverseGeocode} can map it to null. `caOverride` is injectable for tests; a `null` override
 * forces the https default (bundled roots).
 */
function httpsReverseGeocode(url, opts = {}) {
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : REVERSE_GEOCODE_TIMEOUT_MS;
  const ca = opts.caOverride === undefined ? getRelayCaCertificates() : opts.caOverride || undefined;

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = https.request(
      String(url),
      {
        method: 'GET',
        headers: { 'User-Agent': REVERSE_GEOCODE_USER_AGENT, Accept: 'application/json' },
        ca,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`reverse-geocode timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.end();
  });
}

/**
 * Reverse-geocode a coordinate to the RAW Nominatim payload (a parsed JSON object), or null when it
 * can't be resolved (non-finite coord / non-200 / bad JSON / transport or TLS error). NEVER throws —
 * the app treats null exactly like a failed fetch and degrades to a neutral label. `transport` is
 * injectable for tests (defaults to {@link httpsReverseGeocode}).
 */
async function reverseGeocode(coord, opts = {}) {
  const url = buildReverseGeocodeUrl(coord && coord.lat, coord && coord.lng);
  if (!url) return null;
  const transport = opts.transport || httpsReverseGeocode;
  try {
    const { status, body } = await transport(url, {
      timeoutMs: opts.timeoutMs,
      caOverride: opts.caOverride,
    });
    // A non-200 (e.g. 429 rate-limit / 5xx) is transient — null so the app doesn't cache the miss.
    if (!(status >= 200 && status < 300)) return null;
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  } catch {
    // Offline / TLS / aborted / DNS — degrade to null so the app shows a neutral label.
    return null;
  }
}

module.exports = {
  REVERSE_GEOCODE_ENDPOINT,
  REVERSE_GEOCODE_USER_AGENT,
  REVERSE_GEOCODE_ZOOM,
  REVERSE_GEOCODE_TIMEOUT_MS,
  buildReverseGeocodeUrl,
  httpsReverseGeocode,
  reverseGeocode,
};
