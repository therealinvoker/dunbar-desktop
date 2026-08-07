'use strict';

// The household backstop: who the guards treat as living with the user, and where that comes from.

const test = require('node:test');
const assert = require('node:assert');

const { householdNames, isHouseholdRelationship, HOUSEHOLD_APP_LABELS } = require('../lib/assistantHousehold');
const relationshipEquivalence = require('../lib/relationshipEquivalence');

const SELF = 'p_you';

test('isHouseholdRelationship: a partner and a child live with you; other kin do not', () => {
  for (const rel of ['Partner/Spouse', 'wife', 'husband', 'spouse', 'Child', 'daughter', 'son', 'kids']) {
    assert.strictEqual(isHouseholdRelationship(rel), true, rel);
  }
  for (const rel of ['Parent', 'mom', 'dad', 'Sibling', 'sister', 'uncle', 'cousin', 'Other', '', null]) {
    assert.strictEqual(isHouseholdRelationship(rel), false, String(rel));
  }
});

test('householdNames reads the OWNER\u2019s own spouse/child rows and nobody else\u2019s', () => {
  const relationships = [
    { personId: SELF, name: 'Paola Velasquez Holmes', relationship: 'wife' },
    { personId: SELF, name: 'Ellie', relationship: 'daughter' },
    { personId: SELF, name: 'Rick Holmes', relationship: 'uncle' },
    { personId: 'p_nye', name: 'Sarah', relationship: 'wife' },
  ];

  const names = householdNames(relationships, SELF);

  assert.deepStrictEqual(names, ['Paola Velasquez Holmes', 'Ellie']);
});

test('householdNames is inert without a designated self person', () => {
  const relationships = [{ personId: SELF, name: 'Paola', relationship: 'wife' }];
  assert.deepStrictEqual(householdNames(relationships, null), []);
  assert.deepStrictEqual(householdNames(relationships, ''), []);
  assert.deepStrictEqual(householdNames([], SELF), []);
  assert.deepStrictEqual(householdNames(null, SELF), []);
});

test('householdNames de-duplicates and skips nameless rows', () => {
  const relationships = [
    { personId: SELF, name: 'Paola', relationship: 'wife' },
    { personId: SELF, name: 'paola', relationship: 'Partner/Spouse' },
    { personId: SELF, name: '  ', relationship: 'Child' },
  ];
  assert.deepStrictEqual(householdNames(relationships, SELF), ['Paola']);
});

test('every household label is one the app can actually store on a LINKED pair', () => {
  // The picker writes these through repository.linkRelationship, which derives the reciprocal row via
  // `reverseRelationship` and degrades anything it doesn't recognise to the uninformative 'Other'. A
  // household label that isn't one of the app's ten could therefore never be written as a real link.
  for (const label of HOUSEHOLD_APP_LABELS) {
    assert.notStrictEqual(
      relationshipEquivalence.reverseAppRelationshipLabel(label), 'Other',
      `${label} must be a label the app can link`,
    );
  }
});
