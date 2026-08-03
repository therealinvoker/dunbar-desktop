'use strict';

// Unit tests for lib/infoProposalFilter.js — the SOURCE-OF-TRUTH filter main runs before delivering
// swept proposals to either review surface: drop no-ops (proposed === current), drop already
// handled/dismissed fields, and collapse cross-token duplicates. Uses the real per-field signatures
// (lib/infoHandledSignature) so the handled-drop path matches production.

const test = require('node:test');
const assert = require('node:assert');

const { filterProposalsForReview } = require('../lib/infoProposalFilter');
const { proposalFieldSignatures } = require('../lib/infoHandledSignature');

const ADDRESS = '8999B Trudy\u2019s Lndg, Whistler, BC, V8E 0G6';

/** A text-back proposal with main's per-field signatures stamped, like the real sweep. */
function proposal(over = {}) {
  const base = {
    token: 't1',
    personId: 'p1',
    fields: ['mailing_address'],
    answers: { mailing_address: ADDRESS },
    reply: { handle: '+16047852476' },
    ...over,
  };
  base.fieldSignatures = proposalFieldSignatures(base);
  return base;
}

test('drops a no-op field whose proposed value already equals the person current value', () => {
  const currentByPerson = { p1: { mailing_address: ADDRESS } };

  const filtered = filterProposalsForReview([proposal()], { currentByPerson });

  assert.equal(filtered.length, 0);
});

test('no-op match ignores case / extra whitespace / trailing punctuation', () => {
  // Same address, differently cased/spaced/punctuated — must still normalize equal (no-op).
  const currentByPerson = { p1: { mailing_address: '  8999b   TRUDY\u2019S  lndg,,  whistler bc  v8e 0g6 . ' } };

  const filtered = filterProposalsForReview([proposal()], { currentByPerson });

  assert.equal(filtered.length, 0);
});

test('collapses two identical proposals for the same person+field across DIFFERENT tokens', () => {
  const first = proposal({ token: 'tokA' });
  const second = proposal({ token: 'tokB' }); // same personId + field + value, different request token

  const filtered = filterProposalsForReview([first, second], {});

  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].token, 'tokA', 'keeps the first occurrence');
});

test('after Accept (person value now equals the proposal), a later identical proposal is a no-op', () => {
  // Simulate: user accepted tokA, so the person now stores that address. tokB (the second reply to the
  // same outreach) re-swept — proposed value equals the stored value → dropped.
  const currentByPerson = { p1: { mailing_address: ADDRESS } };

  const filtered = filterProposalsForReview([proposal({ token: 'tokB' })], { currentByPerson });

  assert.equal(filtered.length, 0);
});

test('a genuinely different (corrected) value still surfaces', () => {
  const currentByPerson = { p1: { mailing_address: '123 Old Rd, Reno, NV 89501' } };

  const filtered = filterProposalsForReview([proposal({ answers: { mailing_address: '456 New Ave' } })], {
    currentByPerson,
  });

  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].answers.mailing_address, '456 New Ave');
});

test('drops an already handled/dismissed field (signature in the dismissed set)', () => {
  const p = proposal();
  const dismissed = Object.values(p.fieldSignatures);

  const filtered = filterProposalsForReview([proposal()], { dismissed });

  assert.equal(filtered.length, 0);
});

test('reduces a proposal to only the still-actionable field (one no-op + one new)', () => {
  const currentByPerson = { p1: { mailing_address: '1 A St', email: '' } };
  const p = proposal({
    fields: ['mailing_address', 'email'],
    answers: { mailing_address: '1 A St', email: 'new@example.com' },
  });

  const filtered = filterProposalsForReview([p], { currentByPerson });

  assert.equal(filtered.length, 1);
  assert.deepEqual(filtered[0].fields, ['email']);
  assert.equal(filtered[0].answers.mailing_address, undefined);
  assert.equal(filtered[0].answers.email, 'new@example.com');
});

test('drops a no-op birthday (same m/d/y as current)', () => {
  const currentByPerson = { p1: { birthday: { month: 3, day: 4, year: 1990 } } };
  const p = proposal({ fields: ['birthday'], answers: { birthday: { month: 3, day: 4, year: 1990 } } });

  const filtered = filterProposalsForReview([p], { currentByPerson });

  assert.equal(filtered.length, 0);
});

test('the screenshot case: two identical no-op address proposals → nothing surfaces', () => {
  const currentByPerson = { p1: { mailing_address: ADDRESS } };

  const filtered = filterProposalsForReview([proposal({ token: 'tokA' }), proposal({ token: 'tokB' })], {
    currentByPerson,
  });

  assert.equal(filtered.length, 0);
});
