'use strict';

// Unit tests for lib/circleBroadcast.js — the pure core behind the agent-chat `message_circle` tool.
// A fake `send` records calls and returns scripted outcomes, so personalization, phone-skipping,
// failure tallying, and the permission-denied early stop are all exercised without macOS Messages.

const test = require('node:test');
const assert = require('node:assert');

const { firstNameOf, personalize, runCircleBroadcast } = require('../lib/circleBroadcast');

test('firstNameOf cleans Dunbar name noise and never returns empty', () => {
  assert.equal(firstNameOf('Ada Lovelace'), 'Ada');
  assert.equal(firstNameOf('Tara @ Vancouver'), 'Tara');
  assert.equal(firstNameOf('Finnegan, Tara'), 'Tara'); // Last, First
  assert.equal(firstNameOf('  Grace   Hopper '), 'Grace');
  assert.equal(firstNameOf(''), 'there');
  assert.equal(firstNameOf('   '), 'there');
});

test('personalize swaps every {firstname} token (case-insensitive)', () => {
  assert.equal(personalize('Hi {firstname}!', 'Ada Lovelace'), 'Hi Ada!');
  assert.equal(personalize('{FirstName} + {firstname}', 'Grace Hopper'), 'Grace + Grace');
  assert.equal(personalize('No token here', 'Ada'), 'No token here');
});

test('runCircleBroadcast personalizes, texts everyone with a phone, and skips those without', async () => {
  const calls = [];
  const send = async ({ handle, body }) => {
    calls.push({ handle, body });
    return { ok: true, via: 'imessage' };
  };
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada Lovelace', phone: '+15550001' },
      { id: 'p2', name: 'Alan Turing', phone: '' }, // no phone → skipped
      { id: 'p3', name: 'Grace Hopper', phone: '+15550003' },
    ],
    body: 'Hey {firstname}, coffee?',
    send,
  });

  assert.deepEqual(calls.map((c) => c.body), ['Hey Ada, coffee?', 'Hey Grace, coffee?']);
  assert.deepEqual(out.sentIds, ['p1', 'p3']);
  assert.equal(out.sent.length, 2);
  assert.deepEqual(out.skippedNoPhone.map((s) => s.name), ['Alan Turing']);
  assert.equal(out.failed.length, 0);
  assert.equal(out.needsAutomationPermission, false);
  assert.equal(out.total, 3);
});

test('runCircleBroadcast records a per-person failure but keeps going', async () => {
  const send = async ({ handle }) =>
    handle === '+bad' ? { ok: false, error: 'Not delivered' } : { ok: true, via: 'sms' };
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada', phone: '+bad' },
      { id: 'p2', name: 'Grace', phone: '+15550003' },
    ],
    body: 'hi',
    send,
  });
  assert.deepEqual(out.sentIds, ['p2']);
  assert.equal(out.failed.length, 1);
  assert.match(out.failed[0].error, /Not delivered/);
  assert.equal(out.needsAutomationPermission, false);
});

test('runCircleBroadcast STOPS on a permission denial (no prompt storm)', async () => {
  let callCount = 0;
  const send = async () => {
    callCount += 1;
    return { ok: false, code: 'denied', needsAutomationPermission: true, error: 'not permitted' };
  };
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada', phone: '+15550001' },
      { id: 'p2', name: 'Grace', phone: '+15550003' },
    ],
    body: 'hi',
    send,
  });
  assert.equal(callCount, 1, 'stops after the first denial rather than trying everyone');
  assert.equal(out.needsAutomationPermission, true);
  assert.equal(out.sentIds.length, 0);
});

test('runCircleBroadcast is defensive: empty body / missing send sends nothing', async () => {
  const empty = await runCircleBroadcast({ recipients: [{ id: 'p1', name: 'Ada', phone: '+1' }], body: '  ', send: async () => ({ ok: true }) });
  assert.equal(empty.sentIds.length, 0);
  assert.equal(empty.failed.length, 1); // had a phone but nothing could be sent

  const noSend = await runCircleBroadcast({ recipients: [{ id: 'p2', name: 'B', phone: '' }], body: 'hi' });
  assert.equal(noSend.skippedNoPhone.length, 1);
});
