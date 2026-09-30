'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isExternalHttpUrl } = require('../lib/externalUrl');

const APP_ORIGIN = 'http://127.0.0.1:51733';

test('an absolute https link to an external host is external (the message-link bug)', () => {
  // The exact shape from the bug report: a Shopify product link shared in a message.
  assert.equal(isExternalHttpUrl('https://dmndbxx.com/products/xx4', APP_ORIGIN), true);
  assert.equal(isExternalHttpUrl('http://example.com/page', APP_ORIGIN), true);
  // A bare www host is linkified to https before it reaches us, so it arrives absolute.
  assert.equal(isExternalHttpUrl('https://www.example.com', APP_ORIGIN), true);
});

test('the app’s own loopback origin is NOT external (in-app navigation is untouched)', () => {
  assert.equal(isExternalHttpUrl('http://127.0.0.1:51733/person/42', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl('http://127.0.0.1:51733/person/42', null), false);
  assert.equal(isExternalHttpUrl('http://localhost:3000/foo', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl('http://[::1]:3000/foo', APP_ORIGIN), false);
});

test('a same-origin absolute URL on a non-loopback origin is still in-app', () => {
  assert.equal(isExternalHttpUrl('https://app.example.com/x', 'https://app.example.com'), false);
  assert.equal(isExternalHttpUrl('https://app.example.com/x', 'https://other.example.com'), true);
});

test('relative, bare, and opaque URLs are treated as in-app (never external)', () => {
  assert.equal(isExternalHttpUrl('/person/42', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl('person/42', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl('', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl(null, APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl(undefined, APP_ORIGIN), false);
});

test('non-http(s) schemes are NOT classified here (handled by EXTERNAL_SCHEME_RE / mailCompose)', () => {
  // These reach handOffExternal via other predicates; isExternalHttpUrl must stay narrow.
  assert.equal(isExternalHttpUrl('sms:+15551234567', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl('mailto:jane@example.com', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl('tel:5551234567', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl('file:///Users/me/x.html', APP_ORIGIN), false);
  assert.equal(isExternalHttpUrl('x-apple.systempreferences:foo', APP_ORIGIN), false);
});
