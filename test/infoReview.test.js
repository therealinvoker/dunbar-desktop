'use strict';

// Unit tests for renderer/infoReview.js — the PURE decision logic behind the desktop "Suggested
// updates" review flow (Option A): PER-FIELD handled-filtering + de-dupe, the field-/friend-aware toast
// copy, and the show/hide decision (incl. the manual-dismiss latch). No DOM/IPC is exercised.
//
// Proposals are stamped with the real main-side `fieldSignatures` map (via lib/infoHandledSignature)
// so these tests exercise the ACTUAL production de-dupe path, including stability across the merged
// proposal shape from 7bf1ed5.

const test = require('node:test');
const assert = require('node:assert');

const {
  fieldSignatureOf,
  proposalHandledSignatures,
  pendingReviewProposals,
  proposalsKey,
  reviewToastCopy,
  reviewToastTargetPersonId,
  computeReviewToast,
  updatedFriendLine,
  updatedFriendsSummary,
  sortUpdatedFriendsNewestFirst,
  updatedFriendKey,
  mergeUpdatedFriend,
} = require('../renderer/infoReview');
const { proposalFieldSignatures } = require('../lib/infoHandledSignature');

/** A text-back proposal (has a token) with main's per-field signatures stamped, like the real sweep. */
function proposal(over = {}) {
  const base = {
    token: 't1',
    personId: 'p1',
    fields: ['mailing_address'],
    answers: { mailing_address: '1 New Rd, Reno, NV 89501' },
    reply: { handle: '+14155550100' },
    ...over,
  };
  base.fieldSignatures = proposalFieldSignatures(base);
  return base;
}

test('fieldSignatureOf prefers the stamped map, falls back when absent', () => {
  const p = proposal();
  const stamped = fieldSignatureOf(p, 'mailing_address');
  const bare = fieldSignatureOf(
    { token: 't1', fields: ['mailing_address'], answers: { mailing_address: 'x' } },
    'mailing_address',
  );

  assert.equal(stamped, p.fieldSignatures.mailing_address);
  assert.match(bare, /^t1::mailing_address=/); // degraded fallback still keyed on token+field+value
});

test('pendingReviewProposals drops a handled FIELD and de-dupes by per-field signature', () => {
  const p = proposal();
  const dup = proposal();
  const dismissed = new Set(Object.values(p.fieldSignatures));

  const pending = pendingReviewProposals([p, dup], { dismissed });

  assert.equal(pending.length, 0); // both share the one (handled) field signature
});

test('merged re-sweep: an accepted field stays hidden while a NEW field in the same proposal surfaces', () => {
  // The user accepted just the address (pre-merge single-field proposal).
  const accepted = proposal();
  const dismissed = new Set(Object.values(accepted.fieldSignatures));

  // 7bf1ed5 merged shape: the same request now unions in a birthday, and the address was re-extracted
  // with different punctuation/casing — its signature must still match the accepted one.
  const merged = proposal({
    fields: ['mailing_address', 'birthday'],
    answers: { mailing_address: '1 new rd reno nv 89501', birthday: { month: 3, day: 4 } },
  });

  const pending = pendingReviewProposals([merged], { dismissed });

  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].fields, ['birthday'], 'only the new field survives');
  assert.equal(pending[0].answers.mailing_address, undefined, 'the accepted field is dropped');
  assert.equal(pending[0].answers.birthday.day, 4);
  assert.equal(pending[0].personId, 'p1', 'reduced clone keeps identity/context');
});

test('accept-then-resweep: the same proposal is not shown again', () => {
  const p = proposal({ name: 'Sam' });
  const dismissed = new Set(proposalHandledSignatures(p)); // Accept remembers these

  const decision = computeReviewToast([proposal({ name: 'Sam' })], { dismissed });

  assert.equal(decision.cleared, true);
  assert.equal(decision.show, false);
  assert.equal(decision.pending.length, 0);
});

test('dismiss-then-resweep: a dismissed value is not shown again', () => {
  const p = proposal({ name: 'Sam' });
  const dismissed = new Set(proposalHandledSignatures(p)); // Dismiss remembers the same per-field sigs

  const decision = computeReviewToast([proposal({ name: 'Sam' })], { dismissed });

  assert.equal(decision.cleared, true);
  assert.equal(decision.show, false);
});

test('a NEW/corrected value for a handled field still surfaces', () => {
  const v1 = proposal({ answers: { mailing_address: '1 New Rd' } });
  const dismissed = new Set(Object.values(v1.fieldSignatures));

  const v2 = proposal({ answers: { mailing_address: '2 Corrected Ave' } });
  const decision = computeReviewToast([v2], { dismissed });

  assert.equal(decision.show, true);
  assert.equal(decision.pending.length, 1);
  assert.equal(decision.pending[0].answers.mailing_address, '2 Corrected Ave');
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

test('reviewToastCopy: several proposals for the SAME friend count as ONE friend (distinct people)', () => {
  const copy = reviewToastCopy([
    proposal({ token: 't1', personId: 'p1', name: 'Sam', fields: ['mailing_address'], answers: { mailing_address: '1 New Rd' } }),
    proposal({ token: 't2', personId: 'p1', name: 'Sam', fields: ['email'], answers: { email: 'sam@x.com' } }),
  ]);

  assert.equal(copy.title, 'Updated info from Sam', 'one friend, not "2 suggested updates"');
  assert.match(copy.body, /address and email/);
});

test('reviewToastTargetPersonId: one friend → their id (toast taps straight to their drawer)', () => {
  // The banner bug: a "…from Andrew" toast tap must open Andrew's detail drawer, not just the Assistant.
  // A single distinct person resolves to their id; several proposals for the SAME friend still do.
  const one = reviewToastTargetPersonId([proposal({ personId: 'p1', name: 'Sam' })]);
  const sameFriend = reviewToastTargetPersonId([
    proposal({ token: 't1', personId: 'p1', name: 'Sam', fields: ['mailing_address'], answers: { mailing_address: '1 New Rd' } }),
    proposal({ token: 't2', personId: 'p1', name: 'Sam', fields: ['email'], answers: { email: 'sam@x.com' } }),
  ]);

  assert.equal(one, 'p1');
  assert.equal(sameFriend, 'p1');
});

test('reviewToastTargetPersonId: several friends (or none) → null (toast opens the Assistant list)', () => {
  const many = reviewToastTargetPersonId([
    proposal({ personId: 'p1', name: 'Sam' }),
    proposal({ token: 't2', personId: 'p2', name: 'Ada', answers: { mailing_address: '9 Ada Way' } }),
  ]);

  assert.equal(many, null);
  assert.equal(reviewToastTargetPersonId([]), null);
  assert.equal(reviewToastTargetPersonId(null), null);
});

test('computeReviewToast shows when proposals are pending', () => {
  const decision = computeReviewToast([proposal({ name: 'Sam' })]);

  assert.equal(decision.show, true);
  assert.equal(decision.cleared, false);
  assert.equal(decision.pending.length, 1);
  assert.equal(decision.title, 'Address update from Sam');
});

test('updatedFriendLine: name + which field(s) they updated (no values)', () => {
  const one = updatedFriendLine(proposal({ name: 'Sam' }));
  assert.equal(one, 'Sam updated their address');

  const many = updatedFriendLine(
    proposal({
      name: 'Sam',
      fields: ['mailing_address', 'birthday'],
      answers: { mailing_address: '1 New Rd', birthday: { month: 3, day: 4 } },
    }),
  );
  assert.equal(many, 'Sam updated their address and birthday');
});

test('updatedFriendLine: falls back to the handle then a neutral noun', () => {
  const byHandle = updatedFriendLine({ reply: { handle: '+14155550100' }, fields: ['email'] });
  assert.equal(byHandle, '+14155550100 updated their email');

  const noFields = updatedFriendLine({ name: 'Ada', fields: [] });
  assert.equal(noFields, 'Ada updated their details');
});

test('updatedFriendsSummary: singular vs plural count', () => {
  assert.equal(updatedFriendsSummary([]), '0 friends');
  assert.equal(updatedFriendsSummary([{ at: 1 }]), '1 friend');
  assert.equal(updatedFriendsSummary([{ at: 1 }, { at: 2 }]), '2 friends');
});

test('sortUpdatedFriendsNewestFirst: newest `at` first, missing timestamps last, non-mutating', () => {
  const input = [
    { name: 'Old', at: 100 },
    { name: 'New', at: 300 },
    { name: 'None' },
    { name: 'Mid', at: 200 },
  ];
  const sorted = sortUpdatedFriendsNewestFirst(input);

  assert.deepEqual(sorted.map((e) => e.name), ['New', 'Mid', 'Old', 'None']);
  assert.equal(input[0].name, 'Old', 'the original array is not reordered');
});

test('updatedFriendKey: same friend + fields + day collides; personId beats name', () => {
  const day = Date.UTC(2026, 7, 6, 12, 0, 0); // noon UTC → same bucket regardless of a few hours
  const later = day + 3 * 3600000;
  const a = { personId: 'p1', name: 'Sam', fields: ['mailing_address'], at: day };
  const b = { personId: 'p1', name: 'Samuel', fields: ['mailing_address'], at: later };
  assert.equal(updatedFriendKey(a), updatedFriendKey(b), 'same personId+field+day → one key (name ignored)');

  const reordered = { personId: 'p1', fields: ['birthday', 'mailing_address'], at: day };
  const sameFields = { personId: 'p1', fields: ['mailing_address', 'birthday'], at: day };
  assert.equal(updatedFriendKey(reordered), updatedFriendKey(sameFields), 'field order does not matter');

  const nextDay = { personId: 'p1', fields: ['mailing_address'], at: day + 86400000 };
  assert.notEqual(updatedFriendKey(a), updatedFriendKey(nextDay), 'a later day is a distinct entry');
});

test('mergeUpdatedFriend: de-dupes the double-record (chrome row + broadcast), keeps newest, non-mutating', () => {
  const day = Date.UTC(2026, 7, 6, 12, 0, 0);
  const fromRow = { personId: 'p1', name: 'Sam', fields: ['mailing_address'], at: day };
  const list = mergeUpdatedFriend([], fromRow);
  assert.equal(list.length, 1);

  // The main→chrome broadcast for the SAME accept arrives moments later → must NOT double-count.
  const fromBroadcast = { personId: 'p1', name: 'Sam', fields: ['mailing_address'], at: day + 500 };
  const merged = mergeUpdatedFriend(list, fromBroadcast);
  assert.equal(merged.length, 1, 'still one entry');
  assert.equal(merged[0].at, day + 500, 'newest timestamp wins and is prepended');
  assert.equal(list.length, 1, 'the input list is not mutated');

  // A different friend, and a different field for the same friend, are both distinct entries.
  const other = mergeUpdatedFriend(merged, { personId: 'p2', name: 'Ada', fields: ['email'], at: day + 1000 });
  assert.equal(other.length, 2);
  const another = mergeUpdatedFriend(other, { personId: 'p1', name: 'Sam', fields: ['birthday'], at: day + 2000 });
  assert.equal(another.length, 3);
});

test('computeReviewToast suppresses a manually-dismissed set but re-shows a grown one', () => {
  const first = [proposal({ name: 'Sam' })];
  const firstKey = proposalsKey(pendingReviewProposals(first));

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
