'use strict';

// Unit tests for the BYO (bring-your-own-LLM) provider — with a focus on the DATA-EGRESS GUARD:
// message text must never leave the machine to a non-loopback/non-private host unless the user has
// explicitly confirmed it. The fetch client is injected; no real server is contacted.

const test = require('node:test');
const assert = require('node:assert');

const byo = require('../lib/modelProviders/byo');
const providers = require('../lib/modelProviders');

// ------------------------------------------------------------------ host classification
test('isLoopbackHost recognizes localhost / 127.x / ::1', () => {
  assert.strictEqual(byo.isLoopbackHost('localhost'), true);
  assert.strictEqual(byo.isLoopbackHost('127.0.0.1'), true);
  assert.strictEqual(byo.isLoopbackHost('127.1.2.3'), true);
  assert.strictEqual(byo.isLoopbackHost('::1'), true);
  assert.strictEqual(byo.isLoopbackHost('8.8.8.8'), false);
});

test('isPrivateHost recognizes RFC1918 / link-local ranges', () => {
  assert.strictEqual(byo.isPrivateHost('10.0.0.5'), true);
  assert.strictEqual(byo.isPrivateHost('192.168.1.10'), true);
  assert.strictEqual(byo.isPrivateHost('172.16.0.1'), true);
  assert.strictEqual(byo.isPrivateHost('172.32.0.1'), false); // just outside 172.16/12
  assert.strictEqual(byo.isPrivateHost('169.254.1.1'), true);
  assert.strictEqual(byo.isPrivateHost('8.8.8.8'), false);
});

test('hostPolicy blocks a public host by default and allows it only when confirmed', () => {
  const blocked = byo.hostPolicy('https://api.openai.com/v1/chat/completions');
  const confirmed = byo.hostPolicy('https://api.openai.com/v1/chat/completions', { allowNonLoopback: true });
  const loopback = byo.hostPolicy('http://127.0.0.1:11434/v1');

  assert.strictEqual(blocked.allowed, false);
  assert.strictEqual(blocked.reason, 'non-loopback-blocked');
  assert.strictEqual(confirmed.allowed, true);
  assert.strictEqual(loopback.allowed, true);
  assert.strictEqual(loopback.loopback, true);
});

test('hostPolicy flags an unparseable endpoint', () => {
  const res = byo.hostPolicy('not a url');

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, 'bad-endpoint');
});

// ------------------------------------------------------------------ URL helpers
test('completionsUrl / modelsUrl normalize a base endpoint', () => {
  assert.strictEqual(byo.completionsUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.strictEqual(byo.completionsUrl('http://127.0.0.1:11434/v1/chat/completions'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.strictEqual(byo.modelsUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/models');
});

// ------------------------------------------------------------------ tolerant JSON parsing
test('extractJson pulls a balanced object out of fenced / chatty text', () => {
  const fenced = byo.extractJson('```json\n{"family":[],"birthdays":[]}\n```');
  const chatty = byo.extractJson('Sure! Here you go: {"family":[{"name":"Sam","relationship":"son"}],"birthdays":[]} done');
  const trailingComma = byo.extractJson('{"family":[],"birthdays":[],}');

  assert.deepStrictEqual(fenced, { family: [], birthdays: [] });
  assert.strictEqual(chatty.family[0].name, 'Sam');
  assert.deepStrictEqual(trailingComma, { family: [], birthdays: [] });
  assert.strictEqual(byo.extractJson('no json here'), null);
});

// ------------------------------------------------------------------ isAvailable
test('isAvailable reports not-configured for an empty endpoint', async () => {
  const p = providers.getProvider('byo', { endpoint: '' });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, false);
  assert.strictEqual(avail.reason, 'not-configured');
});

test('isAvailable blocks a non-loopback host until confirmed (never probes it)', async () => {
  let fetched = false;
  const p = providers.getProvider('byo', {
    endpoint: 'https://api.openai.com/v1',
    fetchImpl: async () => { fetched = true; return { ok: true, status: 200 }; },
  });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, false);
  assert.strictEqual(avail.reason, 'non-loopback-blocked');
  assert.strictEqual(avail.requiresConfirm, true);
  assert.strictEqual(fetched, false, 'must not contact a blocked host, even for a reachability probe');
});

test('isAvailable probes /models on a loopback host and reports reachable', async () => {
  let probedUrl = null;
  const p = providers.getProvider('byo', {
    endpoint: 'http://127.0.0.1:11434/v1',
    fetchImpl: async (url) => { probedUrl = url; return { ok: true, status: 200 }; },
  });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, true);
  assert.strictEqual(probedUrl, 'http://127.0.0.1:11434/v1/models');
});

test('isAvailable maps a loopback connection failure to unreachable', async () => {
  const p = providers.getProvider('byo', {
    endpoint: 'http://127.0.0.1:11434/v1',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, false);
  assert.strictEqual(avail.reason, 'unreachable');
});

// ------------------------------------------------------------------ extract
test('extract REFUSES to send message text to a non-loopback host by default', async () => {
  let fetched = false;
  const p = providers.getProvider('byo', {
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt',
    fetchImpl: async () => { fetched = true; return { ok: true, json: async () => ({}) }; },
  });

  await assert.rejects(() => p.extract([{ id: '1', text: 'my wife Sarah' }]), /Refusing to send message text/);
  assert.strictEqual(fetched, false);
});

test('extract sends to a confirmed non-loopback host once allowNonLoopback is set', async () => {
  let sentBody = null;
  const p = providers.getProvider('byo', {
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt',
    allowNonLoopback: true,
    fetchImpl: async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"family":[],"birthdays":[]}' } }] }) };
    },
  });

  const results = await p.extract([{ id: '1', text: 'hi' }]);

  assert.strictEqual(results[0].ok, true);
  assert.strictEqual(sentBody.model, 'gpt');
  assert.strictEqual(sentBody.messages.length, 2);
});

test('extract parses a loopback completion into the guard-shaped extraction', async () => {
  const content = '{"family":[{"name":"Sarah","relationship":"wife","birthday":"March 3"}],"birthdays":[{"person":"Sarah","date":"March 3"}]}';
  const p = providers.getProvider('byo', {
    endpoint: 'http://127.0.0.1:11434/v1',
    model: 'llama3.2',
    fetchImpl: async (url) => {
      assert.strictEqual(url, 'http://127.0.0.1:11434/v1/chat/completions');
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    },
  });
  const progress = [];

  const results = await p.extract([{ id: '7', text: "my wife Sarah's birthday is March 3" }], { onProgress: (x) => progress.push(x) });

  assert.strictEqual(results[0].id, '7');
  assert.strictEqual(results[0].ok, true);
  assert.deepStrictEqual(results[0].extraction.family[0], { name: 'Sarah', relationship: 'wife', birthday: 'March 3' });
  assert.strictEqual(progress.length, 1);
});

test('apiKey adds a Bearer Authorization header to both the probe and extract (cloud path)', async () => {
  const seen = { get: null, post: null };
  const p = providers.getProvider('byo', {
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-123',
    allowNonLoopback: true,
    fetchImpl: async (url, opts = {}) => {
      const auth = opts.headers && opts.headers.Authorization;
      if ((opts.method || 'GET') === 'GET') {
        seen.get = auth;
        return { ok: true, status: 200 };
      }
      seen.post = auth;
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"family":[],"birthdays":[]}' } }] }) };
    },
  });

  const avail = await p.isAvailable();
  await p.extract([{ id: '1', text: 'hi' }]);

  assert.strictEqual(avail.available, true);
  assert.strictEqual(seen.get, 'Bearer sk-test-123', 'the /models probe carries the key');
  assert.strictEqual(seen.post, 'Bearer sk-test-123', 'the completion request carries the key');
});

test('no apiKey → no Authorization header (local runner path)', async () => {
  let sawAuth = 'unset';
  const p = providers.getProvider('byo', {
    endpoint: 'http://127.0.0.1:11434/v1',
    model: 'llama3.2',
    fetchImpl: async (_url, opts = {}) => {
      sawAuth = opts.headers && 'Authorization' in opts.headers ? opts.headers.Authorization : undefined;
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"family":[],"birthdays":[]}' } }] }) };
    },
  });

  await p.extract([{ id: '1', text: 'hi' }]);

  assert.strictEqual(sawAuth, undefined, 'local endpoints get no Authorization header');
});

test('extract marks an unparseable completion ok:false', async () => {
  const p = providers.getProvider('byo', {
    endpoint: 'http://127.0.0.1:11434/v1',
    fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'sorry, no json' } }] }) }),
  });

  const results = await p.extract([{ id: '1', text: 'x' }]);

  assert.strictEqual(results[0].ok, false);
  assert.strictEqual(results[0].error, 'unparseable');
});
