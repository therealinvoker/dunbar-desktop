'use strict';

// Unit tests for the general chat() completion added to the model providers (used by the in-app agent
// chat). Uses an injected fetchImpl so no network is hit: covers BYO's request shape + loopback egress
// guard, and the Anthropic Messages-API mapping (system param + user/assistant turns).

const test = require('node:test');
const assert = require('node:assert');

const byo = require('../lib/modelProviders/byo');
const anthropic = require('../lib/modelProviders/anthropic');

function okJson(payload) {
  return { ok: true, status: 200, json: async () => payload };
}

test('byo.chat sends system + messages and returns the assistant text', async () => {
  let captured = null;
  const fetchImpl = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return okJson({ choices: [{ message: { content: '{"action":"final","message":"hi"}' } }] });
  };
  const provider = byo.createProvider({ endpoint: 'http://127.0.0.1:11434/v1', model: 'llama3', fetchImpl });
  const res = await provider.chat({ system: 'SYS', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(res.text, '{"action":"final","message":"hi"}');
  assert.match(captured.url, /\/chat\/completions$/);
  assert.equal(captured.body.messages[0].role, 'system');
  assert.equal(captured.body.messages[0].content, 'SYS');
  assert.equal(captured.body.messages[1].content, 'hello');
});

test('byo.chat refuses to send to a non-loopback host without confirmation', async () => {
  const provider = byo.createProvider({ endpoint: 'https://evil.example.com/v1', model: 'x', fetchImpl: async () => okJson({}) });
  await assert.rejects(
    () => provider.chat({ system: 'SYS', messages: [{ role: 'user', content: 'secret' }] }),
    /non-local host/,
  );
});

test('byo.chat allows a non-loopback host when explicitly confirmed', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return okJson({ choices: [{ message: { content: 'ok' } }] });
  };
  const provider = byo.createProvider({ endpoint: 'https://api.example.com/v1', model: 'x', allowNonLoopback: true, fetchImpl });
  const res = await provider.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(called, true);
  assert.equal(res.text, 'ok');
});

test('byo.chat surfaces the server error body on a non-OK response (actionable http-400)', async () => {
  // A local server (Ollama / LM Studio) returns a JSON error envelope on a bad request. The bare
  // `http-400` used to hide it; chat() now folds the reason into the thrown message.
  const fetchImpl = async () => ({
    ok: false,
    status: 400,
    text: async () => JSON.stringify({ error: { message: "model 'llama3.2' not found, try pulling it" } }),
  });
  const provider = byo.createProvider({ endpoint: 'http://127.0.0.1:11434/v1', model: 'llama3.2', fetchImpl });
  await assert.rejects(
    () => provider.chat({ messages: [{ role: 'user', content: 'who lives in vancouver?' }] }),
    /http-400: model 'llama3\.2' not found/,
  );
});

test('byo.chat fails clearly when no model name is configured (the usual first-turn http-400 cause)', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return okJson({ choices: [{ message: { content: 'x' } }] });
  };
  const provider = byo.createProvider({ endpoint: 'http://127.0.0.1:11434/v1', model: '', fetchImpl });
  await assert.rejects(
    () => provider.chat({ messages: [{ role: 'user', content: 'hi' }] }),
    /No model name is set/,
  );
  assert.equal(called, false, 'no request is sent when the model name is empty');
});

test('byo.readErrorDetail prefers the error envelope, falls back to raw text, and never throws', async () => {
  assert.equal(
    await byo.readErrorDetail({ text: async () => JSON.stringify({ error: { message: 'bad model' } }) }),
    'bad model',
  );
  assert.equal(
    await byo.readErrorDetail({ text: async () => 'plain error text' }),
    'plain error text',
  );
  assert.equal(
    await byo.readErrorDetail({ text: async () => { throw new Error('boom'); } }),
    '',
  );
});

test('anthropic.chat maps to the Messages API (system param + turns) and concatenates text blocks', async () => {
  let captured = null;
  const fetchImpl = async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) };
    return okJson({ content: [{ type: 'text', text: 'part1 ' }, { type: 'text', text: 'part2' }] });
  };
  const provider = anthropic.createProvider({ apiKey: 'sk-test', model: 'claude-x', fetchImpl });
  const res = await provider.chat({ system: 'SYS', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] });
  assert.equal(res.text, 'part1 part2');
  assert.match(captured.url, /\/messages$/);
  assert.equal(captured.body.system, 'SYS');
  assert.equal(captured.body.messages[0].role, 'user');
  assert.equal(captured.body.messages[1].role, 'assistant');
  assert.equal(captured.headers['x-api-key'], 'sk-test');
});

test('anthropic.chat throws without an api key', async () => {
  const provider = anthropic.createProvider({ apiKey: '', fetchImpl: async () => okJson({}) });
  await assert.rejects(() => provider.chat({ messages: [{ role: 'user', content: 'hi' }] }), /api key/i);
});

test('anthropic.chat retries without temperature when the model deprecates it (Claude Opus 4.8)', async () => {
  // Newer Claude models 400 with "temperature is deprecated for this model." — the provider should
  // strip `temperature` and retry once, so the turn succeeds instead of surfacing http-400.
  const bodies = [];
  let call = 0;
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    call += 1;
    if (call === 1) {
      return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: '`temperature` is deprecated for this model.' } }) };
    }
    return okJson({ content: [{ type: 'text', text: 'ok' }] });
  };
  const provider = anthropic.createProvider({ apiKey: 'sk-ant-test', model: 'claude-opus-4-8', fetchImpl });
  const res = await provider.chat({ system: 'SYS', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.text, 'ok');
  assert.equal(call, 2, 'retried exactly once');
  assert.ok('temperature' in bodies[0], 'first attempt included temperature');
  assert.ok(!('temperature' in bodies[1]), 'retry stripped temperature');
});

test('anthropic.chat surfaces the Anthropic error body on a non-OK response', async () => {
  // Anthropic 400s carry a { type:'error', error:{ type, message } } envelope; fold the message into
  // the thrown error so a bare http-400 becomes actionable (e.g. an invalid model id).
  const fetchImpl = async () => ({
    ok: false,
    status: 400,
    text: async () => JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'model: claude-bogus not found' } }),
  });
  const provider = anthropic.createProvider({ apiKey: 'sk-ant-test', model: 'claude-bogus', fetchImpl });
  await assert.rejects(
    () => provider.chat({ messages: [{ role: 'user', content: 'hi' }] }),
    /http-400: model: claude-bogus not found/,
  );
});
