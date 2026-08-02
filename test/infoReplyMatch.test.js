'use strict';

// Unit tests for lib/infoReplyMatch.js — the pure TEXT-BACK reply matcher. Match by sender-handle +
// recency (D1/D2), drop our own outreach + tapbacks + outbound, and pick the most-recently-sent
// eligible request. Synthetic rows only (no chat.db).

const test = require('node:test');
const assert = require('node:assert');

const {
  normalizeHandle,
  isEligibleReply,
  matchReplyToRequest,
  matchReplies,
  DEFAULT_WINDOW_MS,
} = require('../lib/infoReplyMatch');

const DAY = 24 * 60 * 60 * 1000;

function req(over = {}) {
  return {
    token: 'tok1',
    personId: 'p1',
    sentAt: 1_000_000,
    expiresAt: 1_000_000 + 60 * DAY,
    status: 'pending',
    handles: ['+1 (415) 555-0100'],
    ...over,
  };
}

test('normalizeHandle: phones fold to last-10 digits; emails lowercase', () => {
  const a = normalizeHandle('+1 (415) 555-0100');
  const b = normalizeHandle('1-415-555-0100');
  const c = normalizeHandle('4155550100');
  const email = normalizeHandle('  Foo@Bar.COM ');

  assert.strictEqual(a, '4155550100');
  assert.strictEqual(b, '4155550100');
  assert.strictEqual(c, '4155550100');
  assert.strictEqual(email, 'foo@bar.com');
  assert.strictEqual(normalizeHandle(''), '');
});

test('isEligibleReply: drops outbound, tapbacks, reactions, empty, and Dunbar outreach', () => {
  const inbound = { text: 'hi', isFromMe: 0 };
  const outbound = { text: 'hi', isFromMe: 1 };
  const reactionType = { text: 'hi', isFromMe: 0, associatedMessageType: 2000 };
  const tapback = { text: 'Loved “see you Sunday”', isFromMe: 0 };
  const empty = { text: '   ', isFromMe: 0 };
  const ourOwn = {
    text: "Hi Sam, this is Alex's assistant Dunbar. Alex asked me to reach out so I can help them keep in better touch with you.",
    isFromMe: 0,
  };

  assert.strictEqual(isEligibleReply(inbound), true);
  assert.strictEqual(isEligibleReply(outbound), false);
  assert.strictEqual(isEligibleReply(reactionType), false);
  assert.strictEqual(isEligibleReply(tapback), false);
  assert.strictEqual(isEligibleReply(empty), false);
  assert.strictEqual(isEligibleReply(ourOwn), false);
});

test('matchReplyToRequest: matches by sender handle + after sentAt within window', () => {
  const reply = { handle: '4155550100', text: 'My birthday is March 3', timestampMs: 1_000_000 + 2 * DAY };

  const matched = matchReplyToRequest(reply, [req()]);

  assert.ok(matched);
  assert.strictEqual(matched.token, 'tok1');
});

test('matchReplyToRequest: rejects a reply from a different handle', () => {
  const reply = { handle: '9995550000', text: 'stuff', timestampMs: 1_000_000 + DAY };

  const matched = matchReplyToRequest(reply, [req()]);

  assert.strictEqual(matched, null);
});

test('matchReplyToRequest: rejects a reply BEFORE the request was sent', () => {
  const reply = { handle: '4155550100', text: 'stuff', timestampMs: 1_000_000 - DAY };

  const matched = matchReplyToRequest(reply, [req()]);

  assert.strictEqual(matched, null);
});

test('matchReplyToRequest: rejects a reply outside the 30-day window', () => {
  const reply = { handle: '4155550100', text: 'stuff', timestampMs: 1_000_000 + 31 * DAY };

  const matched = matchReplyToRequest(reply, [req({ expiresAt: 1_000_000 + 90 * DAY })]);

  assert.strictEqual(matched, null);
  assert.strictEqual(DEFAULT_WINDOW_MS, 30 * DAY);
});

test('matchReplyToRequest: past expiry is rejected even within the window', () => {
  const reply = { handle: '4155550100', text: 'stuff', timestampMs: 1_000_000 + 5 * DAY };

  const matched = matchReplyToRequest(reply, [req({ expiresAt: 1_000_000 + 2 * DAY })]);

  assert.strictEqual(matched, null);
});

test('matchReplyToRequest: among several matches, the most-recently-sent request wins', () => {
  const older = req({ token: 'old', sentAt: 1_000_000 });
  const newer = req({ token: 'new', sentAt: 1_000_000 + 3 * DAY });
  const reply = { handle: '4155550100', text: 'stuff', timestampMs: 1_000_000 + 4 * DAY };

  const matched = matchReplyToRequest(reply, [older, newer]);

  assert.strictEqual(matched.token, 'new');
});

test('matchReplyToRequest: skips already-received requests', () => {
  const reply = { handle: '4155550100', text: 'stuff', timestampMs: 1_000_000 + DAY };

  const matched = matchReplyToRequest(reply, [req({ status: 'received' })]);

  assert.strictEqual(matched, null);
});

test('matchReplies: pairs at most one (earliest) reply per request token', () => {
  const first = { handle: '4155550100', text: 'March 3', timestampMs: 1_000_000 + 2 * DAY };
  const later = { handle: '4155550100', text: 'April 4', timestampMs: 1_000_000 + 5 * DAY };
  const noise = { handle: '9990000000', text: 'unrelated', timestampMs: 1_000_000 + DAY };

  const pairs = matchReplies([later, first, noise], [req()]);

  assert.strictEqual(pairs.length, 1);
  assert.strictEqual(pairs[0].request.token, 'tok1');
  assert.strictEqual(pairs[0].reply.timestampMs, 1_000_000 + 2 * DAY); // the earliest
});
