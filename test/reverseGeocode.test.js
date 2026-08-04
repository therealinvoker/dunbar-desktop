'use strict';

// Unit tests for lib/reverseGeocode — the DESKTOP main-process reverse geocoder for the app view's
// Where rail (coords→place name). This path exists because Nominatim's `/reverse` sends no
// `Access-Control-Allow-Origin` header, so the webview's browser `fetch` is blocked by CORS; routing
// through main (Node `https`, not subject to browser CORS, with a compliant User-Agent) fixes it.
// Covers the URL builder and the injectable-transport `reverseGeocode` (compliant User-Agent, raw
// payload pass-through, and its never-throws failure paths) — without Electron or a live network.
// Mirrors the lib/forwardGeocode test style.

const test = require('node:test');
const assert = require('node:assert');

const geo = require('../lib/reverseGeocode');

// ── buildReverseGeocodeUrl ───────────────────────────────────────────────────────────────────────

test('buildReverseGeocodeUrl: hits Nominatim reverse with jsonv2 + full address breakdown', () => {
  const url = geo.buildReverseGeocodeUrl(50.1163, -122.9574);

  assert.match(url, /^https:\/\/nominatim\.openstreetmap\.org\/reverse\?/);
  assert.match(url, /format=jsonv2/);
  assert.match(url, /lat=50\.1163/);
  assert.match(url, /lon=-122\.9574/);
  assert.match(url, /addressdetails=1/);
});

test('buildReverseGeocodeUrl: a non-finite coordinate yields null (no request)', () => {
  const fromNaN = geo.buildReverseGeocodeUrl(Number.NaN, -122.9);
  const fromMissing = geo.buildReverseGeocodeUrl(undefined, undefined);

  assert.strictEqual(fromNaN, null);
  assert.strictEqual(fromMissing, null);
});

// ── reverseGeocode (injectable transport) ────────────────────────────────────────────────────────

test('reverseGeocode: sends a compliant User-Agent and returns the RAW Nominatim payload', async () => {
  const payload = { addresstype: 'suburb', address: { suburb: 'Whistler Village', town: 'Whistler' } };
  let seen = null;
  const transport = async (url, opts) => {
    seen = { url, opts };
    return { status: 200, body: JSON.stringify(payload) };
  };

  const result = await geo.reverseGeocode({ lat: 50.1163, lng: -122.9574 }, { transport });

  // The main process returns the raw payload untouched — the app runs its own parseReverseGeocode.
  assert.deepStrictEqual(result, payload);
  assert.match(seen.url, /lat=50\.1163/);
  // The real https transport is what sets the UA header; assert the module exposes a compliant,
  // identifying User-Agent per Nominatim's usage policy (reused from the forward geocoder).
  assert.match(geo.REVERSE_GEOCODE_USER_AGENT, /^Dunbar\/\d+\.\d+\.\d+ \(\+https:\/\/thedunbar\.app\)$/);
});

test('reverseGeocode: a non-finite coordinate short-circuits to null without calling the transport', async () => {
  let called = false;
  const transport = async () => {
    called = true;
    return { status: 200, body: '{}' };
  };

  const result = await geo.reverseGeocode({ lat: Number.NaN, lng: -122.9 }, { transport });

  assert.strictEqual(result, null);
  assert.strictEqual(called, false);
});

test('reverseGeocode: a non-200, bad JSON, or thrown transport all resolve to null', async () => {
  const coord = { lat: 50.1, lng: -122.9 };
  const non200 = await geo.reverseGeocode(coord, { transport: async () => ({ status: 429, body: '' }) });
  const badJson = await geo.reverseGeocode(coord, { transport: async () => ({ status: 200, body: 'not json' }) });
  const threw = await geo.reverseGeocode(coord, {
    transport: async () => {
      throw new Error('TLS blew up');
    },
  });

  assert.strictEqual(non200, null);
  assert.strictEqual(badJson, null);
  assert.strictEqual(threw, null);
});
