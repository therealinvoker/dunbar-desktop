'use strict';

// Unit tests for the ReAct loop (lib/agentChat/engine.js) with a scripted fake provider and a fake
// (empty) appdb. Covers: read-tool → final; write-tool pause → proposal; resume after confirm/reject;
// invalid-step recovery; max-step exhaustion; and the no-chat-provider guard.

const test = require('node:test');
const assert = require('node:assert');

const engine = require('../lib/agentChat/engine');

const emptyAppdb = { handle: () => ({ rows: [] }) };
const SYSTEM = 'system';

// A provider whose chat() returns queued script entries (strings) in order.
function scriptedProvider(script) {
  let i = 0;
  return {
    id: 'fake',
    async chat() {
      const text = i < script.length ? script[i] : '{"action":"final","message":"done"}';
      i += 1;
      return { text };
    },
  };
}

function collect() {
  const events = [];
  return { events, onEvent: (e) => events.push(e) };
}

test('runs a read tool then returns a final answer', async () => {
  const provider = scriptedProvider([
    '{"action":"tool","tool":"search_people","arguments":{"query":"sam"}}',
    '{"action":"final","message":"Found nobody named sam."}',
  ]);
  const { events, onEvent } = collect();
  const res = await engine.runLoop({ provider, appdb: emptyAppdb, system: SYSTEM, transcript: [{ role: 'user', content: 'find sam' }], onEvent });
  assert.equal(res.status, 'final');
  assert.match(res.message, /sam/);
  assert.ok(events.some((e) => e.type === 'tool' && e.tool === 'search_people'));
  assert.ok(events.some((e) => e.type === 'tool-result'));
  assert.ok(events.some((e) => e.type === 'final'));
});

test('pauses on a write tool and returns a proposal', async () => {
  const provider = scriptedProvider([
    '{"action":"tool","tool":"create_friend","arguments":{"name":"Ada","email":"ada@x.com"}}',
  ]);
  const { events, onEvent } = collect();
  const res = await engine.runLoop({ provider, appdb: emptyAppdb, system: SYSTEM, transcript: [{ role: 'user', content: 'add ada' }], onEvent });
  assert.equal(res.status, 'proposal');
  assert.equal(res.proposal.tool, 'create_friend');
  assert.equal(res.proposal.op, 'create');
  assert.match(res.proposal.summary, /Ada/);
  assert.equal(typeof res.nextStep, 'number');
  assert.ok(events.some((e) => e.type === 'proposal'));
});

test('resumes after a confirmed write and reaches a final', async () => {
  const provider = scriptedProvider([
    '{"action":"tool","tool":"create_friend","arguments":{"name":"Ada"}}',
    '{"action":"final","message":"Added Ada to your network."}',
  ]);
  const first = await engine.runLoop({ provider, appdb: emptyAppdb, system: SYSTEM, transcript: [{ role: 'user', content: 'add ada' }] });
  assert.equal(first.status, 'proposal');

  const res = await engine.resumeAfterWrite({
    provider,
    appdb: emptyAppdb,
    system: SYSTEM,
    transcript: first.transcript,
    decision: 'confirm',
    writeResult: { ok: true, id: 'p_new', name: 'Ada' },
    nextStep: first.nextStep,
  });
  assert.equal(res.status, 'final');
  assert.match(res.message, /Added Ada/);
  // The confirmed write result should have been fed back as an observation.
  assert.ok(res.transcript.some((m) => m.role === 'user' && /"applied":true/.test(m.content)));
});

test('resumes after a rejected write (declined observation, no retry)', async () => {
  const provider = scriptedProvider([
    '{"action":"tool","tool":"create_friend","arguments":{"name":"Ada"}}',
    '{"action":"final","message":"Okay, I won\'t add Ada."}',
  ]);
  const first = await engine.runLoop({ provider, appdb: emptyAppdb, system: SYSTEM, transcript: [{ role: 'user', content: 'add ada' }] });
  const res = await engine.resumeAfterWrite({
    provider,
    appdb: emptyAppdb,
    system: SYSTEM,
    transcript: first.transcript,
    decision: 'reject',
    nextStep: first.nextStep,
  });
  assert.equal(res.status, 'final');
  assert.ok(res.transcript.some((m) => m.role === 'user' && /"declined":true/.test(m.content)));
});

test('recovers from an invalid step by nudging and continuing', async () => {
  const provider = scriptedProvider([
    '{"foo":"not a valid step"}',
    '{"action":"final","message":"Recovered."}',
  ]);
  const res = await engine.runLoop({ provider, appdb: emptyAppdb, system: SYSTEM, transcript: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 'final');
  assert.equal(res.message, 'Recovered.');
});

test('stops after maxSteps with an exhausted final', async () => {
  // Always asks for a read tool → never finalizes on its own.
  const provider = scriptedProvider(['{"action":"tool","tool":"list_people","arguments":{}}']);
  // Re-arm: scriptedProvider falls back to a final after the script; force endless tool calls instead.
  const endless = {
    async chat() {
      return { text: '{"action":"tool","tool":"list_people","arguments":{}}' };
    },
  };
  const res = await engine.runLoop({ provider: endless, appdb: emptyAppdb, system: SYSTEM, transcript: [{ role: 'user', content: 'go' }], maxSteps: 3 });
  assert.equal(res.status, 'final');
  assert.equal(res.exhausted, true);
  void provider;
});

test('errors when the provider cannot chat', async () => {
  const res = await engine.runLoop({ provider: { id: 'apple-fm' }, appdb: emptyAppdb, system: SYSTEM, transcript: [] });
  assert.equal(res.status, 'error');
  assert.match(res.error, /can't chat/);
});

test('surfaces a provider chat error', async () => {
  const provider = { async chat() { throw new Error('network down'); } };
  const res = await engine.runLoop({ provider, appdb: emptyAppdb, system: SYSTEM, transcript: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.status, 'error');
  assert.match(res.error, /network down/);
});
