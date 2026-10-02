'use strict';

// Unit tests for lib/circleBroadcast.js — the pure core behind the agent-chat `message_circle` tool.
// A fake `send` records calls and returns scripted outcomes, so personalization, phone-skipping,
// failure tallying, and the permission-denied early stop are all exercised without macOS Messages.

const test = require('node:test');
const assert = require('node:assert');

const {
  firstNameOf,
  personalize,
  normalizeChannel,
  routeRecipient,
  runCircleBroadcast,
  DEFAULT_EMAIL_SUBJECT,
} = require('../lib/circleBroadcast');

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

test('normalizeChannel defaults unknown/empty to auto and lowercases', () => {
  assert.equal(normalizeChannel(undefined), 'auto');
  assert.equal(normalizeChannel('TEXT'), 'text');
  assert.equal(normalizeChannel('Email'), 'email');
  assert.equal(normalizeChannel('carrier-pigeon'), 'auto');
});

test('routeRecipient picks text/email/skip per channel', () => {
  // auto: phone wins; else email; else skip no-contact
  assert.deepEqual(routeRecipient('auto', { phone: '+1', email: 'a@b.com' }), { channel: 'text' });
  assert.deepEqual(routeRecipient('auto', { phone: '', email: 'a@b.com' }), { channel: 'email' });
  assert.deepEqual(routeRecipient('auto', { phone: '', email: '' }), { channel: null, reason: 'no-contact' });
  // text-only / email-only skip when the required handle is missing
  assert.deepEqual(routeRecipient('text', { phone: '', email: 'a@b.com' }), { channel: null, reason: 'no-phone' });
  assert.deepEqual(routeRecipient('email', { phone: '+1', email: '' }), { channel: null, reason: 'no-email' });
});

test('runCircleBroadcast (auto): texts those with a phone, emails the rest, skips those with neither', async () => {
  const texts = [];
  const emails = [];
  const sendText = async ({ handle, body }) => { texts.push({ handle, body }); return { ok: true, via: 'imessage' }; };
  const sendEmail = async ({ to, subject, body }) => { emails.push({ to, subject, body }); return { ok: true, via: 'email' }; };
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada Lovelace', phone: '+15550001', email: 'ada@x.com' },
      { id: 'p2', name: 'Alan Turing', phone: '', email: 'alan@x.com' }, // no phone → email
      { id: 'p3', name: 'Grace Hopper', phone: '', email: '' }, // neither → skipped
    ],
    body: 'Hey {firstname}, coffee?',
    subject: 'Hi {firstname}',
    channel: 'auto',
    sendText,
    sendEmail,
  });

  assert.deepEqual(texts, [{ handle: '+15550001', body: 'Hey Ada, coffee?' }]);
  assert.deepEqual(emails, [{ to: 'alan@x.com', subject: 'Hi Alan', body: 'Hey Alan, coffee?' }]);
  assert.deepEqual(out.sentIds, ['p1', 'p2']);
  assert.deepEqual(out.sent.map((s) => s.channel), ['text', 'email']);
  assert.deepEqual(out.skipped.map((s) => [s.name, s.reason]), [['Grace Hopper', 'no-contact']]);
  assert.equal(out.total, 3);
});

test('runCircleBroadcast (email): emails everyone with an address; a missing subject uses the default', async () => {
  const emails = [];
  const sendEmail = async (p) => { emails.push(p); return { ok: true, via: 'email' }; };
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada', phone: '+15550001', email: 'ada@x.com' },
      { id: 'p2', name: 'Bo', phone: '+15550002', email: '' }, // email channel but no email → skipped
    ],
    body: 'Hello {firstname}',
    channel: 'email',
    sendText: async () => ({ ok: true }),
    sendEmail,
  });
  assert.deepEqual(emails, [{ to: 'ada@x.com', subject: DEFAULT_EMAIL_SUBJECT, body: 'Hello Ada' }]);
  assert.deepEqual(out.skipped.map((s) => s.reason), ['no-email']);
  assert.deepEqual(out.sentIds, ['p1']);
});

test('runCircleBroadcast (text): texts everyone with a phone and skips those without (reason no-phone)', async () => {
  const sendText = async () => ({ ok: true, via: 'imessage' });
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada', phone: '+15550001', email: 'ada@x.com' },
      { id: 'p2', name: 'Bo', phone: '', email: 'bo@x.com' }, // text channel ignores the email
    ],
    body: 'hi',
    channel: 'text',
    sendText,
    sendEmail: async () => { throw new Error('email must not be used in text channel'); },
  });
  assert.deepEqual(out.sentIds, ['p1']);
  assert.deepEqual(out.skipped.map((s) => s.reason), ['no-phone']);
});

test('runCircleBroadcast records a per-person failure but keeps going', async () => {
  const sendText = async ({ handle }) =>
    handle === '+bad' ? { ok: false, error: 'Not delivered' } : { ok: true, via: 'sms' };
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada', phone: '+bad' },
      { id: 'p2', name: 'Grace', phone: '+15550003' },
    ],
    body: 'hi',
    channel: 'text',
    sendText,
  });
  assert.deepEqual(out.sentIds, ['p2']);
  assert.equal(out.failed.length, 1);
  assert.equal(out.failed[0].channel, 'text');
  assert.match(out.failed[0].error, /Not delivered/);
  assert.equal(out.needsAutomationPermission, false);
});

test('runCircleBroadcast STOPS on a Messages permission denial (no prompt storm)', async () => {
  let callCount = 0;
  const sendText = async () => {
    callCount += 1;
    return { ok: false, code: 'denied', needsAutomationPermission: true, error: 'not permitted' };
  };
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada', phone: '+15550001' },
      { id: 'p2', name: 'Grace', phone: '+15550003' },
    ],
    body: 'hi',
    channel: 'text',
    sendText,
  });
  assert.equal(callCount, 1, 'stops after the first denial rather than trying everyone');
  assert.equal(out.needsAutomationPermission, true);
  assert.equal(out.needsMailAutomationPermission, false);
  assert.equal(out.sentIds.length, 0);
});

test('runCircleBroadcast STOPS on a Mail permission denial and sets the mail flag', async () => {
  const sendEmail = async () => ({ ok: false, needsMailAutomationPermission: true, error: 'not permitted' });
  const out = await runCircleBroadcast({
    recipients: [
      { id: 'p1', name: 'Ada', email: 'ada@x.com' },
      { id: 'p2', name: 'Grace', email: 'grace@x.com' },
    ],
    body: 'hi',
    channel: 'email',
    sendEmail,
  });
  assert.equal(out.needsMailAutomationPermission, true);
  assert.equal(out.needsAutomationPermission, false);
  assert.equal(out.sentIds.length, 0);
});

test('runCircleBroadcast is defensive: empty body / missing sender sends nothing', async () => {
  const empty = await runCircleBroadcast({ recipients: [{ id: 'p1', name: 'Ada', phone: '+1' }], body: '  ', channel: 'text', sendText: async () => ({ ok: true }) });
  assert.equal(empty.sentIds.length, 0);
  assert.equal(empty.failed.length, 1); // had a phone but nothing could be sent

  const noSender = await runCircleBroadcast({ recipients: [{ id: 'p2', name: 'B', phone: '' }], body: 'hi', channel: 'text' });
  assert.equal(noSender.skipped.length, 1);
  assert.equal(noSender.skipped[0].reason, 'no-phone');
});
