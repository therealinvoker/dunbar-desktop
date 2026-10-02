'use strict';

// Unit tests for lib/mailAccounts.js — the pure "which account do circle emails send from" default
// chooser. No Mail / AppleScript here; just the personal-over-work heuristic.

const test = require('node:test');
const assert = require('node:assert');

const { domainOf, isPersonalAddress, pickDefaultSenderAccount } = require('../lib/mailAccounts');

test('domainOf lowercases and extracts the domain', () => {
  assert.equal(domainOf('Ryan@Hootsuite.com'), 'hootsuite.com');
  assert.equal(domainOf('  a@b.co  '), 'b.co');
  assert.equal(domainOf('not-an-email'), '');
  assert.equal(domainOf(null), '');
});

test('isPersonalAddress recognizes common consumer providers', () => {
  assert.equal(isPersonalAddress('mrholmes@gmail.com'), true);
  assert.equal(isPersonalAddress('x@icloud.com'), true);
  assert.equal(isPersonalAddress('RyanH@hootsuite.com'), false);
});

test('pickDefaultSenderAccount prefers a personal account over a work one', () => {
  // Mirrors the real test Mac: two gmail + one work account → the first personal wins.
  assert.equal(
    pickDefaultSenderAccount(['RyanH@hootsuite.com', 'mrholmes@gmail.com', 'thekellyapp@gmail.com']),
    'mrholmes@gmail.com',
  );
});

test('pickDefaultSenderAccount returns "" when there is no clearly-personal account (leave Mail default)', () => {
  assert.equal(pickDefaultSenderAccount(['ryan@acme.com', 'ops@acme.com']), '');
  assert.equal(pickDefaultSenderAccount([]), '');
  assert.equal(pickDefaultSenderAccount(undefined), '');
});
