'use strict';

// RELATIONSHIP EQUIVALENCE — "does this person's card already say this?"
//
// PURE + dependency-light (only the name normalizer from lib/assistantSelfReference), so the whole
// rule is unit-testable with no DB and no Electron.
//
// WHY THIS EXISTS. A scan starts from an empty staging list and builds every finding from the model's
// extraction alone — it never reads what the user has already recorded. So a relationship the reviewer
// ACCEPTED (and, routinely, corrected on the way in) is re-offered verbatim by the next scan, in the
// wrong form, with the correction discarded. Grace Carter's card says "Rufus · son" and "Clinton ·
// husband" precisely BECAUSE the reviewer fixed the dropdown on two findings that read "· child"; a
// re-scan re-proposes both as "· child".
//
// EQUIVALENCE IS NOT STRING EQUALITY. `son` is not the string `child`, but a card that says "Rufus is
// Grace's son" already answers the question "is Rufus Grace's child?" — with strictly MORE information
// than the model had. Re-offering the generic is a regression, not new information.
//
// THE CLASSES ARE THE APP'S OWN. dunbar-app's family dropdown (src/lib/relationships.ts) offers
// exactly ten gender-neutral labels — Partner/Spouse, Parent, Child, Sibling, Grandparent, Grandchild,
// Aunt/Uncle, Niece/Nephew, Cousin, Other — and that IS the resolution at which the person card stores
// and displays kinship. So the equivalence classes below are those labels, with the desktop guard's
// richer vocabulary (FAMILY_REL + its colloquial variants) folded into them. Deciding "already known"
// in the card's own vocabulary is what makes the answer match what the user can see on screen.
//
// 'Other' is deliberately NOT a class: it asserts nothing about kinship, so a row stored as "Other"
// can never satisfy a finding.

const { normalizeName } = require('./assistantSelfReference');

// Each key is one equivalence class; the words are every surface form (guard vocabulary, colloquial
// variants, and the app's own stored labels) that lands in it. Gendered and generic terms share a
// class by design — that is the whole point.
const CLASS_WORDS = {
  partner: [
    'partner/spouse', 'spouse', 'wife', 'wifey', 'husband', 'hubby',
    'fiance', 'fiancee', 'girlfriend', 'boyfriend',
  ],
  parent: [
    'parent', 'parents', 'mom', 'mum', 'mommy', 'mummy', 'momma', 'mamma', 'mama', 'ma', 'mother',
    'dad', 'daddy', 'father', 'papa', 'pa', 'pop', 'pops', 'poppa',
    'stepmom', 'stepdad', 'stepmother', 'stepfather',
  ],
  child: [
    'child', 'children', 'kid', 'kids', 'kiddo', 'baby', 'son', 'daughter',
    'stepson', 'stepdaughter', 'stepchild', 'stepkid', 'stepkids',
  ],
  sibling: [
    'sibling', 'siblings', 'brother', 'bro', 'sister', 'sis',
    'stepbrother', 'stepsister', 'twin', 'twins',
  ],
  grandparent: [
    'grandparent', 'grandparents', 'grandmother', 'grandma', 'granny', 'nana', 'grandmom', 'gramma',
    'grandfather', 'grandpa', 'grandad', 'granddad', 'gramps', 'grampa',
  ],
  grandchild: [
    'grandchild', 'grandchildren', 'grandkid', 'grandkids', 'grandson', 'granddaughter',
  ],
  // The app stores one label for both, so the card literally cannot tell them apart — matching them
  // as one class is what "already on the card" means here.
  'aunt/uncle': ['aunt/uncle', 'aunt', 'auntie', 'aunty', 'uncle'],
  'niece/nephew': ['niece/nephew', 'niece', 'nephew'],
  cousin: ['cousin'],
  // No app label covers these, so they keep a class of their own rather than collapsing into a
  // blood relation — "Sam is my brother-in-law" is not answered by "Sam is my brother".
  'in-law': [
    'in-law', 'in-laws', 'mother-in-law', 'father-in-law', 'sister-in-law', 'brother-in-law',
    'son-in-law', 'daughter-in-law',
  ],
};

const WORD_TO_CLASS = new Map();
for (const [cls, words] of Object.entries(CLASS_WORDS)) {
  for (const w of words) WORD_TO_CLASS.set(w, cls);
}

// "Other" is the app dropdown's escape hatch — it records that SOMEBODY is related without saying
// how, so it can never stand in for a specific claim.
const UNINFORMATIVE = new Set(['other', 'relative', 'family']);

/**
 * Normalize a relationship word to its comparable surface form: diacritics folded, lowercased, a
 * leading determiner dropped ("my mom"), and the spaced/en-dashed in-law spellings the model and the
 * user both produce ("mother in law", "mother–in–law") folded onto the hyphenated one.
 * @param {string} rel
 * @returns {string}
 */
function normalizeRelationshipWord(rel) {
  return normalizeName(rel)
    .replace(/^(?:my|our|your|the|a|an)\s+/, '')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/([a-z])\s+in[\s-]+law\b/g, '$1-in-law')
    .replace(/\s*\/\s*/g, '/')
    .trim();
}

/**
 * The equivalence class a relationship word belongs to, or `null` when it says nothing about kinship
 * (an "Other" row) or is blank. A word with no class of its own becomes its OWN class, so an
 * unrecognised label still dedupes against an identical one rather than silently matching everything.
 * @param {string} rel
 * @returns {string|null}
 */
function relationshipClass(rel) {
  const word = normalizeRelationshipWord(rel);
  if (!word) return null;
  if (UNINFORMATIVE.has(word)) return null;
  return WORD_TO_CLASS.get(word) || word;
}

// The app label each class is stored as, for the one write that needs it: LINKING. A free-text
// relationship row keeps whatever the reviewer chose ("wife"), but a linked pair is the app's own
// construct — repository.linkRelationship derives the OTHER card's row through
// `reverseRelationship`, which only knows these ten labels and degrades everything else to the
// uninformative 'Other'. So "wife" written verbatim on a link would put "Sharam · Other" on Skies's
// card. 'in-law' has no app label and so cannot be linked at all.
const CLASS_TO_APP_LABEL = {
  partner: 'Partner/Spouse',
  parent: 'Parent',
  child: 'Child',
  sibling: 'Sibling',
  grandparent: 'Grandparent',
  grandchild: 'Grandchild',
  'aunt/uncle': 'Aunt/Uncle',
  'niece/nephew': 'Niece/Nephew',
  cousin: 'Cousin',
};

/**
 * PURE: the label dunbar-app stores this relationship as on a LINKED pair (see
 * src/lib/relationships.ts RELATIONSHIP_OPTIONS), or `null` when no app label covers it.
 * @param {string} rel
 * @returns {string|null}
 */
function appRelationshipLabel(rel) {
  return CLASS_TO_APP_LABEL[relationshipClass(rel)] || null;
}

// The OTHER card's label on a linked pair — a verbatim mirror of dunbar-app's `REVERSE` map in
// src/lib/relationships.ts, which is what repository.linkRelationship derives the reciprocal row from.
// Symmetric labels map to themselves; the hierarchical ones flip. Mirrored here (rather than inferred)
// because anything the desktop writes as a link OUTSIDE the app — the free-text link repair, which
// composes both rows in SQL — has to produce byte-identical rows to the ones linkRelationship would
// have written, or the pair drifts and the deterministic ids stop converging. test/…test.js pins this
// against the app source.
const APP_LABEL_REVERSE = {
  'Partner/Spouse': 'Partner/Spouse',
  Parent: 'Child',
  Child: 'Parent',
  Sibling: 'Sibling',
  Grandparent: 'Grandchild',
  Grandchild: 'Grandparent',
  'Aunt/Uncle': 'Niece/Nephew',
  'Niece/Nephew': 'Aunt/Uncle',
  Cousin: 'Cousin',
  Other: 'Other',
};

/**
 * PURE: the label the LINKED person's own card carries, given the label this card stores. Mirrors
 * dunbar-app's `reverseRelationship`, including its fallback: anything unrecognised degrades to the
 * symmetric, uninformative 'Other' rather than inventing an asymmetric guess.
 * @param {string} appLabel  one of the app's ten labels
 * @returns {string}
 */
function reverseAppRelationshipLabel(appLabel) {
  return APP_LABEL_REVERSE[String(appLabel || '').trim()] || 'Other';
}

/** PURE: do two relationship words describe the same kinship as the person card records it? */
function sameRelationshipClass(a, b) {
  const clsA = relationshipClass(a);
  const clsB = relationshipClass(b);
  return Boolean(clsA && clsB && clsA === clsB);
}

/**
 * PURE: do two relative NAMES refer to the same person on one card? Exact after normalization, or a
 * bare first name against the first token of a fuller one ("Clinton" vs "Clinton Carter") — the model
 * routinely emits the short form of a name the card holds in full. Scoped to a single person's own
 * relatives, where two relatives sharing a first name is vanishingly rare next to the certainty that
 * re-offering a recorded one is noise.
 */
function sameRelativeName(a, b) {
  const nameA = normalizeName(a);
  const nameB = normalizeName(b);
  if (!nameA || !nameB) return false;
  if (nameA === nameB) return true;
  const tokensA = nameA.split(' ');
  const tokensB = nameB.split(' ');
  if (tokensA.length === 1 && tokensB.length > 1) return tokensA[0] === tokensB[0];
  if (tokensB.length === 1 && tokensA.length > 1) return tokensB[0] === tokensA[0];
  return false;
}

/**
 * Index the relationship rows already stored across every person, so staging can ask "does this card
 * already say this?" once per finding.
 *
 * `rows` is `[{ personId, name, relationship, source? }]` — the shape appdb.listRelationships returns.
 *
 * SOURCE IS DELIBERATELY IGNORED. Only two values exist in practice: 'manual' (the user typed it) and
 * 'assistant' (an earlier finding the user ACCEPTED — an equally deliberate act, since every row is
 * accepted one at a time and is routinely corrected on the way in). Neither is a guess worth
 * re-checking, and treating 'assistant' rows as re-checkable would defeat the entire purpose: those
 * are exactly the fourteen already-applied findings this suppression exists to stop resurrecting.
 *
 * @param {Array<{personId?:string, person_id?:string, name?:string, relationship?:string}>} rows
 * @returns {{ has:(personId:string, name:string, relationship:string)=>boolean, size:number }}
 */
function buildRelationshipIndex(rows) {
  const byPerson = new Map();
  let size = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    const personId = r && (r.personId || r.person_id);
    if (!personId) continue;
    const cls = relationshipClass(r.relationship);
    const name = normalizeName(r.name);
    if (!cls || !name) continue;
    if (!byPerson.has(personId)) byPerson.set(personId, []);
    byPerson.get(personId).push({ name, cls });
    size += 1;
  }
  return {
    size,
    has(personId, name, relationship) {
      const stored = personId ? byPerson.get(personId) : null;
      if (!stored || !stored.length) return false;
      const cls = relationshipClass(relationship);
      if (!cls) return false;
      return stored.some((row) => row.cls === cls && sameRelativeName(row.name, name));
    },
  };
}

module.exports = {
  CLASS_WORDS,
  CLASS_TO_APP_LABEL,
  APP_LABEL_REVERSE,
  normalizeRelationshipWord,
  relationshipClass,
  appRelationshipLabel,
  reverseAppRelationshipLabel,
  sameRelationshipClass,
  sameRelativeName,
  buildRelationshipIndex,
};
