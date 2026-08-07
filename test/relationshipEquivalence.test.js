'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  CLASS_WORDS,
  appRelationshipLabel,
  normalizeRelationshipWord,
  relationshipClass,
  sameRelationshipClass,
  sameRelativeName,
  buildRelationshipIndex,
} = require('../lib/relationshipEquivalence');

// ── the classes ARE the app's dropdown ───────────────────────────────────────────────────────────
// The person card stores and displays kinship at exactly ten gender-neutral labels
// (dunbar-app/src/lib/relationships.ts). Deciding "already known" at any other resolution would give
// an answer the user can't see on their own screen.
test('every app dropdown label resolves to a class, except the one that asserts nothing', () => {
  const labels = [
    'Partner/Spouse', 'Parent', 'Child', 'Sibling', 'Grandparent',
    'Grandchild', 'Aunt/Uncle', 'Niece/Nephew', 'Cousin',
  ];
  for (const label of labels) {
    assert.ok(relationshipClass(label), `${label} must classify`);
  }
  // "Other" records that somebody is related without saying how, so it can never satisfy a claim.
  assert.strictEqual(relationshipClass('Other'), null);
  assert.strictEqual(relationshipClass('relative'), null);
  assert.strictEqual(relationshipClass(''), null);
  assert.strictEqual(relationshipClass(null), null);
});

test('a stored app label and the model\'s colloquial word land in the same class', () => {
  assert.strictEqual(relationshipClass('Partner/Spouse'), relationshipClass('wife'));
  assert.strictEqual(relationshipClass('Child'), relationshipClass('son'));
  assert.strictEqual(relationshipClass('Aunt/Uncle'), relationshipClass('uncle'));
  assert.strictEqual(relationshipClass('Niece/Nephew'), relationshipClass('niece'));
  assert.strictEqual(relationshipClass('Grandchild'), relationshipClass('granddaughter'));
});

// ── the label a LINK is stored as ────────────────────────────────────────────────────────────────
// A free-text relationship row keeps the reviewer's own word, but a LINKED pair is written by
// repository.linkRelationship, which derives the other person's row with `reverseRelationship` — and
// that function knows only the ten app labels, degrading everything else to the uninformative
// 'Other'. So a link has to be filed in the app's vocabulary or its reciprocal half is worthless.
test('appRelationshipLabel files the review row\'s gendered word under the app\'s label', () => {
  assert.strictEqual(appRelationshipLabel('wife'), 'Partner/Spouse');
  assert.strictEqual(appRelationshipLabel('husband'), 'Partner/Spouse');
  assert.strictEqual(appRelationshipLabel('girlfriend'), 'Partner/Spouse');
  assert.strictEqual(appRelationshipLabel('dad'), 'Parent');
  assert.strictEqual(appRelationshipLabel('kiddo'), 'Child');
  assert.strictEqual(appRelationshipLabel('son'), 'Child');
  assert.strictEqual(appRelationshipLabel('sis'), 'Sibling');
  assert.strictEqual(appRelationshipLabel('grandson'), 'Grandchild');
  assert.strictEqual(appRelationshipLabel('auntie'), 'Aunt/Uncle');
  assert.strictEqual(appRelationshipLabel('nephew'), 'Niece/Nephew');
  assert.strictEqual(appRelationshipLabel('cousin'), 'Cousin');
});

test('appRelationshipLabel is idempotent on the app\'s own labels', () => {
  for (const label of [
    'Partner/Spouse', 'Parent', 'Child', 'Sibling', 'Grandparent',
    'Grandchild', 'Aunt/Uncle', 'Niece/Nephew', 'Cousin',
  ]) {
    assert.strictEqual(appRelationshipLabel(label), label);
  }
});

test('appRelationshipLabel returns null for what the app cannot store as a link', () => {
  // No app label covers an in-law, and 'Other' asserts no kinship — there is nothing to reverse.
  assert.strictEqual(appRelationshipLabel('brother-in-law'), null);
  assert.strictEqual(appRelationshipLabel('in-law'), null);
  assert.strictEqual(appRelationshipLabel('Other'), null);
  assert.strictEqual(appRelationshipLabel('coworker'), null);
  assert.strictEqual(appRelationshipLabel(''), null);
  assert.strictEqual(appRelationshipLabel(null), null);
});

test('every linkable class maps to a label, and every label back to that class', () => {
  for (const cls of Object.keys(CLASS_WORDS)) {
    const label = appRelationshipLabel(cls);
    if (cls === 'in-law') {
      assert.strictEqual(label, null, 'in-law has no app label');
      continue;
    }
    assert.ok(label, `${cls} should have an app label`);
    assert.strictEqual(relationshipClass(label), cls, `${label} must classify back to ${cls}`);
  }
});

// ── the reported case: a GENDERED stored term answers the GENERIC one the model emitted ──────────
// Grace Carter's card says "Rufus · son" and "Clinton · husband" precisely BECAUSE the reviewer fixed
// the dropdown on two findings that read "· child". A re-scan re-proposes both as "· child".
test('a gendered term already on the card satisfies the generic one', () => {
  for (const [stored, offered] of [
    ['son', 'child'], ['daughter', 'child'], ['Child', 'kid'],
    ['mom', 'parent'], ['dad', 'parent'], ['Parent', 'mother'],
    ['brother', 'sibling'], ['sister', 'sibling'],
    ['husband', 'spouse'], ['wife', 'partner'], ['fiancee', 'Partner/Spouse'],
    ['grandma', 'grandparent'], ['grandson', 'grandchild'],
  ]) {
    assert.ok(sameRelationshipClass(stored, offered), `${stored} should answer ${offered}`);
    assert.ok(sameRelationshipClass(offered, stored), 'and symmetrically');
  }
});

test('different kinship is never equivalent, however close', () => {
  for (const [a, b] of [
    ['son', 'parent'], ['brother', 'child'], ['wife', 'sibling'],
    ['grandparent', 'parent'], ['grandchild', 'child'],
    ['aunt', 'niece'], ['cousin', 'sibling'],
    // No app label covers in-laws, so they keep a class of their own rather than collapsing into the
    // blood relation: "Sam is my brother-in-law" is not answered by "Sam is my brother".
    ['brother-in-law', 'brother'], ['mother in law', 'mom'],
  ]) {
    assert.ok(!sameRelationshipClass(a, b), `${a} must not answer ${b}`);
  }
});

test('an "Other" row can never satisfy anything, including another "Other"', () => {
  assert.ok(!sameRelationshipClass('Other', 'son'));
  assert.ok(!sameRelationshipClass('Other', 'Other'));
});

// An unrecognised word keeps a class of its OWN rather than matching everything or nothing — it still
// dedupes against an identical label, which is the conservative answer.
test('an unrecognised relationship word is its own class', () => {
  assert.strictEqual(relationshipClass('godmother'), 'godmother');
  assert.ok(sameRelationshipClass('godmother', 'Godmother'));
  assert.ok(!sameRelationshipClass('godmother', 'mother'));
});

// ── normalization ────────────────────────────────────────────────────────────────────────────────
test('normalizeRelationshipWord folds the spellings the model and the user both produce', () => {
  assert.strictEqual(normalizeRelationshipWord('  My Mom '), 'mom');
  assert.strictEqual(normalizeRelationshipWord('our kids'), 'kids');
  assert.strictEqual(normalizeRelationshipWord('mother in law'), 'mother-in-law');
  assert.strictEqual(normalizeRelationshipWord('mother - in - law'), 'mother-in-law');
  assert.strictEqual(normalizeRelationshipWord('Partner / Spouse'), 'partner/spouse');
  assert.strictEqual(normalizeRelationshipWord('fiancée'), 'fiancee');
});

// ── names ────────────────────────────────────────────────────────────────────────────────────────
test('sameRelativeName matches a bare first name against the fuller stored one', () => {
  assert.ok(sameRelativeName('Clinton', 'Clinton Carter'));
  assert.ok(sameRelativeName('Clinton Carter', 'Clinton'));
  assert.ok(sameRelativeName('rufus', 'Rufus'));
  assert.ok(sameRelativeName('José', 'jose'));
});

test('sameRelativeName refuses a different person', () => {
  assert.ok(!sameRelativeName('Clinton', 'Carter'), 'a SURNAME is not the first token');
  assert.ok(!sameRelativeName('Clinton Carter', 'Clinton Barnes'), 'two full names must match in full');
  assert.ok(!sameRelativeName('Sara', 'Sarah'), 'a misspelling is a different name');
  assert.ok(!sameRelativeName('', 'Rufus'));
  assert.ok(!sameRelativeName('Rufus', null));
});

// ── the index ────────────────────────────────────────────────────────────────────────────────────
const GRACE = [
  { personId: 'p-grace', name: 'Rufus', relationship: 'Child', source: 'assistant' },
  { personId: 'p-grace', name: 'Clinton Carter', relationship: 'Partner/Spouse', source: 'manual' },
  { personId: 'p-other', name: 'Rufus', relationship: 'Child', source: 'manual' },
];

test('buildRelationshipIndex answers "does this card already say this?"', () => {
  const index = buildRelationshipIndex(GRACE);

  assert.ok(index.has('p-grace', 'Rufus', 'child'));
  assert.ok(index.has('p-grace', 'Rufus', 'son'), 'the gendered form of a stored generic');
  assert.ok(index.has('p-grace', 'Clinton', 'husband'), 'short name + gendered term');
});

test('the index is scoped to ONE person and to the relationship actually claimed', () => {
  const index = buildRelationshipIndex(GRACE);

  assert.ok(!index.has('p-someone-else', 'Rufus', 'child'), 'another card\'s Rufus is not this one');
  assert.ok(!index.has(null, 'Rufus', 'child'));
  // A genuinely NEW relative on the SAME contact must still get through — this is the failure mode
  // that would turn the suppression into a mute on the whole card.
  assert.ok(!index.has('p-grace', 'Maya', 'child'), 'a second child with a different name is new');
  assert.ok(!index.has('p-grace', 'Rufus', 'brother'), 'same name, different kinship, is new');
});

// Only 'manual' (the user typed it) and 'assistant' (a finding the user ACCEPTED, one at a time and
// routinely corrected on the way in) exist. Neither is a guess worth re-checking — and re-checking
// the assistant rows would defeat the entire purpose, since those are the already-applied findings
// this suppression exists to stop resurrecting.
test('source is deliberately ignored — an accepted row counts exactly as a typed one', () => {
  const index = buildRelationshipIndex(GRACE);

  assert.ok(index.has('p-grace', 'Rufus', 'child'), 'source: assistant still suppresses');
  assert.ok(index.has('p-grace', 'Clinton Carter', 'spouse'), 'source: manual too');
  assert.strictEqual(buildRelationshipIndex([{ ...GRACE[0], source: 'whatever' }]).size, 1);
});

test('buildRelationshipIndex tolerates junk rows and both id spellings', () => {
  const index = buildRelationshipIndex([
    null,
    { name: 'No Person', relationship: 'child' },
    { personId: 'p1', relationship: 'child' },
    { personId: 'p1', name: 'No Rel' },
    { personId: 'p1', name: 'Other Only', relationship: 'Other' },
    { person_id: 'p2', name: 'Snake Case', relationship: 'child' },
  ]);

  assert.strictEqual(index.size, 1, 'only the snake_case row is usable');
  assert.ok(index.has('p2', 'Snake Case', 'kid'));
  assert.ok(!index.has('p1', 'Other Only', 'child'));
  assert.strictEqual(buildRelationshipIndex(null).size, 0);
});

// A cheap guard against a future edit putting one word in two classes, which would make equivalence
// depend on Object.entries order.
test('no surface word belongs to two classes', () => {
  const seen = new Map();
  for (const [cls, words] of Object.entries(CLASS_WORDS)) {
    for (const w of words) {
      assert.ok(!seen.has(w), `"${w}" is in both ${seen.get(w)} and ${cls}`);
      seen.set(w, cls);
    }
  }
});
