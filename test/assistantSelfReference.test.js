'use strict';

// Tests for the self-reference guard + sign-off self-identification (lib/assistantSelfReference).
//
// The bug these exist for: contact "Rick Holmes" sent a birthday message signed "Uncle Rick." and the
// review list offered "Rick Holmes's uncle is Uncle Rick" — a person as their own relative. Two
// independent failures, so two independent suites:
//   1. the self-reference guard must catch a kinship-prefixed first name, WITHOUT suppressing a
//      genuine relative who happens to share the contact's first name;
//   2. the sign-off must be re-read as the sender declaring their relationship to the RECIPIENT (the
//      app owner), which belongs on the owner's You card.
// All pure — no DB, no model, no Electron.

const test = require('node:test');
const assert = require('node:assert');

const {
  OWNER_FINDING_HANDLE,
  KINSHIP_ADDRESS_FORMS,
  normalizeName,
  stripKinshipPrefix,
  subjectResolvesToContact,
  isSelfReferentialSubject,
  parseSignoff,
  signoffFragments,
  signoffNameMatchesContact,
  detectSignoffRelation,
} = require('../lib/assistantSelfReference');
const { FAMILY_REL } = require('../lib/assistantGuards');

// The exact message from the bug report, verbatim (the regression fixture the whole change exists for).
const RICK_MESSAGE = [
  'Happy Birthday Ryan.',
  'Glad you have hit that 1/2 a century mark alive and well and with a beautiful family.',
  'And, from one adrenaline junky to another adrenaline junky, I hope you and your family',
  'are blessed even more as the years roll by.',
  'Uncle Rick.',
].join('\n');

// The same message as a SINGLE line, which is how iMessage often stores it — the detector has to find
// the sign-off as a trailing sentence too, not only as its own line.
const RICK_MESSAGE_ONE_LINE = RICK_MESSAGE.replace(/\n/g, ' ');

// ---------------------------------------------------------------- vocabulary invariant
test('every canonical sign-off relationship is in the guard vocabulary (FAMILY_REL)', () => {
  // assistantSelfReference can't import FAMILY_REL (it is imported BY assistantGuards), so the
  // cross-module invariant is enforced here: a detected relationship the repository would reject via
  // relOk would be worse than no detection at all.
  for (const rel of KINSHIP_ADDRESS_FORMS.values()) {
    assert.strictEqual(FAMILY_REL.has(rel), true, `'${rel}' must be in FAMILY_REL`);
  }
});

test('the owner bucket reuses the note-to-self sentinel handle', () => {
  assert.strictEqual(OWNER_FINDING_HANDLE, 'me/unknown');
});

// ---------------------------------------------------------------- normalization helpers
test('normalizeName: folds case, diacritics and punctuation; keeps internal hyphens', () => {
  assert.strictEqual(normalizeName('  Rick   Holmes.  '), 'rick holmes');
  assert.strictEqual(normalizeName('José'), 'jose');
  assert.strictEqual(normalizeName('Mary-Kate O’Brien'), 'mary-kate o’brien');
  assert.strictEqual(normalizeName(null), '');
});

test('stripKinshipPrefix: removes a leading address form (incl. "great"), else null', () => {
  assert.deepStrictEqual(stripKinshipPrefix('uncle rick'), { prefix: 'uncle', rest: 'rick' });
  assert.deepStrictEqual(stripKinshipPrefix('grandma rose'), { prefix: 'grandmother', rest: 'rose' });
  assert.deepStrictEqual(stripKinshipPrefix('great grandma rose'), { prefix: 'grandmother', rest: 'rose' });
  assert.strictEqual(stripKinshipPrefix('rick'), null); // nothing to strip
  assert.strictEqual(stripKinshipPrefix('uncle'), null); // a bare role word is not a prefixed name
  assert.strictEqual(stripKinshipPrefix('rick holmes'), null); // not a kinship word
});

// ---------------------------------------------------------------- (1) self-reference resolution
test('subjectResolvesToContact: matches full name, first name, and kinship-prefixed forms', () => {
  const rick = { contactName: 'Rick Holmes' };
  assert.strictEqual(subjectResolvesToContact('Rick Holmes', rick), true); // full name
  assert.strictEqual(subjectResolvesToContact('Rick', rick), true); // first name
  assert.strictEqual(subjectResolvesToContact('Uncle Rick', rick), true); // THE BUG's shape
  assert.strictEqual(subjectResolvesToContact('uncle rick holmes', rick), true);
  assert.strictEqual(subjectResolvesToContact('Grandpa Rick', rick), true); // any address form
});

test('subjectResolvesToContact: a different person is not the contact', () => {
  const rick = { contactName: 'Rick Holmes' };
  assert.strictEqual(subjectResolvesToContact('Uncle Bob', rick), false);
  assert.strictEqual(subjectResolvesToContact('Holmes', rick), false); // surname alone is too weak
  assert.strictEqual(subjectResolvesToContact('Ricky', rick), false);
  assert.strictEqual(subjectResolvesToContact('Rick Jr', rick), false);
  assert.strictEqual(subjectResolvesToContact('', rick), false);
  assert.strictEqual(subjectResolvesToContact('Rick', {}), false); // no contact name to compare
});

test('subjectResolvesToContact: matches one of the contact’s own handles', () => {
  const opts = { contactName: null, contactHandle: 'Rick@Example.com' };
  assert.strictEqual(subjectResolvesToContact('rick@example.com', opts), true);
  assert.strictEqual(subjectResolvesToContact('other@example.com', opts), false);
});

test('isSelfReferentialSubject: drops the "Uncle Rick" self-loop on contact Rick Holmes', () => {
  const dropped = isSelfReferentialSubject('Uncle Rick', {
    contactName: 'Rick Holmes',
    possessive: 'unmarked', // a sign-off carries no possessive
  });
  assert.strictEqual(dropped, true);
});

test('isSelfReferentialSubject: KEEPS a genuine same-first-name relative ("my son Rick")', () => {
  // Rick Holmes writing "my son Rick" is a FIRST-PERSON possessive: the sender is explicitly pointing
  // at a second person who shares his first name. That claim is what separates a real relative from a
  // self-loop, so the finding must survive even though the names overlap exactly.
  const dropped = isSelfReferentialSubject('Rick', {
    contactName: 'Rick Holmes',
    possessive: 'first',
  });
  assert.strictEqual(dropped, false);
});

test('isSelfReferentialSubject: a first-person possessive protects even an exact full-name match', () => {
  assert.strictEqual(
    isSelfReferentialSubject('Rick Holmes', { contactName: 'Rick Holmes', possessive: 'first' }),
    false,
  );
  assert.strictEqual(
    isSelfReferentialSubject('Rick Holmes', { contactName: 'Rick Holmes', possessive: 'unmarked' }),
    true,
  );
});

test('isSelfReferentialSubject: documented cost — an unmarked same-first-name relative is suppressed', () => {
  // "Grandma Anna passed away", from contact Anna Lee, could genuinely be a grandmother who shares
  // Anna's first name. With no possessive in the words there is nothing saying a second person exists,
  // so we lose the suggestion rather than assert that Anna is her own grandmother. Pinned so the
  // trade-off is a deliberate, visible choice rather than an accident.
  assert.strictEqual(
    isSelfReferentialSubject('Grandma Anna', { contactName: 'Anna Lee', possessive: 'unmarked' }),
    true,
  );
});

test('isSelfReferentialSubject: never fires on an unrelated subject, whatever the possessive', () => {
  for (const possessive of ['unmarked', 'first', 'second', 'third-other', 'third-named']) {
    assert.strictEqual(
      isSelfReferentialSubject('Paola', { contactName: 'Rick Holmes', possessive }),
      false,
      `possessive=${possessive}`,
    );
  }
});

// ---------------------------------------------------------------- (2) sign-off parsing
test('parseSignoff: accepts a bare kinship sign-off, with or without a courtesy lead-in', () => {
  assert.deepStrictEqual(parseSignoff('Uncle Rick.'), { relationship: 'uncle', name: 'Rick' });
  assert.deepStrictEqual(parseSignoff('Love, Uncle Rick'), { relationship: 'uncle', name: 'Rick' });
  assert.deepStrictEqual(parseSignoff('- Grandma Rose'), { relationship: 'grandmother', name: 'Rose' });
  assert.deepStrictEqual(parseSignoff('Your Aunt Sue'), { relationship: 'aunt', name: 'Sue' });
  assert.deepStrictEqual(parseSignoff('xoxo Auntie Jo'), { relationship: 'aunt', name: 'Jo' });
  assert.deepStrictEqual(parseSignoff('Cousin Dave!'), { relationship: 'cousin', name: 'Dave' });
  assert.deepStrictEqual(parseSignoff('Uncle Rick Holmes'), { relationship: 'uncle', name: 'Rick Holmes' });
  assert.deepStrictEqual(parseSignoff('Great Grandma Rose'), { relationship: 'grandmother', name: 'Rose' });
});

test('parseSignoff: rejects anything that is not a bare sign-off', () => {
  assert.strictEqual(parseSignoff('my uncle Rick came by'), null); // a third party in a sentence
  assert.strictEqual(parseSignoff('Say hi to Uncle Rick.'), null); // a sentence about someone else
  assert.strictEqual(parseSignoff('Uncle Rick called me today'), null);
  assert.strictEqual(parseSignoff('Mom'), null); // kinship term with no name binding
  assert.strictEqual(parseSignoff('Love, Mom'), null); // still no name
  assert.strictEqual(parseSignoff('Rick'), null); // name with no kinship term
  assert.strictEqual(parseSignoff('Love, Rick'), null);
  assert.strictEqual(parseSignoff('Friend Rick'), null); // not a kinship term
  assert.strictEqual(parseSignoff(''), null);
  assert.strictEqual(parseSignoff(null), null);
});

test('signoffFragments: offers the last line and, when it is prose, its last sentence', () => {
  assert.deepStrictEqual(signoffFragments(RICK_MESSAGE).slice(0, 1), ['Uncle Rick.']);
  assert.strictEqual(signoffFragments(RICK_MESSAGE_ONE_LINE).includes('Uncle Rick.'), true);
  assert.deepStrictEqual(signoffFragments(''), []);
});

test('signoffNameMatchesContact: full name or first name only', () => {
  assert.strictEqual(signoffNameMatchesContact('Rick', 'Rick Holmes'), true);
  assert.strictEqual(signoffNameMatchesContact('Rick Holmes', 'Rick Holmes'), true);
  assert.strictEqual(signoffNameMatchesContact('Holmes', 'Rick Holmes'), false);
  assert.strictEqual(signoffNameMatchesContact('Bob', 'Rick Holmes'), false);
});

// ---------------------------------------------------------------- (2) sign-off → owner relationship
test('detectSignoffRelation: THE REGRESSION — "Uncle Rick." from Rick Holmes is the owner’s uncle', () => {
  const found = detectSignoffRelation(RICK_MESSAGE, { isFromMe: 0, contactName: 'Rick Holmes' });
  // Direction: on the owner's card, { name, relationship } reads "<name> is your <relationship>".
  assert.deepStrictEqual(found, { name: 'Rick Holmes', relationship: 'uncle' });
});

test('detectSignoffRelation: also finds the sign-off in a single-line message', () => {
  const found = detectSignoffRelation(RICK_MESSAGE_ONE_LINE, { isFromMe: 0, contactName: 'Rick Holmes' });
  assert.deepStrictEqual(found, { name: 'Rick Holmes', relationship: 'uncle' });
});

test('detectSignoffRelation: requires an INBOUND message with a known direction', () => {
  const opts = { contactName: 'Rick Holmes' };
  assert.strictEqual(detectSignoffRelation(RICK_MESSAGE, { ...opts, isFromMe: 1 }), null);
  assert.strictEqual(detectSignoffRelation(RICK_MESSAGE, { ...opts, isFromMe: true }), null);
  assert.strictEqual(detectSignoffRelation(RICK_MESSAGE, { ...opts }), null); // direction unknown
});

test('detectSignoffRelation: requires the sign-off name to BE the sender', () => {
  // "Uncle Rick." signed on a thread with Sara is a mention of a third party, not a self-declaration.
  assert.strictEqual(detectSignoffRelation(RICK_MESSAGE, { isFromMe: 0, contactName: 'Sara Chen' }), null);
  // An unresolved contact has no name to bind to, so there is nothing to be confident about.
  assert.strictEqual(detectSignoffRelation(RICK_MESSAGE, { isFromMe: 0, contactName: null }), null);
});

test('detectSignoffRelation: ignores kinship terms that are not a sign-off', () => {
  const cases = [
    'my uncle Rick came by yesterday',            // a third party
    'Have you talked to Uncle Rick lately?',      // a question about someone else
    'Uncle Rick says hi and hopes you are well',  // a mention mid-sentence
    'Happy birthday! Love, Rick',                 // a sign-off with no kinship term
    'Happy birthday! Love, Uncle',                // a kinship term with no name
  ];
  for (const text of cases) {
    assert.strictEqual(
      detectSignoffRelation(text, { isFromMe: 0, contactName: 'Rick Holmes' }),
      null,
      text,
    );
  }
});

test('detectSignoffRelation: canonicalizes colloquial address forms to guard vocabulary', () => {
  const rose = { isFromMe: 0, contactName: 'Rose Miller' };
  assert.deepStrictEqual(
    detectSignoffRelation('Thinking of you today.\nGranny Rose', rose),
    { name: 'Rose Miller', relationship: 'grandmother' },
  );
  const jim = { isFromMe: 0, contactName: 'Jim Park' };
  assert.deepStrictEqual(
    detectSignoffRelation('Proud of you.\nLove, Dad Jim', jim),
    { name: 'Jim Park', relationship: 'dad' },
  );
});
