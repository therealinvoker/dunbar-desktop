'use strict';

// Unit tests for lib/mergeSuggestions.js — the PURE detection behind the Assistant "merge/update
// suggestion" surface: which freshly-imported intake ("New Friends") contacts look like an EXISTING
// saved contact (same phone/email, same name, or one-typo-away name), ranked high-confidence first.
// No DOM/IPC is exercised (the UMD shim exports the API under node). Mirrors the app's duplicate engine.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  INTAKE_CIRCLE_KEY,
  normalizeFullName,
  isNearNameMatch,
  nameShape,
  hasHumanName,
  findMergeSuggestions,
  mergeDismissalSignature,
} = require('../lib/mergeSuggestions');

test('intake contact sharing a phone with an existing contact is a high-confidence suggestion', () => {
  const people = [
    { id: 'exist', name: 'Stacie Mori', circle: 'close', identities: ['email:staciemori@yahoo.com'] },
    { id: 'intake', name: 'stacie mori', circle: INTAKE_CIRCLE_KEY, identities: ['email:staciemori@yahoo.com'] },
  ];
  const out = findMergeSuggestions(people);
  assert.equal(out.length, 1);
  assert.equal(out[0].intakeId, 'intake');
  assert.equal(out[0].matchId, 'exist');
  assert.equal(out[0].confidence, 'high');
  assert.equal(out[0].reason, 'Same email');
});

test('exact normalized name (different casing) is a high-confidence suggestion when no identity shared', () => {
  const people = [
    { id: 'exist', name: 'Stacie Mori', circle: 'friends', identities: [] },
    { id: 'intake', name: 'stacie mori', circle: INTAKE_CIRCLE_KEY, identities: ['phone:5551230000'] },
  ];
  const out = findMergeSuggestions(people);
  assert.equal(out.length, 1);
  assert.equal(out[0].confidence, 'high');
  assert.equal(out[0].reason, 'Same name');
  assert.equal(out[0].matchId, 'exist');
});

test('one-typo name is a low-confidence (needs-confirm) suggestion', () => {
  const people = [
    { id: 'exist', name: 'Jon Smith', circle: 'inner', identities: [] },
    { id: 'intake', name: 'John Smith', circle: INTAKE_CIRCLE_KEY, identities: [] },
  ];
  const out = findMergeSuggestions(people);
  assert.equal(out.length, 1);
  assert.equal(out[0].confidence, 'low');
  assert.equal(out[0].reason, 'Similar name');
});

test('nameless intake rows (bare numbers) never produce a suggestion', () => {
  const people = [
    { id: 'exist', name: 'Toll Free Line', circle: 'network', identities: [] },
    { id: 'intake', name: '18885341418', circle: INTAKE_CIRCLE_KEY, identities: ['phone:8885341418'] },
  ];
  assert.equal(findMergeSuggestions(people).length, 0);
  assert.equal(hasHumanName('18885341418'), false);
  assert.equal(hasHumanName('Stacie'), true);
});

test('no match → no suggestion; and an intake person is never matched to itself', () => {
  const people = [
    { id: 'a', name: 'Alice Wonderland', circle: 'friends', identities: ['phone:5550001111'] },
    { id: 'b', name: 'Bob Builder', circle: INTAKE_CIRCLE_KEY, identities: ['phone:5559998888'] },
  ];
  assert.equal(findMergeSuggestions(people).length, 0);
});

test('identity match wins over name; high-confidence suggestions sort before low', () => {
  const people = [
    { id: 'e1', name: 'Dave Morin', circle: 'close', identities: ['email:dave@morin.com'] },
    { id: 'e2', name: 'Geoffrey Winters', circle: 'friends', identities: [] },
    { id: 'i1', name: 'Geoffrey Vinters', circle: INTAKE_CIRCLE_KEY, identities: [] }, // 1-edit typo → low
    { id: 'i2', name: 'David Morin', circle: INTAKE_CIRCLE_KEY, identities: ['email:dave@morin.com'] }, // identity → high
  ];
  const out = findMergeSuggestions(people);
  assert.equal(out.length, 2);
  assert.equal(out[0].confidence, 'high');
  assert.equal(out[0].intakeId, 'i2');
  assert.equal(out[0].matchId, 'e1');
  assert.equal(out[1].confidence, 'low');
});

test('helpers behave: normalizeFullName, isNearNameMatch, dismissal signature', () => {
  assert.equal(normalizeFullName('  Stacie   MORI '), 'stacie mori');
  assert.equal(isNearNameMatch(nameShape('Jon Smith'), nameShape('John Smith')), true);
  assert.equal(isNearNameMatch(nameShape('Jon Smith'), nameShape('Jon Smith')), false); // identical
  assert.equal(isNearNameMatch(nameShape('Al'), nameShape('Ap')), false); // single-token / too short
  assert.equal(mergeDismissalSignature({ intakeId: 'i', matchId: 'e' }), 'i→e');
});
