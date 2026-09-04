'use strict';

// Unit tests for the text-back model-extractor seam (lib/infoAnswerModel.createInfoExtractor): it
// wraps the selected provider's `extractInfoAnswer` behind the async (text, fields) contract the
// sweep calls, and degrades to null when the provider can't do per-reply info extraction. The BYO
// provider's `extractInfoAnswer` is exercised end-to-end with an injected fetch.

const test = require('node:test');
const assert = require('node:assert');

const { createInfoExtractor, createInfoConfirmer } = require('../lib/infoAnswerModel');
const byo = require('../lib/modelProviders/byo');

test('createInfoExtractor: unknown provider → null (no extractor → no review)', () => {
  const extractor = createInfoExtractor({ providerId: 'bogus' });
  assert.strictEqual(extractor, null);
});

test('createInfoExtractor: a provider without extractInfoAnswer → null', () => {
  const getProvider = () => ({ id: 'x', isAvailable: async () => ({ available: true }), extract: async () => [] });
  const extractor = createInfoExtractor({ providerId: 'x', getProvider });
  assert.strictEqual(extractor, null);
});

test('createInfoExtractor: forwards (text, fields) to the provider and returns its guess', async () => {
  const calls = [];
  const getProvider = () => ({
    id: 'fake',
    extractInfoAnswer: async (text, fields) => {
      calls.push({ text, fields });
      return { email: 'a@b.co' };
    },
  });
  const extractor = createInfoExtractor({ providerId: 'fake', getProvider });
  const out = await extractor('my email is a@b.co', ['email']);

  assert.deepStrictEqual(out, { email: 'a@b.co' });
  assert.deepStrictEqual(calls, [{ text: 'my email is a@b.co', fields: ['email'] }]);
});

test('createInfoExtractor: a provider throw is swallowed → null for that reply', async () => {
  const getProvider = () => ({ id: 'fake', extractInfoAnswer: async () => { throw new Error('boom'); } });
  const extractor = createInfoExtractor({ providerId: 'fake', getProvider });
  const out = await extractor('anything', ['email']);
  assert.strictEqual(out, null);
});

// ---- BYO provider extractInfoAnswer (injected fetch) ------------------------------------------------
function jsonResponse(content) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
  };
}

test('byo.extractInfoAnswer: posts the info prompt and parses the JSON guess', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return jsonResponse('{"email":"sam@work.com","phone":null,"mailing_address":null,"birthday":null}');
  };
  const provider = byo.createProvider({ endpoint: 'http://127.0.0.1:11434/v1', model: 'llama', fetchImpl });

  const out = await provider.extractInfoAnswer('reach me at sam@work.com', ['email']);

  assert.deepStrictEqual(out, { email: 'sam@work.com' });
  assert.match(seen[0].url, /\/chat\/completions$/);
  // The dedicated info system prompt is used (not the Discover family prompt).
  assert.match(seen[0].body.messages[0].content, /extract only the specific contact details/);
  assert.match(seen[0].body.messages[1].content, /Requested fields: email/);
});

test('byo.extractInfoAnswer: refuses to send text to a non-loopback host', async () => {
  const provider = byo.createProvider({ endpoint: 'http://example.com/v1', model: 'x', fetchImpl: async () => jsonResponse('{}') });
  await assert.rejects(() => provider.extractInfoAnswer('hi', ['email']), /non-local host/);
});

test('byo.extractInfoAnswer: empty reply → null (no request made)', async () => {
  let called = false;
  const provider = byo.createProvider({
    endpoint: 'http://127.0.0.1:11434/v1',
    model: 'x',
    fetchImpl: async () => { called = true; return jsonResponse('{}'); },
  });
  const out = await provider.extractInfoAnswer('   ', ['email']);
  assert.strictEqual(out, null);
  assert.strictEqual(called, false);
});

// ---- final-confirmation seam (createInfoConfirmer) + byo.confirmInfoAnswer -------------------------

test('createInfoConfirmer: prefers a provider EXPLICIT confirmInfoAnswer (yes/no)', async () => {
  const seen = [];
  const getProvider = () => ({
    id: 'fake',
    confirmInfoAnswer: async (reply, field, value) => { seen.push({ reply, field, value }); return true; },
    extractInfoAnswer: async () => { throw new Error('should not be used when confirm exists'); },
  });
  const confirm = createInfoConfirmer({ providerId: 'fake', getProvider });
  assert.strictEqual(await confirm('mailing_address', '88 Oak Ave', 'my place is 88 Oak Ave'), true);
  assert.deepStrictEqual(seen[0], { reply: 'my place is 88 Oak Ave', field: 'mailing_address', value: '88 Oak Ave' });
});

test('createInfoConfirmer: a confirmInfoAnswer throw → false (fail safe, no thank-you)', async () => {
  const getProvider = () => ({ id: 'fake', confirmInfoAnswer: async () => { throw new Error('boom'); } });
  const confirm = createInfoConfirmer({ providerId: 'fake', getProvider });
  assert.strictEqual(await confirm('mailing_address', 'x', 'reply'), false);
});

test('createInfoConfirmer: FALLBACK re-extraction when no explicit confirm — confirmed only if the model produces the field', async () => {
  // A provider that only extracts (mirrors the native apple-fm/mlx runners). The model returns an
  // address for a real share, and nothing for chatter → the chatter is NOT confirmed.
  const getProvider = () => ({
    id: 'native',
    extractInfoAnswer: async (reply, fields) => {
      assert.deepStrictEqual(fields, ['mailing_address']); // re-extracts JUST the field being confirmed
      return /oak ave/i.test(reply) ? { mailing_address: '88 Oak Ave' } : {};
    },
  });
  const confirm = createInfoConfirmer({ providerId: 'native', getProvider });
  assert.strictEqual(await confirm('mailing_address', '88 Oak Ave', 'moved to 88 Oak Ave'), true);
  assert.strictEqual(await confirm('mailing_address', '22k usd in August', 'we jumped Claude usage to 22k usd in August'), false);
});

test('byo.confirmInfoAnswer: posts the confirm prompt and returns the model verdict', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return jsonResponse('{"confirmed": true, "reason": "a real street address"}');
  };
  const provider = byo.createProvider({ endpoint: 'http://127.0.0.1:11434/v1', model: 'llama', fetchImpl });
  const ok = await provider.confirmInfoAnswer('new place is 88 Oak Ave', 'mailing_address', '88 Oak Ave');
  assert.strictEqual(ok, true);
  assert.match(seen[0].body.messages[1].content, /Requested: mailing address/);
});

test('byo.confirmInfoAnswer: a false verdict → false (defers to manual review)', async () => {
  const provider = byo.createProvider({
    endpoint: 'http://127.0.0.1:11434/v1',
    model: 'llama',
    fetchImpl: async () => jsonResponse('{"confirmed": false, "reason": "software spend, not an address"}'),
  });
  const ok = await provider.confirmInfoAnswer(
    'we jumped Claude usage in August to 22k usd', 'mailing_address', '22k usd in August from 5k in July',
  );
  assert.strictEqual(ok, false);
});

test('byo.confirmInfoAnswer: refuses a non-loopback host → false (no egress, no thank-you)', async () => {
  let called = false;
  const provider = byo.createProvider({
    endpoint: 'http://example.com/v1', model: 'x',
    fetchImpl: async () => { called = true; return jsonResponse('{"confirmed":true}'); },
  });
  assert.strictEqual(await provider.confirmInfoAnswer('hi', 'mailing_address', 'x'), false);
  assert.strictEqual(called, false);
});

test('byo.confirmInfoAnswer: an HTTP error → false (fail safe)', async () => {
  const provider = byo.createProvider({
    endpoint: 'http://127.0.0.1:11434/v1', model: 'x',
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.strictEqual(await provider.confirmInfoAnswer('reply', 'mailing_address', 'x'), false);
});
