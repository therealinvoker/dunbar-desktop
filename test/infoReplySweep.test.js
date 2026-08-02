'use strict';

// Unit tests for lib/infoReplySweep.js — the PURE proposal builder (matcher + extractor glue).
// Nothing is applied; it returns confirm-then-apply proposals. The impure scanInfoReplies is not
// exercised here (it needs the native driver + chat.db).

const test = require('node:test');
const assert = require('node:assert');

const { buildInfoAnswerProposals, appleDateToMs } = require('../lib/infoReplySweep');

const DAY = 24 * 60 * 60 * 1000;

// The LLM is now the PRIMARY extractor: proposals only build when an `extractModel` is injected. A
// null-returning fake stands in for "LLM ran but found nothing structured" — the deterministic
// re-validation in extractInfoAnswers then still grounds obvious values from the reply text.
const nullExtractor = async () => null;

test('buildInfoAnswerProposals: matched reply → one proposal with only the requested, parsed fields', async () => {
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

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: nullExtractor });

  assert.strictEqual(proposals.length, 1);
  assert.strictEqual(proposals[0].token, 'tok1');
  assert.deepStrictEqual(proposals[0].answers.birthday, { month: 3, day: 3 });
  assert.match(proposals[0].answers.mailing_address, /123 Main St/);
  assert.ok(!('email' in proposals[0].answers)); // not requested
});

test('buildInfoAnswerProposals: a matched reply with nothing parseable yields no proposal', async () => {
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

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: nullExtractor });

  assert.deepStrictEqual(proposals, []);
});

test('buildInfoAnswerProposals: unmatched replies are ignored', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['email'], handles: ['4155550100'] },
  ];
  const replies = [
    { handle: '9990000000', text: 'x@y.com', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: nullExtractor });

  assert.deepStrictEqual(proposals, []);
});

test('buildInfoAnswerProposals: no extractor (no LLM) → no proposals (never regex-only)', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['email'], handles: ['4155550100'] },
  ];
  const replies = [
    { handle: '4155550100', text: 'my email is jane@doe.com', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];

  // Even though the reply has an obvious email, with no injected model extractor the sweep produces
  // nothing — the desktop-side "path 2 requires an available LLM" gate.
  const proposals = await buildInfoAnswerProposals({ replies, requests });

  assert.deepStrictEqual(proposals, []);
});

test('buildInfoAnswerProposals: an LLM guess flows through validation into a proposal', async () => {
  const requests = [
    {
      token: 'tok1',
      personId: 'p1',
      sentAt: 1_000_000,
      status: 'pending',
      fields: ['mailing_address', 'birthday'],
      handles: ['4155550100'],
    },
  ];
  // A freeform reply regex alone would struggle with — the model resolves it.
  const replies = [
    {
      handle: '4155550100',
      text: "yeah I moved, it's the place on 412 Main St apt 3, and bday is the 14th of next month (June)",
      timestampMs: 1_000_000 + DAY,
      isFromMe: 0,
    },
  ];
  const calls = [];
  const fakeModel = async (text, fields) => {
    calls.push({ text, fields });
    return { mailing_address: '412 Main St apt 3', birthday: { month: 6, day: 14 } };
  };

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel });

  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].fields, ['mailing_address', 'birthday']);
  assert.strictEqual(proposals.length, 1);
  assert.match(proposals[0].answers.mailing_address, /412 Main St/);
  assert.deepStrictEqual(proposals[0].answers.birthday, { month: 6, day: 14 });
});

test('buildInfoAnswerProposals: a hallucinated model value is dropped by re-validation', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['email'], handles: ['4155550100'] },
  ];
  const replies = [
    { handle: '4155550100', text: 'thanks so much!!', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];
  // The model hallucinates an email that is not a valid address → validateModelEmail drops it.
  const fakeModel = async () => ({ email: 'not-an-email' });

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel });

  assert.deepStrictEqual(proposals, []);
});

test('appleDateToMs: converts nanoseconds and seconds Apple-epoch to ms', () => {
  // 2001-01-01T00:00:00Z is APPLE_EPOCH; date 0 → that instant in ms.
  assert.strictEqual(appleDateToMs(0), 978307200 * 1000);
  // Nanosecond form (> 1e10) is divided by 1e9 first: 2e12 ns → 2000 s past the epoch.
  assert.strictEqual(appleDateToMs(2_000_000_000_000), (2000 + 978307200) * 1000);
  assert.strictEqual(appleDateToMs('nope'), null);
});
