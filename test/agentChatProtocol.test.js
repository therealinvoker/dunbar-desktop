'use strict';

// Unit tests for the JSON tool-protocol (lib/agentChat/protocol.js): system-prompt content and the
// tolerant step parser (fenced JSON, tool calls, final answers, plain-text fallbacks, invalid shapes).

const test = require('node:test');
const assert = require('node:assert');

const { buildSystemPrompt, parseStep, describeWrite, observationTurn } = require('../lib/agentChat/protocol');

test('system prompt carries persona, owner, tools, and the protocol contract', () => {
  const p = buildSystemPrompt({ ownerName: 'Ada Lovelace', today: new Date('2026-01-02T00:00:00Z') });
  assert.match(p, /Ada Lovelace/);
  assert.match(p, /search_people/);
  assert.match(p, /create_friend/);
  assert.match(p, /"action":"final"/);
  assert.match(p, /2026/);
});

test('parses a clean tool call', () => {
  const step = parseStep('{"action":"tool","tool":"search_people","arguments":{"query":"sam"}}');
  assert.equal(step.kind, 'tool');
  assert.equal(step.tool, 'search_people');
  assert.deepEqual(step.arguments, { query: 'sam' });
});

test('parses a tool call wrapped in prose / code fences', () => {
  const step = parseStep('Sure!\n```json\n{"action":"tool","tool":"get_insights","arguments":{}}\n```');
  assert.equal(step.kind, 'tool');
  assert.equal(step.tool, 'get_insights');
});

test('parses a final answer', () => {
  const step = parseStep('{"action":"final","message":"You have 12 people."}');
  assert.equal(step.kind, 'final');
  assert.equal(step.message, 'You have 12 people.');
});

test('accepts a bare {tool} object without an explicit action', () => {
  const step = parseStep('{"tool":"list_circles","arguments":{}}');
  assert.equal(step.kind, 'tool');
  assert.equal(step.tool, 'list_circles');
});

test('treats a non-JSON reply as a final message (graceful degrade)', () => {
  const step = parseStep('You currently have three people who are overdue.');
  assert.equal(step.kind, 'final');
  assert.match(step.message, /overdue/);
});

test('flags an object with an unrecognized action as invalid', () => {
  const step = parseStep('{"foo":1,"bar":2}');
  assert.equal(step.kind, 'invalid');
});

test('flags an empty response as invalid', () => {
  assert.equal(parseStep('').kind, 'invalid');
  assert.equal(parseStep('   ').kind, 'invalid');
});

test('flags a final with an empty message as invalid', () => {
  assert.equal(parseStep('{"action":"final","message":""}').kind, 'invalid');
});

test('describeWrite summarizes a create and an update', () => {
  const create = describeWrite('create_friend', { name: 'Sam', email: 'sam@x.com', circle: 'network' });
  assert.match(create, /Add a new friend "Sam"/);
  assert.match(create, /email sam@x.com/);
  assert.match(create, /circle "network"/);

  const update = describeWrite('update_friend', { id: 'p1', phone: '+15551234567', overwrite: true });
  assert.match(update, /Update person p1/);
  assert.match(update, /overwriting existing values/);

  const fillOnly = describeWrite('update_friend', { id: 'p2', note: 'hi' });
  assert.match(fillOnly, /filling only empty fields/);
});

test('describeWrite summarizes create_circle and message_circle', () => {
  const circle = describeWrite('create_circle', { name: 'Vancouver', personIds: ['a', 'b', 'c'] });
  assert.match(circle, /Create the circle "Vancouver"/);
  assert.match(circle, /add 3 people/);

  const msg = describeWrite('message_circle', { personIds: ['a', 'b'], body: 'Hi {firstname}, coffee soon?' });
  assert.match(msg, /Send a text to 2 people/);
  assert.match(msg, /coffee soon\?/);
});

test('system prompt mentions the circle + message tools and the send caveat', () => {
  const p = buildSystemPrompt({});
  assert.match(p, /create_circle/);
  assert.match(p, /message_circle/);
  assert.match(p, /\{firstname\}/);
  assert.match(p, /no phone/i);
});

test('observationTurn encodes a user turn with the JSON payload', () => {
  const turn = observationTurn({ ok: true, data: { total: 3 } });
  assert.equal(turn.role, 'user');
  assert.match(turn.content, /^OBSERVATION: /);
  assert.match(turn.content, /"total":3/);
});
