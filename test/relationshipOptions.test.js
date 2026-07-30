'use strict';

// Unit tests for the shared relationship-choice list (lib/relationshipOptions) offered by the
// Assistant review card's editable relationship dropdown. The list must stay welded to the guard
// vocabulary (FAMILY_REL): every offered value is a guard word, and "partner" — intentionally removed
// from FAMILY_REL — is never offered.

const test = require('node:test');
const assert = require('node:assert');

const { RELATIONSHIP_OPTIONS } = require('../lib/relationshipOptions');
const { FAMILY_REL, relOk } = require('../lib/assistantGuards');

test('relationshipOptions: is a non-empty ordered list of { value, label } pairs', () => {
  assert.ok(Array.isArray(RELATIONSHIP_OPTIONS));
  assert.ok(RELATIONSHIP_OPTIONS.length > 0);
  for (const opt of RELATIONSHIP_OPTIONS) {
    assert.strictEqual(typeof opt.value, 'string');
    assert.strictEqual(typeof opt.label, 'string');
    assert.ok(opt.value.length > 0);
    assert.ok(opt.label.length > 0);
  }
});

test('relationshipOptions: every offered value is in the guard vocabulary (FAMILY_REL / relOk)', () => {
  for (const { value } of RELATIONSHIP_OPTIONS) {
    assert.ok(FAMILY_REL.has(value), `"${value}" must be a FAMILY_REL word`);
    assert.strictEqual(relOk(value), true, `relOk must accept "${value}"`);
  }
});

test('relationshipOptions: "partner" (removed from FAMILY_REL) is never offered', () => {
  const values = RELATIONSHIP_OPTIONS.map((o) => o.value);

  assert.ok(!values.includes('partner'));
  assert.strictEqual(FAMILY_REL.has('partner'), false); // guard invariant this list depends on
});

test('relationshipOptions: values are unique and cover the core family relationships', () => {
  const values = RELATIONSHIP_OPTIONS.map((o) => o.value);
  const unique = new Set(values);

  assert.strictEqual(unique.size, values.length, 'no duplicate values');
  for (const core of ['wife', 'husband', 'spouse', 'mother', 'father', 'son', 'daughter',
    'sister', 'brother', 'grandmother', 'grandfather', 'aunt', 'uncle', 'niece', 'nephew', 'cousin']) {
    assert.ok(unique.has(core), `expected "${core}" to be offered`);
  }
});
