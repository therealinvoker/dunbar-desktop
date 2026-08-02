'use strict';

// Unit tests for renderer/infoReview.js — the PURE decision logic behind the desktop "Suggested
// updates" review flow (Option A): signatures, handled-filtering + de-dupe, the field-/friend-aware
// toast copy, and the show/hide decision (incl. the manual-dismiss latch). No DOM/IPC is exercised.

const test = require('node:test');
const assert = require('node:assert');

const {
  proposalSignature,
  pendingReviewProposals,
  proposalsKey,
  reviewToastCopy,
  computeReviewToast,
} = require('../renderer/infoReview');

/** A text-back proposal (has a token) for `personId`, filling `fields` with `answers`. */
function proposal(over = {}) {
  return {
    token: 't1',
    personId: 'p1',
    fields: ['mailing_address'],
    answers: { mailing_address: '1 New Rd, Reno, NV 89501' },
    reply: { handle: '+14155550100' },
    ...over,
  };
}

test('proposalSignature is stable per token + value and changes with the value', () => {
  const a = proposalSignature(proposal());
  const same = proposalSignature(proposal());
  const changed = proposalSignature(proposal({ answers: { mailing_address: '2 Other Rd' } }));

  assert.equal(a, same);
  assert.notEqual(a, changed);
});

test('proposalSignature normalizes birthday objects', () => {
  const sig = proposalSignature(
    proposal({ fields: ['birthday'], answers: { birthday: { month: 3, day: 4, year: 1990 } } }),
  );

  assert.match(sig, /birthday=3\/4\/1990/);
});

test('pendingReviewProposals drops handled + de-dupes by signature', () => {
  const p = proposal();
  const dup = proposal();
  const handled = proposal({ token: 't2', answers: { mailing_address: 'handled value' } });
  const dismissed = new Set([proposalSignature(handled)]);

  const pending = pendingReviewProposals([p, dup, handled], { dismissed });

  assert.equal(pending.length, 1);
  assert.equal(pending[0], p);
});

test('reviewToastCopy: one friend, one field → field-aware title', () => {
  const copy = reviewToastCopy([proposal({ name: 'Sam' })]);

  assert.equal(copy.title, 'Address update from Sam');
  assert.match(copy.body, /review/i);
});

test('reviewToastCopy: one friend, several fields → aggregates the fields', () => {
  const copy = reviewToastCopy([
    proposal({
      name: 'Sam',
      fields: ['mailing_address', 'birthday'],
      answers: { mailing_address: '1 New Rd', birthday: { month: 3, day: 4 } },
    }),
  ]);

  assert.equal(copy.title, 'Updated info from Sam');
  assert.match(copy.body, /address and birthday/);
});

test('reviewToastCopy: several friends → count-aware title (no stacking)', () => {
  const copy = reviewToastCopy([
    proposal({ name: 'Sam' }),
    proposal({ token: 't2', personId: 'p2', name: 'Ada', answers: { mailing_address: '9 Ada Way' } }),
  ]);

  assert.equal(copy.title, '2 suggested updates');
  assert.match(copy.body, /2 friends/);
});

test('computeReviewToast shows when proposals are pending', () => {
  const decision = computeReviewToast([proposal({ name: 'Sam' })]);

  assert.equal(decision.show, true);
  assert.equal(decision.cleared, false);
  assert.equal(decision.pending.length, 1);
  assert.equal(decision.title, 'Address update from Sam');
});

test('computeReviewToast clears when nothing is pending (all handled)', () => {
  const p = proposal();
  const dismissed = new Set([proposalSignature(p)]);

  const decision = computeReviewToast([p], { dismissed });

  assert.equal(decision.cleared, true);
  assert.equal(decision.show, false);
  assert.equal(decision.pending.length, 0);
});

test('computeReviewToast suppresses a manually-dismissed set but re-shows a new one', () => {
  const first = [proposal({ name: 'Sam' })];
  const firstKey = proposalsKey(pendingReviewProposals(first), proposalSignature);

  const suppressed = computeReviewToast(first, { suppressedKey: firstKey });
  assert.equal(suppressed.show, false, 'same set stays dismissed');
  assert.equal(suppressed.cleared, false, 'but the list is still populated');

  const grown = [
    proposal({ name: 'Sam' }),
    proposal({ token: 't2', personId: 'p2', name: 'Ada', answers: { mailing_address: '9 Ada Way' } }),
  ];
  const afterNew = computeReviewToast(grown, { suppressedKey: firstKey });
  assert.equal(afterNew.show, true, 'a new proposal re-shows the toast');
});
