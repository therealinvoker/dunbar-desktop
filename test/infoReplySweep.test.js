'use strict';

// Unit tests for lib/infoReplySweep.js — the PURE proposal builder (matcher + extractor glue).
// Nothing is applied; it returns confirm-then-apply proposals. The impure scanInfoReplies is not
// exercised here (it needs the native driver + chat.db).

const test = require('node:test');
const assert = require('node:assert');

const { buildInfoAnswerProposals, appleDateToMs } = require('../lib/infoReplySweep');

const DAY = 24 * 60 * 60 * 1000;

test('buildInfoAnswerProposals: matched reply → one proposal with only the requested, parsed fields', () => {
  const requests = [
    {
      token: 'tok1',
      personId: 'p1',
      sentAt: 1_000_000,
      expiresAt: 1_000_000 + 60 * DAY,
      status: 'pending',
      fields: ['birthday', 'mailing_address'],
      handles: ['+1 415 555 0100'],
    },
  ];
  const replies = [
    {
      handle: '4155550100',
      text: 'Sure! Birthday is March 3, and 123 Main St, Austin TX 78701',
      timestampMs: 1_000_000 + 2 * DAY,
      isFromMe: 0,
    },
  ];

  const proposals = buildInfoAnswerProposals({ replies, requests });

  assert.strictEqual(proposals.length, 1);
  assert.strictEqual(proposals[0].token, 'tok1');
  assert.deepStrictEqual(proposals[0].answers.birthday, { month: 3, day: 3 });
  assert.match(proposals[0].answers.mailing_address, /123 Main St/);
  assert.ok(!('email' in proposals[0].answers)); // not requested
});

test('buildInfoAnswerProposals: a matched reply with nothing parseable yields no proposal', () => {
  const requests = [
    {
      token: 'tok1',
      personId: 'p1',
      sentAt: 1_000_000,
      status: 'pending',
      fields: ['birthday'],
      handles: ['4155550100'],
    },
  ];
  const replies = [
    { handle: '4155550100', text: 'thanks, will do!', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];

  const proposals = buildInfoAnswerProposals({ replies, requests });

  assert.deepStrictEqual(proposals, []);
});

test('buildInfoAnswerProposals: unmatched replies are ignored', () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['email'], handles: ['4155550100'] },
  ];
  const replies = [
    { handle: '9990000000', text: 'x@y.com', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];

  const proposals = buildInfoAnswerProposals({ replies, requests });

  assert.deepStrictEqual(proposals, []);
});

test('appleDateToMs: converts nanoseconds and seconds Apple-epoch to ms', () => {
  // 2001-01-01T00:00:00Z is APPLE_EPOCH; date 0 → that instant in ms.
  assert.strictEqual(appleDateToMs(0), 978307200 * 1000);
  // Nanosecond form (> 1e10) is divided by 1e9 first: 2e12 ns → 2000 s past the epoch.
  assert.strictEqual(appleDateToMs(2_000_000_000_000), (2000 + 978307200) * 1000);
  assert.strictEqual(appleDateToMs('nope'), null);
});
