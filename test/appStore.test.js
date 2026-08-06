'use strict';

// Unit tests for lib/appStore.js — the single App Store URL constant the left-rail invite encodes as a
// QR (unpaired) and copies to the clipboard (paired). Pins the exact value + its locale-neutral shape so
// a well-meaning edit can't slip in a `/us/` storefront segment or the wrong app id.

const test = require('node:test');
const assert = require('node:assert/strict');

const { APP_STORE_URL, APP_STORE_APP_ID } = require('../lib/appStore');

test('APP_STORE_URL is the exact locale-neutral Dunbar listing', () => {
  assert.equal(APP_STORE_URL, 'https://apps.apple.com/app/id6785679511');
});

test('APP_STORE_APP_ID is the Dunbar app id, and the URL is built from it', () => {
  assert.equal(APP_STORE_APP_ID, '6785679511');
  assert.equal(APP_STORE_URL, `https://apps.apple.com/app/id${APP_STORE_APP_ID}`);
});

test('APP_STORE_URL is https and locale-neutral (no /us/ or /<lang>/ storefront segment)', () => {
  assert.ok(APP_STORE_URL.startsWith('https://'), 'must be https so a scan is trusted + secure');
  // Locale-neutral: the path is exactly `/app/id<digits>` — no country/language segment before it.
  const { pathname } = new URL(APP_STORE_URL);
  assert.match(pathname, /^\/app\/id\d+$/);
});
