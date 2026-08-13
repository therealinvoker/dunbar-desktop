'use strict';

// Unit tests for lib/infoReplySweep.js — the PURE proposal builder (matcher + extractor glue).
// Nothing is applied; it returns confirm-then-apply proposals. The impure scanInfoReplies is not
// exercised here (it needs the native driver + chat.db).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildInfoAnswerProposals,
  dedupeRepliesByText,
  modelResultKeys,
  appleDateToMs,
  buildReplyScanQuery,
  scanInfoReplies,
} = require('../lib/infoReplySweep');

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

test('buildInfoAnswerProposals (repro): an unrelated bare "2" reply does NOT become a "2" address proposal', async () => {
  // The live Andrew Reid bug: a still-pending mailing_address request, and the ONLY in-window inbound
  // reply is a bare "2" from a different conversation ("one burner or two?"). An echoing model returns
  // that token as the address; grounding passes ("2" is in the reply). The plausibility gate must stop
  // it so NO "Mailing address → 2" suggested update is produced.
  // Mirrors the observed model behavior: it correctly returns null for prose ("Grab a bbq brush…") but
  // wrongly echoed the bare token "2" as the address. The plausibility gate is what must catch the "2".
  const echoBareTokenModel = async (text) => {
    const t = String(text || '').trim();
    return /^\d{1,3}$/.test(t) ? { mailing_address: t } : null;
  };
  const requests = [
    {
      token: 'tokAndrew',
      personId: 'contact_andrew',
      sentAt: 1_000_000,
      status: 'pending',
      fields: ['mailing_address'],
      handles: ['+16047241500'],
    },
  ];
  const replies = [
    { handle: '+16047241500', text: '2', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
    { handle: '+16047241500', text: 'Grab a bbq brush. Should be clean now tho', timestampMs: 1_000_000 + 2 * DAY, isFromMe: 0 },
  ];

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: echoBareTokenModel });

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

test('buildInfoAnswerProposals: threads message identity (rowid/timestampMs/handle) to the extractor as meta', async () => {
  // The extractor contract is `extractModel(text, fields, meta)` — meta is passed ADDITIVELY so a
  // caching wrapper can key on message identity. A plain (text, fields) extractor ignores it (proven by
  // every other test), but here we assert the third arg is present and correct.
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['mailing_address'], handles: ['4155550100'] },
  ];
  const replies = [
    { rowid: 4242, handle: '4155550100', text: '123 Main St, Austin TX', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
  ];
  const metas = [];
  const fakeModel = async (text, fields, meta) => {
    metas.push(meta);
    return { mailing_address: '123 Main St, Austin TX' };
  };

  await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel });

  assert.strictEqual(metas.length, 1);
  assert.deepStrictEqual(metas[0], { rowid: 4242, timestampMs: 1_000_000 + DAY, handle: '4155550100' });
});

test('buildInfoAnswerProposals: a caching extractor yields IDENTICAL proposals to the raw extractor, but re-models nothing on the 2nd sweep', async () => {
  // End-to-end proof the cache is a pure efficiency layer: cold-cache proposals == raw-extractor
  // proposals, and a warm-cache second sweep produces the SAME proposals without re-calling the model.
  const infoExtractCache = require('../lib/infoExtractCache');
  const os2 = require('node:os');
  const path2 = require('node:path');
  const fs2 = require('node:fs');
  infoExtractCache.configure(path2.join(fs2.mkdtempSync(path2.join(os2.tmpdir(), 'dunbar-sweep-cache-')), 'c.json'));

  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['mailing_address', 'birthday'], handles: ['4155550100'] },
  ];
  const replies = [
    { rowid: 1, handle: '4155550100', text: 'my address is 123 Main St, Austin TX 78701', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
    { rowid: 2, handle: '4155550100', text: 'oh and my birthday is March 3', timestampMs: 1_000_000 + 2 * DAY, isFromMe: 0 },
  ];

  let rawCalls = 0;
  const rawModel = async (text) => {
    rawCalls += 1;
    return addressLikeModel(text);
  };
  const rawProposals = await buildInfoAnswerProposals({ replies, requests, extractModel: rawModel });

  let cachedCalls = 0;
  const countingBase = async (text) => {
    cachedCalls += 1;
    return addressLikeModel(text);
  };
  const cachingExtractor = infoExtractCache.createCachingExtractor({
    extractModel: countingBase,
    identity: { providerId: 'mlx' },
  });

  const cold = await buildInfoAnswerProposals({ replies, requests, extractModel: cachingExtractor });
  const warm = await buildInfoAnswerProposals({ replies, requests, extractModel: cachingExtractor });

  assert.deepStrictEqual(cold, rawProposals, 'cold-cache proposals match the raw extractor exactly');
  assert.deepStrictEqual(warm, rawProposals, 'warm-cache proposals are identical — behavior is unchanged');
  assert.strictEqual(cachedCalls, rawCalls, 'the first sweep calls the model the same number of times as raw');
  assert.strictEqual(cachedCalls, 2, 'both distinct messages are modeled once on the cold sweep');
  // The warm sweep added NO further model calls (still 2 total) → the redundant re-model is eliminated.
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

// ── MERGE across messages (robust selection) ────────────────────────────────────────────────────

const { DEFAULT_MAX_REPLIES_PER_REQUEST } = require('../lib/infoReplyMatch');

// A fake model that echoes a grounded value only when the message text actually carries it, so
// extractInfoAnswers' per-message grounding still gates every field (no cross-message concatenation).
const addressLikeModel = async (text) => {
  const out = {};
  if (/\b\d{1,6}[A-Za-z]?\s+\w+\s+st\b/i.test(text)) out.mailing_address = text.replace(/^.*?(?=\d)/, '').trim();
  if (/\bmarch\s+3\b/i.test(text)) out.birthday = { month: 3, day: 3 };
  return Object.keys(out).length ? out : null;
};

test('buildInfoAnswerProposals: a benign message BEFORE the address still yields the address (merge)', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['mailing_address'], handles: ['4155550100'] },
  ];
  const replies = [
    { handle: '4155550100', text: 'champagne 🍾🥂', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
    { handle: '4155550100', text: '123 Main St, Austin TX 78701', timestampMs: 1_000_000 + 2 * DAY, isFromMe: 0 },
  ];
  const calls = [];
  const fakeModel = async (text) => {
    calls.push(text);
    return addressLikeModel(text);
  };

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel });

  assert.strictEqual(calls.length, 2, 'both in-window messages are extracted independently');
  assert.strictEqual(proposals.length, 1);
  assert.match(proposals[0].answers.mailing_address, /123 Main St/); // the earlier benign msg did not block it
});

test('buildInfoAnswerProposals: a split answer across two messages recovers BOTH fields', async () => {
  const requests = [
    {
      token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending',
      fields: ['mailing_address', 'birthday'], handles: ['4155550100'],
    },
  ];
  const replies = [
    { handle: '4155550100', text: 'my address is 123 Main St, Austin TX 78701', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
    { handle: '4155550100', text: 'oh and my birthday is March 3', timestampMs: 1_000_000 + 2 * DAY, isFromMe: 0 },
  ];

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: addressLikeModel });

  assert.strictEqual(proposals.length, 1);
  assert.match(proposals[0].answers.mailing_address, /123 Main St/); // from message 1
  assert.deepStrictEqual(proposals[0].answers.birthday, { month: 3, day: 3 }); // from message 2
  assert.deepStrictEqual(proposals[0].fields.sort(), ['birthday', 'mailing_address']);
});

test('buildInfoAnswerProposals: the SAME field in two messages → the LATEST message wins (correction)', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['mailing_address'], handles: ['4155550100'] },
  ];
  const replies = [
    { handle: '4155550100', text: '123 Main St', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
    { handle: '4155550100', text: 'sorry, 125 Main St', timestampMs: 1_000_000 + 2 * DAY, isFromMe: 0 },
  ];

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: addressLikeModel });

  assert.strictEqual(proposals.length, 1);
  assert.match(proposals[0].answers.mailing_address, /125 Main St/); // the correction, not the first value
  assert.match(proposals[0].reply.text, /125 Main St/); // excerpt tracks the latest contributing message
});

test('buildInfoAnswerProposals: a duplicate identical address is a SINGLE extraction and one proposal', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['mailing_address'], handles: ['4155550100'] },
  ];
  // Same address sent twice (once with trailing punctuation/case noise → still "the same" after normalization).
  const replies = [
    { handle: '4155550100', text: '123 Main St, Austin TX', timestampMs: 1_000_000 + DAY, isFromMe: 0 },
    { handle: '4155550100', text: '123 main st, austin tx.', timestampMs: 1_000_000 + 2 * DAY, isFromMe: 0 },
  ];
  const calls = [];
  const fakeModel = async (text) => {
    calls.push(text);
    return addressLikeModel(text);
  };

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel });

  assert.strictEqual(calls.length, 1, 'near-duplicate texts collapse to one extraction before the LLM');
  assert.strictEqual(proposals.length, 1);
  assert.match(proposals[0].answers.mailing_address, /123 main st/i);
});

test('buildInfoAnswerProposals: reactions and tapbacks are still excluded (never extracted)', async () => {
  const requests = [
    { token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending', fields: ['mailing_address'], handles: ['4155550100'] },
  ];
  // A reaction (by type) and a tapback (by text shape) — both carry addressy text but must be dropped
  // before extraction so a reaction to our ask is never parsed back in as the friend's answer.
  const replies = [
    { handle: '4155550100', text: '123 Main St', timestampMs: 1_000_000 + DAY, isFromMe: 0, associatedMessageType: 2000 },
    { handle: '4155550100', text: 'Loved “123 Main St”', timestampMs: 1_000_000 + 2 * DAY, isFromMe: 0 },
  ];
  const calls = [];
  const fakeModel = async (text) => {
    calls.push(text);
    return addressLikeModel(text);
  };

  const proposals = await buildInfoAnswerProposals({ replies, requests, extractModel: fakeModel });

  assert.strictEqual(calls.length, 0, 'ineligible rows never reach the extractor');
  assert.deepStrictEqual(proposals, []);
});

test('buildInfoAnswerProposals: extractions per request are bounded by K (LLM-call cap)', async () => {
  const K = DEFAULT_MAX_REPLIES_PER_REQUEST;
  const requests = [
    {
      token: 'tok1', personId: 'p1', sentAt: 1_000_000, status: 'pending',
      fields: ['mailing_address'], handles: ['4155550100'], expiresAt: 1_000_000 + 90 * DAY,
    },
  ];
  // K + 4 DISTINCT benign messages (no dedupe collapsing), all in a wide window.
  const replies = [];
  for (let i = 0; i < K + 4; i += 1) {
    replies.push({ handle: '4155550100', text: `benign note number ${i}`, timestampMs: 1_000_000 + (i + 1) * DAY, isFromMe: 0 });
  }
  const calls = [];
  const fakeModel = async (text) => {
    calls.push(text);
    return null; // nothing extractable
  };

  const proposals = await buildInfoAnswerProposals({
    replies, requests, windowMs: 90 * DAY, extractModel: fakeModel,
  });

  assert.strictEqual(calls.length, K, 'at most K extractions per pending request');
  assert.deepStrictEqual(proposals, []); // nothing extractable → no proposal
});

// ── dedupeRepliesByText (pure) ────────────────────────────────────────────────────────────────────

test('dedupeRepliesByText: collapses normalized-equal texts (latest kept), preserves distinct, ascending', () => {
  const replies = [
    { text: '123 Main St.', timestampMs: 10 },
    { text: '123 main st', timestampMs: 30 }, // normalized-equal to the first → collapse, keep the later
    { text: '125 Main St', timestampMs: 20 }, // a genuine correction → preserved
  ];

  const out = dedupeRepliesByText(replies);

  assert.strictEqual(out.length, 2, 'the two identical-after-normalization texts collapse to one');
  assert.deepStrictEqual(out.map((r) => r.timestampMs), [20, 30], 'ascending by time; kept the later duplicate');
});

// ── buildReplyScanQuery (pure SQL shape: STRICT 1:1 scoping) ──────────────────────────────────────

test('buildReplyScanQuery: scopes to 1:1 chats, inbound, non-reaction, ordered — with a date cutoff', () => {
  const sql = buildReplyScanQuery(631_152_000);

  assert.match(sql, /WITH one_to_one AS/); // adopts the shared 1:1 CTE pattern
  assert.match(sql, /HAVING COUNT\(\*\) = 1/); // group chats (>1 handle) are excluded
  assert.match(sql, /JOIN chat_message_join cmj/); // messages reached via the chat join, not handle_id alone
  assert.match(sql, /m\.is_from_me = 0/); // inbound only
  assert.match(sql, /COALESCE\(m\.associated_message_type, 0\) = 0/); // no tapbacks/reactions
  assert.match(sql, />= 631152000/); // the date cutoff is applied
  assert.match(sql, /ORDER BY m\.date DESC/);
  assert.match(sql, /h\.id\s+AS handle/); // returned row shape preserved (handle column)
});

test('buildReplyScanQuery: omits the date filter when no cutoff is given', () => {
  const sql = buildReplyScanQuery(null);

  assert.match(sql, /WITH one_to_one AS/);
  assert.doesNotMatch(sql, />=\s*\d/); // no date-cutoff comparison
});

// ── scanInfoReplies end-to-end over a synthetic chat.db (skips if better-sqlite3 can't load) ──────

function isNativeAbiError(err) {
  const msg = err && err.message ? err.message : String(err || '');
  const code = err && err.code ? String(err.code) : '';
  return code === 'ERR_DLOPEN_FAILED' || /NODE_MODULE_VERSION/i.test(msg) || /dlopen/i.test(msg);
}

test('scanInfoReplies: reads a 1:1 inbound reply but NOT a group-thread message from the same handle', (t) => {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-inforeply-')), 'chat.db');
  try {
    // eslint-disable-next-line global-require
    const Database = require('better-sqlite3');
    const db = new Database(dbPath); // native dlopen happens here, not at require()
    db.exec(`
      CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
      CREATE TABLE message (
        ROWID INTEGER PRIMARY KEY, text TEXT, attributedBody BLOB, handle_id INTEGER, date INTEGER,
        is_from_me INTEGER, associated_message_type INTEGER
      );
      INSERT INTO handle (ROWID, id) VALUES (1, '+15551234567'), (2, '+15559998888');
      -- chat 100 is 1:1 with the friend; chat 200 is a GROUP (friend + one other handle).
      INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (100, 1), (200, 1), (200, 2);
      INSERT INTO message (ROWID, text, handle_id, date, is_from_me, associated_message_type) VALUES
        (10, '123 Main St, Austin TX 78701', 1, 700000000, 0, 0),   -- 1:1 inbound  → SCANNED
        (11, 'surprise party at 500 Oak Ave', 1, 700000001, 0, 0),  -- GROUP inbound → NOT scanned
        (12, 'ok sounds good', 1, 700000002, 1, 0),                 -- 1:1 OUTBOUND  → excluded
        (13, 'reaction body', 1, 700000003, 0, 2000);              -- 1:1 REACTION  → excluded
      INSERT INTO chat_message_join (chat_id, message_id) VALUES (100, 10), (200, 11), (100, 12), (100, 13);
    `);
    db.close();
  } catch (err) {
    if (isNativeAbiError(err)) {
      t.skip('better-sqlite3 not loadable under this ABI (same as the known helper.test.js failures)');
      return;
    }
    throw err;
  }

  const replies = scanInfoReplies({ chatDb: dbPath, sinceMs: null });

  assert.strictEqual(replies.length, 1, 'only the 1:1 inbound non-reaction message is returned');
  assert.strictEqual(replies[0].text, '123 Main St, Austin TX 78701');
  assert.strictEqual(replies[0].handle, '+15551234567');
  assert.strictEqual(replies[0].isFromMe, 0);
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
