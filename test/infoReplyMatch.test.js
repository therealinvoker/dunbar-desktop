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
  DEFAULT_MAX_REPLIES_PER_REQUEST,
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

test('matchReplies: groups ALL eligible replies per request token, ascending by time', () => {
  const first = { handle: '4155550100', text: 'March 3', timestampMs: 1_000_000 + 2 * DAY };
  const later = { handle: '4155550100', text: 'April 4', timestampMs: 1_000_000 + 5 * DAY };
  const noise = { handle: '9990000000', text: 'unrelated', timestampMs: 1_000_000 + DAY };

  const groups = matchReplies([later, first, noise], [req()]);

  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].request.token, 'tok1');
  // BOTH matching replies are kept (no longer earliest-only), in ascending timestamp order so a
  // caller can let a later message win per field.
  assert.deepStrictEqual(
    groups[0].replies.map((r) => r.timestampMs),
    [1_000_000 + 2 * DAY, 1_000_000 + 5 * DAY],
  );
});

test('matchReplies: keeps only the most-recent K replies per request (K bound)', () => {
  const K = DEFAULT_MAX_REPLIES_PER_REQUEST;
  // K + 3 in-window replies for the one request; the 3 OLDEST must be dropped.
  const replies = [];
  for (let i = 0; i < K + 3; i += 1) {
    replies.push({ handle: '4155550100', text: `msg ${i}`, timestampMs: 1_000_000 + (i + 1) * DAY });
  }

  const groups = matchReplies(replies, [req({ expiresAt: 1_000_000 + 90 * DAY })], { windowMs: 90 * DAY });

  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].replies.length, K, 'capped to K');
  // The kept window is the most-recent K (timestamps of msg 3..K+2), still ascending.
  const kept = groups[0].replies.map((r) => r.timestampMs);
  assert.strictEqual(kept[0], 1_000_000 + 4 * DAY, 'oldest 3 dropped → first kept is the 4th');
  assert.strictEqual(kept[kept.length - 1], 1_000_000 + (K + 3) * DAY, 'last kept is the most recent');
});

test('matchReplies: a custom maxPerRequest overrides the K default', () => {
  const replies = [
    { handle: '4155550100', text: 'a', timestampMs: 1_000_000 + DAY },
    { handle: '4155550100', text: 'b', timestampMs: 1_000_000 + 2 * DAY },
    { handle: '4155550100', text: 'c', timestampMs: 1_000_000 + 3 * DAY },
  ];

  const groups = matchReplies(replies, [req()], { maxPerRequest: 2 });

  assert.strictEqual(groups[0].replies.length, 2);
  assert.deepStrictEqual(groups[0].replies.map((r) => r.text), ['b', 'c']); // most-recent 2
});

test('matchReplies: a reply eligible for two requests is grouped under the most-recently-sent one', () => {
  const older = req({ token: 'old', sentAt: 1_000_000 });
  const newer = req({ token: 'new', sentAt: 1_000_000 + 3 * DAY });
  const reply = { handle: '4155550100', text: 'March 3', timestampMs: 1_000_000 + 4 * DAY };

  const groups = matchReplies([reply], [older, newer]);

  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].request.token, 'new'); // most-recent ask wins the reply
});
