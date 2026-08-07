'use strict';

// Unit tests for the PURE macOS deep-link parser (lib/deepLink.js). No Electron — the parser is a
// plain string→object function, so it runs under `node --test` like the rest of the suite. Verifies
// the circle-invite query + path forms, the friend-update forms, tolerance of extra query/hash/
// trailing-slash, and that every unrelated scheme / unknown kind / malformed token returns null (so a
// stray or hostile link can never be routed into the app view).

const test = require('node:test');
const assert = require('node:assert');

const { parseDeepLink, routeForDeepLink } = require('../lib/deepLink');

// A representative valid token (base62-ish, 24 chars — within the 16–256 window).
const TOKEN = 'Ab3d_Ef6g-Hi9jKl2mNo5pQr';

test('parses the circle-invite QUERY form', () => {
  assert.deepEqual(parseDeepLink(`dunbar://circle-invite?token=${TOKEN}`), {
    kind: 'circle-invite',
    token: TOKEN,
  });
});

test('parses the circle-invite PATH form', () => {
  assert.deepEqual(parseDeepLink(`dunbar://circle-invite/${TOKEN}`), {
    kind: 'circle-invite',
    token: TOKEN,
  });
});

test('tolerates a trailing slash, extra query params, and a hash', () => {
  assert.deepEqual(parseDeepLink(`dunbar://circle-invite/${TOKEN}/?foo=bar#frag`), {
    kind: 'circle-invite',
    token: TOKEN,
  });
  assert.deepEqual(parseDeepLink(`dunbar://circle-invite?utm=x&token=${TOKEN}&y=1`), {
    kind: 'circle-invite',
    token: TOKEN,
  });
});

test('accepts the scheme case-insensitively', () => {
  assert.deepEqual(parseDeepLink(`Dunbar://circle-invite?token=${TOKEN}`), {
    kind: 'circle-invite',
    token: TOKEN,
  });
});

test('parses the friend-update forms too', () => {
  assert.deepEqual(parseDeepLink(`dunbar://friend-update?token=${TOKEN}`), {
    kind: 'friend-update',
    token: TOKEN,
  });
  assert.deepEqual(parseDeepLink(`dunbar://friend-update/${TOKEN}`), {
    kind: 'friend-update',
    token: TOKEN,
  });
});

test('rejects an unrelated scheme (e.g. the website universal link)', () => {
  assert.equal(parseDeepLink(`https://thedunbar.app/circle-invite/${TOKEN}`), null);
  assert.equal(parseDeepLink(`http://circle-invite/${TOKEN}`), null);
  assert.equal(parseDeepLink(`dunbarapp://circle-invite?token=${TOKEN}`), null);
});

test('rejects an unrelated dunbar:// path (the sync handoff link is separate)', () => {
  assert.equal(
    parseDeepLink('dunbar://import?host=192.168.1.9&port=5555&token=abc123&mode=fulldb'),
    null,
  );
  assert.equal(parseDeepLink(`dunbar://something-else/${TOKEN}`), null);
});

test('rejects a malformed token (too short, bad chars, or missing)', () => {
  assert.equal(parseDeepLink('dunbar://circle-invite?token=short'), null);
  assert.equal(parseDeepLink('dunbar://circle-invite/short'), null);
  assert.equal(parseDeepLink(`dunbar://circle-invite/bad token with spaces ${''}`), null);
  assert.equal(parseDeepLink('dunbar://circle-invite/has.dots.not.allowed'), null);
  assert.equal(parseDeepLink('dunbar://circle-invite'), null);
  assert.equal(parseDeepLink('dunbar://circle-invite?token='), null);
});

test('rejects non-string / empty input', () => {
  assert.equal(parseDeepLink(''), null);
  assert.equal(parseDeepLink('   '), null);
  assert.equal(parseDeepLink(undefined), null);
  assert.equal(parseDeepLink(null), null);
  assert.equal(parseDeepLink(42), null);
});

test('routeForDeepLink builds the matching expo-router route', () => {
  assert.equal(
    routeForDeepLink({ kind: 'circle-invite', token: TOKEN }),
    `/circle-invite/${TOKEN}`,
  );
  assert.equal(
    routeForDeepLink({ kind: 'friend-update', token: TOKEN }),
    `/friend-update/${TOKEN}`,
  );
  assert.equal(routeForDeepLink(null), null);
  assert.equal(routeForDeepLink({ kind: 'nope', token: TOKEN }), null);
  assert.equal(routeForDeepLink({ kind: 'circle-invite', token: '' }), null);
});

test('parse → route round-trips both accepted circle-invite forms', () => {
  const expected = `/circle-invite/${TOKEN}`;
  assert.equal(routeForDeepLink(parseDeepLink(`dunbar://circle-invite?token=${TOKEN}`)), expected);
  assert.equal(routeForDeepLink(parseDeepLink(`dunbar://circle-invite/${TOKEN}`)), expected);
});
