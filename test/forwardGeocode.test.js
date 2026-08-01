'use strict';

// Unit tests for lib/forwardGeocode — the DESKTOP main-process forward geocoder for the app view's
// Where place search. Covers the pure URL builder + Nominatim parser and the injectable-transport
// `forwardGeocode` (compliant User-Agent, first-hit parse, and its never-throws failure paths) — all
// without Electron or a live network. Mirrors the lib/linkedinGeoScrape + lib/relayFetch test style.

const test = require('node:test');
const assert = require('node:assert');

const geo = require('../lib/forwardGeocode');

// ── buildForwardGeocodeUrl ───────────────────────────────────────────────────────────────────────

test('buildForwardGeocodeUrl: hits Nominatim search, caps at one result, and encodes the query', () => {
  const url = geo.buildForwardGeocodeUrl('Calgary, AB');

  assert.match(url, /^https:\/\/nominatim\.openstreetmap\.org\/search\?/);
  assert.match(url, /format=json/);
  assert.match(url, /limit=1/);
  assert.match(url, /q=Calgary%2C%20AB/);
});

// ── parseForwardGeocode ──────────────────────────────────────────────────────────────────────────

test('parseForwardGeocode: parses the first hit into { lat, lng, bounds }', () => {
  const parsed = geo.parseForwardGeocode([
    { lat: '51.0453', lon: '-114.0581', boundingbox: ['50.8', '51.2', '-114.3', '-113.8'] },
    { lat: '0', lon: '0' },
  ]);

  assert.deepStrictEqual(parsed, {
    lat: 51.0453,
    lng: -114.0581,
    bounds: { south: 50.8, north: 51.2, west: -114.3, east: -113.8 },
  });
});

test('parseForwardGeocode: a hit without a bounding box yields bounds:null', () => {
  const parsed = geo.parseForwardGeocode([{ lat: '43.65', lon: '-79.38' }]);

  assert.deepStrictEqual(parsed, { lat: 43.65, lng: -79.38, bounds: null });
});

test('parseForwardGeocode: rejects an empty array, junk, and Null-Island coordinates', () => {
  const empty = geo.parseForwardGeocode([]);
  const junk = geo.parseForwardGeocode('not-an-array');
  const nullIsland = geo.parseForwardGeocode([{ lat: '0', lon: '0' }]);

  assert.strictEqual(empty, null);
  assert.strictEqual(junk, null);
  assert.strictEqual(nullIsland, null);
});

// ── forwardGeocode (injectable transport) ────────────────────────────────────────────────────────

test('forwardGeocode: sends a compliant User-Agent and returns the parsed first hit', async () => {
  let seen = null;
  const transport = async (url, opts) => {
    seen = { url, opts };
    return {
      status: 200,
      body: JSON.stringify([{ lat: '51.0453', lon: '-114.0581', boundingbox: ['50.8', '51.2', '-114.3', '-113.8'] }]),
    };
  };

  const result = await geo.forwardGeocode('Calgary', { transport });

  assert.deepStrictEqual(result, {
    lat: 51.0453,
    lng: -114.0581,
    bounds: { south: 50.8, north: 51.2, west: -114.3, east: -113.8 },
  });
  // The transport is handed the built URL; the real https transport is what sets the UA header, so we
  // assert the module exposes a compliant, identifying User-Agent per Nominatim's usage policy.
  assert.match(seen.url, /q=Calgary/);
  assert.match(geo.FORWARD_GEOCODE_USER_AGENT, /^Dunbar\/\d+\.\d+\.\d+ \(\+https:\/\/thedunbar\.app\)$/);
});

test('forwardGeocode: a blank query short-circuits to null without calling the transport', async () => {
  let called = false;
  const transport = async () => {
    called = true;
    return { status: 200, body: '[]' };
  };

  const result = await geo.forwardGeocode('   ', { transport });

  assert.strictEqual(result, null);
  assert.strictEqual(called, false);
});

test('forwardGeocode: a non-200, bad JSON, empty match, or thrown transport all resolve to null', async () => {
  const non200 = await geo.forwardGeocode('x', { transport: async () => ({ status: 429, body: '' }) });
  const badJson = await geo.forwardGeocode('x', { transport: async () => ({ status: 200, body: 'not json' }) });
  const noMatch = await geo.forwardGeocode('x', { transport: async () => ({ status: 200, body: '[]' }) });
  const threw = await geo.forwardGeocode('x', {
    transport: async () => {
      throw new Error('TLS blew up');
    },
  });

  assert.strictEqual(non200, null);
  assert.strictEqual(badJson, null);
  assert.strictEqual(noMatch, null);
  assert.strictEqual(threw, null);
});
