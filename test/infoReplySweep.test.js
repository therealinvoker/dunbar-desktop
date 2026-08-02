'use strict';

// Unit tests for lib/infoReplySweep.js — the PURE proposal builder (matcher + extractor glue).
// Nothing is applied; it returns confirm-then-apply proposals. The impure scanInfoReplies is not
// exercised here (it needs the native driver + chat.db).

const test = require('node:test');
const assert = require('node:assert');

const { buildInfoAnswerProposals, modelResultKeys, appleDateToMs } = require('../lib/infoReplySweep');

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

test('buildInfoAnswerProposals: a Canadian address model guess → a normalized mailing-address proposal (regression)', async () => {
  // Reproduces the live-run failure end-to-end: every matched reply came back ok=true with an empty
  // validated-fields array because extractMailingAddress rejected a valid Canadian address (alphanumeric
  // street number "8999B" + non-US postal code "V8E 0G6"). With the fix the model guess re-validates.
  const requests = [
    {
      token: 'tok-ca',
      personId: 'p-ca',
      sentAt: 1_000_000,
      status: 'pending',
      fields: ['mailing_address'],
      handles: ['+1 604 555 0142'],
    },
  ];
  const replies = [
    {
      handle: '6045550142',
      text: "My address is 8999B Trudy's Lndg, Whistler, BC, V8E 0G6",
      timestampMs: 1_000_000 + DAY,
      isFromMe: 0,
    },
  ];
  const diags = [];
  const fakeModel = async () => ({ mailing_address: "8999B Trudy's Lndg, Whistler, BC, V8E 0G6" });

  const proposals = await buildInfoAnswerProposals({
    replies,
    requests,
    extractModel: fakeModel,
    onDiag: (d) => diags.push(d),
  });

  assert.strictEqual(proposals.length, 1);
  assert.strictEqual(proposals[0].token, 'tok-ca');
  assert.deepStrictEqual(proposals[0].fields, ['mailing_address']);
  assert.strictEqual(proposals[0].answers.mailing_address, "8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
  // The NON-PII diag surfaces the model key and (now) an empty dropped set.
  const extracted = diags.find((d) => d.event === 'extracted');
  assert.deepStrictEqual(extracted.modelKeys, ['mailing_address']);
  assert.deepStrictEqual(extracted.dropped, []);
});

test('buildInfoAnswerProposals: email, phone and birthday model guesses all validate into one proposal', async () => {
  // Confirms the bug was address-specific: the other three fields validate from a model guess just fine.
  const requests = [
    {
      token: 'tok-all',
      personId: 'p-all',
      sentAt: 1_000_000,
      status: 'pending',
      fields: ['email', 'phone', 'birthday'],
      handles: ['4155550100'],
    },
  ];
  // The birthday must be grounded in the reply (the model is primary but never hallucinates a value the
  // friend didn't write); email/phone are format-validated, not grounded, so the model may supply them.
  const replies = [
    { handle: '4155550100', text: 'here you go! my bday is March 14', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];
  const fakeModel = async () => ({
    email: 'Jane@Doe.com',
    phone: '+1 (206) 555-0199',
    birthday: 'March 14',
  });

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel });

  assert.strictEqual(proposals.length, 1);
  assert.strictEqual(proposals[0].answers.email, 'jane@doe.com');
  assert.strictEqual(proposals[0].answers.phone, '+12065550199');
  assert.deepStrictEqual(proposals[0].answers.birthday, { month: 3, day: 14 });
  assert.deepStrictEqual(proposals[0].fields.sort(), ['birthday', 'email', 'phone']);
});

test('buildInfoAnswerProposals: diag reports a dropped field when a model value fails re-validation', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['email'], handles: ['4155550100'] },
  ];
  const replies = [
    { handle: '4155550100', text: 'thanks so much!!', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];
  const diags = [];
  const fakeModel = async () => ({ email: 'not-an-email' }); // model returned a value, validator rejects it

  await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel, onDiag: (d) => diags.push(d) });

  const extracted = diags.find((d) => d.event === 'extracted');
  assert.deepStrictEqual(extracted.modelKeys, ['email']); // model DID return something…
  assert.deepStrictEqual(extracted.fields, []); // …but it failed validation
  // → surfaced as dropped WITH a non-PII reason code (field name + reason only, never the value).
  assert.deepStrictEqual(extracted.dropped, [{ field: 'email', reason: 'invalid-format' }]);
});

test('buildInfoAnswerProposals: a model address NOT grounded in the reply is dropped (no proposal, reason surfaced)', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['mailing_address'], handles: ['4155550100'] },
  ];
  const replies = [
    { handle: '4155550100', text: "thanks, I'll text it over later!", timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];
  const diags = [];
  // The model returns an address the friend never wrote → grounding drops it (anti-hallucination).
  const fakeModel = async () => ({ mailing_address: '742 Evergreen Terrace, Springfield, OR 97477' });

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel, onDiag: (d) => diags.push(d) });

  assert.deepStrictEqual(proposals, []);
  const extracted = diags.find((d) => d.event === 'extracted');
  assert.deepStrictEqual(extracted.modelKeys, ['mailing_address']); // model returned a value…
  assert.deepStrictEqual(extracted.fields, []); // …but it wasn't grounded in the reply
  assert.deepStrictEqual(extracted.dropped, [{ field: 'mailing_address', reason: 'not-grounded' }]);
});

test('modelResultKeys: lists only keys with a non-empty value; [] for null/empty', () => {
  assert.deepStrictEqual(modelResultKeys({ email: 'a@b.com', phone: null, mailing_address: '' }), ['email']);
  assert.deepStrictEqual(modelResultKeys(null), []);
  assert.deepStrictEqual(modelResultKeys({ birthday: { month: 3, day: 14 } }), ['birthday']);
});

test('appleDateToMs: converts nanoseconds and seconds Apple-epoch to ms', () => {
  // 2001-01-01T00:00:00Z is APPLE_EPOCH; date 0 → that instant in ms.
  assert.strictEqual(appleDateToMs(0), 978307200 * 1000);
  // Nanosecond form (> 1e10) is divided by 1e9 first: 2e12 ns → 2000 s past the epoch.
  assert.strictEqual(appleDateToMs(2_000_000_000_000), (2000 + 978307200) * 1000);
  assert.strictEqual(appleDateToMs('nope'), null);
});
