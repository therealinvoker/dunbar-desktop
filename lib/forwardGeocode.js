'use strict';

// Main-process FORWARD geocoder for the app view's Where place search — pure-ish + unit-testable.
//
// The embedded app view (dunbar-app on desktop) turns a free-text query ("Calgary") into a coordinate
// so the Where map can fly there even when the place has no meet-up history. Its default path is a
// browser `fetch` to OpenStreetMap's Nominatim `search` endpoint. Inside the <webview> that path is
// fragile: Nominatim's usage policy THROTTLES/blocks requests without an identifying `User-Agent`
// (which browser JS cannot set), a corp TLS-inspection proxy can reject the re-signed cert, and CORS
// preflights add another failure mode — so a typed place often silently resolved to `null` and the
// map never moved.
//
// Routing the call through the MAIN process fixes all three: Node `https` lets us send a COMPLIANT
// `User-Agent`, and we trust the UNION of Node's bundled roots + the OS/system trust store (reusing
// relayFetch's `getRelayCaCertificates`) so the request succeeds whether or not an inspection proxy is
// active, WITHOUT weakening TLS. Verification stays ON.
//
// SECURITY: this only ever talks to Nominatim over HTTPS and only sends the typed query (no key, no
// account, no PII). Every failure path resolves to `null` (never throws) so the app degrades to
// "no places found" exactly as the browser path does.

const https = require('node:https');
const { getRelayCaCertificates } = require('./relayFetch');

/** OpenStreetMap Nominatim's no-key forward geocoder. */
const FORWARD_GEOCODE_ENDPOINT = 'https://nominatim.openstreetmap.org/search';

/**
 * A COMPLIANT identifying User-Agent (Nominatim's usage policy REQUIRES one; browser fetch can't set
 * it, which is a key reason the webview path gets throttled). Identifies the app + a contact URL.
 */
const FORWARD_GEOCODE_USER_AGENT = 'Dunbar/1.4.0 (+https://thedunbar.app)';

/** Abort a forward-geocode request after this long so a hung request can't wedge the channel. */
const FORWARD_GEOCODE_TIMEOUT_MS = 10000;

/** Build the Nominatim `search` URL for `query` (capped at one result, no address breakdown). */
function buildForwardGeocodeUrl(query) {
  const q = typeof query === 'string' ? query.trim() : '';
  return `${FORWARD_GEOCODE_ENDPOINT}?format=json&limit=1&addressdetails=0&q=${encodeURIComponent(q)}`;
}

/** Coerce a Nominatim numeric field (string or number) to a finite number, or null. */
function toNumber(value) {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Reject non-finite, out-of-range, and Null-Island (0,0) coordinates the geocoder returns for junk. */
function isUsableCoord(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

/**
 * Nominatim's `boundingbox` is `[south, north, west, east]` as strings. Parse it into
 * `{ south, north, west, east }`, or null when it's missing/malformed.
 */
function parseBoundingBox(value) {
  if (!Array.isArray(value) || value.length < 4) return null;
  const south = toNumber(value[0]);
  const north = toNumber(value[1]);
  const west = toNumber(value[2]);
  const east = toNumber(value[3]);
  if (south === null || north === null || west === null || east === null) return null;
  return { south, north, west, east };
}

/**
 * Parse a Nominatim `search` payload (an array of hits) into `{ lat, lng, bounds }` from its FIRST
 * usable hit, or null when the array is empty / the hit has no usable coordinate. Pure — testable
 * without any IO.
 */
function parseForwardGeocode(payload) {
  if (!Array.isArray(payload) || payload.length === 0) return null;
  const first = payload[0];
  if (!first || typeof first !== 'object') return null;
  const lat = toNumber(first.lat);
  const lng = toNumber(first.lon);
  if (lat === null || lng === null || !isUsableCoord(lat, lng)) return null;
  return { lat, lng, bounds: parseBoundingBox(first.boundingbox) };
}

/**
 * Perform one HTTPS GET to Nominatim via the `https` module with the merged system CA set and a
 * compliant User-Agent, resolving to `{ status, body }`. Rejects (throws) on a transport/TLS error so
 * {@link forwardGeocode} can map it to null. `caOverride` is injectable for tests; a `null` override
 * forces the https default (bundled roots).
 */
function httpsForwardGeocode(url, opts = {}) {
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : FORWARD_GEOCODE_TIMEOUT_MS;
  const ca = opts.caOverride === undefined ? getRelayCaCertificates() : opts.caOverride || undefined;

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = https.request(
      String(url),
      {
        method: 'GET',
        headers: { 'User-Agent': FORWARD_GEOCODE_USER_AGENT, Accept: 'application/json' },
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
      req.destroy(new Error(`forward-geocode timed out after ${timeoutMs}ms`));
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
 * Forward-geocode a free-text query to `{ lat, lng, bounds }`, or null when it can't be resolved
 * (empty query / non-200 / bad JSON / no match / transport or TLS error). NEVER throws. `transport`
 * is injectable for tests (defaults to {@link httpsForwardGeocode}).
 */
async function forwardGeocode(query, opts = {}) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) return null;
  const transport = opts.transport || httpsForwardGeocode;
  try {
    const { status, body } = await transport(buildForwardGeocodeUrl(q), {
      timeoutMs: opts.timeoutMs,
      caOverride: opts.caOverride,
    });
    if (!(status >= 200 && status < 300)) return null;
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      return null;
    }
    return parseForwardGeocode(json);
  } catch {
    // Offline / TLS / aborted / DNS — degrade to null so the app shows "no places found".
    return null;
  }
}

module.exports = {
  FORWARD_GEOCODE_ENDPOINT,
  FORWARD_GEOCODE_USER_AGENT,
  FORWARD_GEOCODE_TIMEOUT_MS,
  buildForwardGeocodeUrl,
  parseForwardGeocode,
  httpsForwardGeocode,
  forwardGeocode,
};
