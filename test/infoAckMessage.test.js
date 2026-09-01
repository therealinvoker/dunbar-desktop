'use strict';

// Unit tests for lib/infoAckMessage.js — the closing acknowledgement sent after a friend's reply to an
// Assistant Request has actually been stored.
//
// Two properties matter more than the copy itself:
//   1. TRUTHFULNESS — no message at all unless a field was genuinely applied. A thank-you claiming an
//      update that didn't happen is a lie told to the user's friend on their behalf.
//   2. LOOP SAFETY — the acknowledgement is an OUTBOUND message that lands in the very thread the reply
//      sweep reads, so it must be recognised as Dunbar's own text and never matched as a friend's
//      reply. That is asserted here against the REAL matcher (lib/infoReplyMatch), not a copy of it,
//      so the two can't drift apart.

const test = require('node:test');
const assert = require('node:assert');

const { ACK_SIGNATURE, ACK_SIGN_OFF, firstNameForGreeting, buildInfoAckMessage } = require('../lib/infoAckMessage');
const { isDunbarOutreach } = require('../lib/dunbarOutreach');
const { isEligibleReply, matchReplyToRequest } = require('../lib/infoReplyMatch');

// ── Truthfulness: nothing applied → no message ────────────────────────────────────────────────────

test('NO acknowledgement when nothing was applied', () => {
  // The extraction failed, or the plausibility gate rejected everything (the real "reply of 2 nearly
  // grounded as an address" case). Silence is the correct outcome — never a softened thank-you.
  assert.strictEqual(buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: [] }), null);
  assert.strictEqual(buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan' }), null);
  assert.strictEqual(buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: null }), null);
});

test('NO acknowledgement when the applied-field list is only junk', () => {
  // Defence against a caller handing through a malformed list rather than a real applied set.
  assert.strictEqual(
    buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: ['', null, undefined] }),
    null,
  );
});

test('an acknowledgement IS produced once a field was applied', () => {
  const msg = buildInfoAckMessage({
    name: 'Brian Chen',
    ownerName: 'Ryan Holmes',
    appliedFields: ['mailing_address'],
  });
  assert.strictEqual(
    msg,
    "◎ Thank you Brian. I've updated your information with Ryan. Have a great day!\n\n— Dunbar · https://thedunbar.app",
  );
});

// ── The sign-off ───────────────────────────────────────────────────────────────────────────────────

test('signs off on its own line, after a blank line', () => {
  const msg = buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: ['birthday'] });
  const lines = msg.split('\n');

  assert.strictEqual(lines.length, 3, 'message, blank line, sign-off');
  assert.strictEqual(lines[1], '', 'the blank line separates the note from the signature');
  assert.strictEqual(lines[2], '— Dunbar · https://thedunbar.app');
  assert.strictEqual(lines[2], ACK_SIGN_OFF, 'and it is the exported constant, not a second copy');
});

test('the domain is a plain, unmarked url — this is plain text in Messages', () => {
  // Any markup would be shown literally to the friend, and the point of the line is that they can read
  // (and tap) where the message came from. The fully-qualified https:// URL is what Messages linkifies.
  const msg = buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: ['birthday'] });

  assert.ok(msg.includes('https://thedunbar.app'), 'the fully-qualified url is present and readable');
  assert.ok(!/<a\b|\[.*\]\(.*\)|href=/i.test(msg), 'and never wrapped in markup');
});

test('a message with NOTHING applied has no sign-off either — it does not exist at all', () => {
  // Guards the obvious way the signature could reintroduce the lie: an empty note that is now non-empty
  // because it carries a signature.
  assert.strictEqual(buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: [] }), null);
});

// ── Style: matches the existing outbound voice ─────────────────────────────────────────────────────

test('opens with the ◎ bullseye glyph, like the request template', () => {
  const msg = buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: ['birthday'] });
  assert.ok(msg.startsWith('◎ '), 'the assistant glyph leads the line');
});

test('the owner is referred to by first name only', () => {
  // Mirrors buildInfoRequestMessage, whose later mentions drop the surname.
  const msg = buildInfoAckMessage({
    name: 'Brian',
    ownerName: 'Ryan Holmes',
    appliedFields: ['birthday'],
  });
  assert.ok(msg.includes('with Ryan.'));
  assert.ok(!msg.includes('Holmes'));
});

test('PARTIAL answers are thanked without nagging about the missing field', () => {
  // Asked for an address AND a birthday; only the address came back. The copy must not chase the rest —
  // the request stays pending, so the outstanding field is still covered by the ordinary flow.
  const msg = buildInfoAckMessage({
    name: 'Brian',
    ownerName: 'Ryan',
    appliedFields: ['mailing_address'],
  });
  assert.ok(!/birthday/i.test(msg), 'no chaser for what was not provided');
  assert.ok(!/still|also|could you|would you/i.test(msg), 'no second ask');
});

test('the copy does not enumerate what was stored', () => {
  // Reading a friend's own address back to them adds nothing and makes the note feel machine-generated;
  // it would also risk echoing a mis-extracted value straight back at them.
  const one = buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: ['mailing_address'] });
  const both = buildInfoAckMessage({
    name: 'Brian',
    ownerName: 'Ryan',
    appliedFields: ['mailing_address', 'birthday'],
  });
  assert.strictEqual(one, both, 'the note reads the same however many fields landed');
});

// ── First names (missing / handle-shaped / formal) ─────────────────────────────────────────────────

test('first name: ordinary and formal names reduce to the given name', () => {
  assert.strictEqual(firstNameForGreeting('Brian'), 'Brian');
  assert.strictEqual(firstNameForGreeting('Brian Chen'), 'Brian');
  assert.strictEqual(firstNameForGreeting('Dr. Brian A. Chen'), 'Brian');
  assert.strictEqual(firstNameForGreeting('  Brian   Chen  '), 'Brian');
});

test('first name: a "Last, First" contact is reordered, not greeted by surname', () => {
  assert.strictEqual(firstNameForGreeting('Chen, Brian'), 'Brian');
});

test('first name: import qualifiers are stripped', () => {
  assert.strictEqual(firstNameForGreeting('Brian @ Whistler'), 'Brian');
  assert.strictEqual(firstNameForGreeting('Brian Chen (external)'), 'Brian');
});

test('first name: a MISSING name yields no name, and the copy stays grammatical', () => {
  assert.strictEqual(firstNameForGreeting(''), '');
  assert.strictEqual(firstNameForGreeting(null), '');
  assert.strictEqual(firstNameForGreeting('   '), '');

  const msg = buildInfoAckMessage({ name: '', ownerName: 'Ryan', appliedFields: ['birthday'] });
  assert.strictEqual(
    msg,
    "◎ Thank you. I've updated your information with Ryan. Have a great day!\n\n— Dunbar · https://thedunbar.app",
  );
});

test('first name: a name that is really a PHONE NUMBER is never used as a greeting', () => {
  // Unmatched imported contacts carry their handle in the name field. "Thank you +16045550100" is
  // worse than not naming them at all.
  assert.strictEqual(firstNameForGreeting('+1 604 555 0100'), '');
  assert.strictEqual(firstNameForGreeting('16045550100'), '');

  const msg = buildInfoAckMessage({ name: '+16045550100', ownerName: 'Ryan', appliedFields: ['birthday'] });
  assert.ok(!msg.includes('604'), 'no phone number in the greeting');
  assert.ok(msg.startsWith('◎ Thank you. '));
});

test('first name: an email-shaped name is not used as a greeting', () => {
  assert.strictEqual(firstNameForGreeting('brian.chen@example.com'), '');
});

test('first name: a lone initial is not used as a greeting', () => {
  assert.strictEqual(firstNameForGreeting('R'), '');
  assert.strictEqual(firstNameForGreeting('R.'), '');
});

test('an unknown OWNER name drops that clause instead of leaving a gap', () => {
  const msg = buildInfoAckMessage({ name: 'Brian', ownerName: '', appliedFields: ['birthday'] });
  assert.strictEqual(
    msg,
    "◎ Thank you Brian. I've updated your information. Have a great day!\n\n— Dunbar · https://thedunbar.app",
  );
});

// ── Loop safety: Dunbar must never acknowledge its own acknowledgement ────────────────────────────

test('the acknowledgement is recognised as Dunbar\'s OWN outbound text', () => {
  const msg = buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: ['mailing_address'] });
  assert.ok(msg.toLowerCase().includes(ACK_SIGNATURE), 'the copy carries its registered signature');
  assert.strictEqual(isDunbarOutreach(msg), true);
});

test('NO SELF-ACKNOWLEDGEMENT LOOP: the ack can never be matched as a friend\'s reply', () => {
  const ack = buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: ['mailing_address'] });
  const request = {
    token: 'tok-1',
    personId: 'p1',
    sentAt: 1_000,
    expiresAt: 9_000_000,
    status: 'pending',
    handles: ['+16045550100'],
  };

  // Even if the ack were somehow read back as INBOUND from the friend's handle, it must not match.
  const asInbound = { handle: '+16045550100', text: ack, timestampMs: 2_000, isFromMe: 0 };
  assert.strictEqual(isEligibleReply(asInbound), false, 'our own copy is never an eligible reply');
  assert.strictEqual(matchReplyToRequest(asInbound, [request]), null);

  // And as the outbound message it actually is, it is doubly excluded.
  const asOutbound = { ...asInbound, isFromMe: 1 };
  assert.strictEqual(isEligibleReply(asOutbound), false);
});

test('a friendly follow-up AFTER the thank-you does not start another cycle', () => {
  // "no problem!" is an eligible reply in itself — the loop is closed by the exactly-once outbox claim
  // (see appdbAutoOutbox.test.js), not by pretending the message doesn't exist. What matters here is
  // that it carries nothing that could be extracted into a new answer.
  const followUp = { handle: '+16045550100', text: 'no problem!', timestampMs: 3_000, isFromMe: 0 };
  assert.strictEqual(isEligibleReply(followUp), true, 'it is a real human message');
  assert.strictEqual(
    buildInfoAckMessage({ name: 'Brian', ownerName: 'Ryan', appliedFields: [] }),
    null,
    'but with nothing applied there is nothing to acknowledge, so no second thank-you',
  );
});
