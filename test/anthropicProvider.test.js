'use strict';

// Unit tests for the Anthropic (Claude) cloud provider. Anthropic's Messages API differs from the
// OpenAI-compatible shape (x-api-key auth, anthropic-version header, `system` param, content-block
// response), so these assert the request shape + the content-block → guard-shaped extraction, plus
// the no-key guard. The fetch client is injected; no real Anthropic endpoint is contacted.

const test = require('node:test');
const assert = require('node:assert');

const providers = require('../lib/modelProviders');
const anthropic = require('../lib/modelProviders/anthropic');

const KEY = 'sk-ant-api03-TESTKEY0123456789';

// ------------------------------------------------------------------ content-block flattening
test('textFromContent concatenates only text blocks', () => {
  const json = { content: [{ type: 'text', text: '{"family":[' }, { type: 'tool_use', name: 'x' }, { type: 'text', text: '],"birthdays":[]}' }] };
  assert.strictEqual(anthropic.textFromContent(json), '{"family":[],"birthdays":[]}');
  assert.strictEqual(anthropic.textFromContent({}), '');
});

// ------------------------------------------------------------------ no-key guard
test('isAvailable reports no-key without any network call', async () => {
  let fetched = false;
  const p = providers.getProvider('anthropic', { fetchImpl: async () => { fetched = true; return { ok: true }; } });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, false);
  assert.strictEqual(avail.reason, 'no-key');
  assert.strictEqual(avail.cloud, true);
  assert.strictEqual(fetched, false);
});

test('extract throws without a key (never sends message text)', async () => {
  let fetched = false;
  const p = providers.getProvider('anthropic', { fetchImpl: async () => { fetched = true; return { ok: true }; } });

  await assert.rejects(() => p.extract([{ id: '1', text: 'my wife Sarah' }]), /No Anthropic API key/);
  assert.strictEqual(fetched, false);
});

// ------------------------------------------------------------------ isAvailable probe
test('isAvailable GETs /models with x-api-key + anthropic-version and reports reachable', async () => {
  let seen = null;
  const p = providers.getProvider('anthropic', {
    apiKey: KEY,
    fetchImpl: async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200 }; },
  });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, true);
  assert.strictEqual(seen.url, 'https://api.anthropic.com/v1/models');
  assert.strictEqual(seen.opts.method, 'GET');
  assert.strictEqual(seen.opts.headers['x-api-key'], KEY);
  assert.strictEqual(seen.opts.headers['anthropic-version'], anthropic.ANTHROPIC_VERSION);
});

test('isAvailable maps 401 to bad-key', async () => {
  const p = providers.getProvider('anthropic', { apiKey: KEY, fetchImpl: async () => ({ ok: false, status: 401 }) });
  const avail = await p.isAvailable();
  assert.strictEqual(avail.available, false);
  assert.strictEqual(avail.reason, 'bad-key');
});

// ------------------------------------------------------------------ extract
test('extract posts a Messages request and parses the content blocks into the guard shape', async () => {
  const content = '{"family":[{"name":"Sarah","relationship":"wife","birthday":"March 3"}],"birthdays":[{"person":"Sarah","date":"March 3"}]}';
  let body = null;
  let headers = null;
  const p = providers.getProvider('anthropic', {
    apiKey: KEY,
    model: 'claude-3-5-haiku-latest',
    fetchImpl: async (url, opts) => {
      assert.strictEqual(url, 'https://api.anthropic.com/v1/messages');
      body = JSON.parse(opts.body);
      headers = opts.headers;
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: content }] }) };
    },
  });
  const progress = [];

  const results = await p.extract([{ id: '9', text: "my wife Sarah's birthday is March 3" }], { onProgress: (x) => progress.push(x) });

  assert.strictEqual(results[0].id, '9');
  assert.strictEqual(results[0].ok, true);
  assert.deepStrictEqual(results[0].extraction.family[0], { name: 'Sarah', relationship: 'wife', birthday: 'March 3' });
  assert.strictEqual(headers['x-api-key'], KEY);
  assert.strictEqual(body.model, 'claude-3-5-haiku-latest');
  assert.ok(typeof body.system === 'string' && body.system.length > 0, 'instruction rides in the system param');
  assert.strictEqual(body.messages.length, 1);
  assert.strictEqual(body.messages[0].role, 'user');
  assert.strictEqual(progress.length, 1);
});

test('extract folds the owner preamble into the system param', async () => {
  let body = null;
  const p = providers.getProvider('anthropic', {
    apiKey: KEY,
    fetchImpl: async (_url, opts) => {
      body = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: '{"family":[],"birthdays":[]}' }] }) };
    },
  });

  await p.extract([{ id: '1', text: 'hi' }], { identity: { displayName: 'Ryan Holmes', handles: [] } });

  assert.match(body.system, /account owner \(the user\) is "Ryan Holmes"/);
});

test('extract marks an unparseable response ok:false', async () => {
  const p = providers.getProvider('anthropic', {
    apiKey: KEY,
    fetchImpl: async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: 'sorry, no json' }] }) }),
  });

  const results = await p.extract([{ id: '1', text: 'x' }]);

  assert.strictEqual(results[0].ok, false);
  assert.strictEqual(results[0].error, 'unparseable');
});

test('extract returns [] for no candidates without a network call', async () => {
  let fetched = false;
  const p = providers.getProvider('anthropic', { apiKey: KEY, fetchImpl: async () => { fetched = true; return { ok: true }; } });

  const results = await p.extract([]);

  assert.deepStrictEqual(results, []);
  assert.strictEqual(fetched, false);
});
