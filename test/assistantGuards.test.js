'use strict';

// The trust-anchor tests for the deterministic name/date guards (lib/assistantGuards.js), derived
// from the spike's MEASURED failures (postprocess.py dropped 667/1660 fabricated names + 218
// leaked birthdays). If any of these regress, fabricated model output would be re-admitted, so
// this suite is intentionally thorough. All pure — no DB, no model, no network.

const test = require('node:test');
const assert = require('node:assert');

const {
  parseDate,
  canonDate,
  datesInText,
  hasBirthdayCue,
  birthdaySubjectName,
  isGenericRoleName,
  namesNobody,
  isPlaceholderName,
  classifyFamilyName,
  PLACEHOLDER_NAME_WORDS,
  REL_SYNONYM_FAMILIES,
  nameOk,
  relOk,
  relationshipStatedInText,
  subjectIsOwner,
  governingPossessive,
  birthdayPossessive,
  nameWrittenAsNameInText,
  familyOwner,
  birthdayOwner,
  guardExtraction,
  aggregate,
  FAMILY_REL,
  KINSHIP_ROLE_STOP,
} = require('../lib/assistantGuards');

// ---------------------------------------------------------------- live-data fixtures
// Two messages VERBATIM from the user's own scan. Both are outbound (the user wrote them) and both
// state the user's OWN birthday in the first person, yet each was filed as the recipient's birthday
// with a garbage subject ("cheater", "Ryan") — the two bugs these fixtures pin.
const OUTBOUND_CHEATER_BIRTHDAY = 'It was actually my cheater birthday. My real birthday is December 30, '
  + 'but that’s an impossible time to get people together. You were missed!';
const OUTBOUND_BANGER_BIRTHDAY = 'Hey Matt. It was a banger, I’m still recovering, ha ha. You know this was '
  + 'a cheater birthday for me because it’s when everybody can make it. My actual birthday is December 30 '
  + 'which is a terrible time. We’re gonna be in Baja until February but let’s catch up when I’m back.';
const OWNER = { displayName: 'Ryan Holmes', handles: ['+14155550199'] };

// ---------------------------------------------------------------- date helpers
test('parseDate: handles "Mon D", "Dth of Mon", and numeric M/D, else null', () => {
  assert.deepStrictEqual(parseDate('March 3'), { month: 3, day: 3 });
  assert.deepStrictEqual(parseDate('her birthday is Aug 22'), { month: 8, day: 22 });
  assert.deepStrictEqual(parseDate('22nd of August'), { month: 8, day: 22 });
  assert.deepStrictEqual(parseDate('3/3'), { month: 3, day: 3 });
  assert.deepStrictEqual(parseDate('12-25'), { month: 12, day: 25 });
  assert.strictEqual(parseDate('sometime next week'), null);
  assert.strictEqual(parseDate(''), null);
  assert.strictEqual(parseDate(null), null);
});

test('canonDate: renders a canonical "Mon D" string (or null)', () => {
  assert.strictEqual(canonDate({ month: 3, day: 3 }), 'March 3');
  assert.strictEqual(canonDate({ month: 8, day: 22 }), 'August 22');
  assert.strictEqual(canonDate(null), null);
});

test('datesInText: returns every (month, day) literally derivable from the text', () => {
  const found = datesInText("Sarah's birthday is March 3 and the party is 12/25");

  assert.strictEqual(found.has('3-3'), true);
  assert.strictEqual(found.has('12-25'), true);
  assert.strictEqual(found.has('1-1'), false);
});

// ---------------------------------------------------------------- birthday-vs-date-in-text cue
test('hasBirthdayCue: true only when the text carries explicit birthday language', () => {
  const explicitBirthday = hasBirthdayCue("Sarah's birthday is March 3");
  const bday = hasBirthdayCue('her bday is 3/3');
  const born = hasBirthdayCue('he was born on August 22');
  const turns = hasBirthdayCue('Tommy turns 5 next week');
  const turning = hasBirthdayCue('turning 30 in June');

  assert.strictEqual(explicitBirthday, true);
  assert.strictEqual(bday, true);
  assert.strictEqual(born, true);
  assert.strictEqual(turns, true);
  assert.strictEqual(turning, true);
});

test('hasBirthdayCue: false for a bare date the message merely mentions (the reported bug)', () => {
  const dateRange = hasBirthdayCue('My mom will be coming here around June 18th- July 10th so it works out perfect');
  const afterSchool = hasBirthdayCue('Babe December 11th after school - we all go to Vancouver');
  const noDate = hasBirthdayCue('talk soon');
  const empty = hasBirthdayCue('');

  assert.strictEqual(dateRange, false);
  assert.strictEqual(afterSchool, false);
  assert.strictEqual(noDate, false);
  assert.strictEqual(empty, false);
});

test('birthdaySubjectName: keeps a real given name, drops pronouns/roles/junk', () => {
  const realName = birthdaySubjectName('Sarah');
  const pronoun = birthdaySubjectName('them');
  const role = birthdaySubjectName('mom');
  const empty = birthdaySubjectName('');
  const nonAlpha = birthdaySubjectName('18th');

  assert.strictEqual(realName, 'Sarah');
  assert.strictEqual(pronoun, null);
  assert.strictEqual(role, null);
  assert.strictEqual(empty, null);
  assert.strictEqual(nonAlpha, null);
});

// ---------------------------------------------------------------- name guard
test('nameOk: keeps a real name present in the source text', () => {
  assert.strictEqual(nameOk('Sarah', 'my wife Sarah is great'), true);
});

test('nameOk: drops a fabricated name that is NOT in the source text (hallucination guard)', () => {
  assert.strictEqual(nameOk('Sarah', 'Happy birthday!'), false);
});

test('nameOk: drops empty, pronoun, and non-alpha "names"', () => {
  assert.strictEqual(nameOk('', 'anything'), false);
  assert.strictEqual(nameOk('   ', 'anything'), false);
  assert.strictEqual(nameOk('them', 'talking about them here'), false); // pronoun, even if present
  assert.strictEqual(nameOk('me', 'about me'), false);
  assert.strictEqual(nameOk('123', 'code 123'), false); // must start with a letter
});

// ---------------------------------------------------------------- kinship/role-word name guard
test('nameOk: drops bare kinship/role words posing as names ("no value unless we have a name")', () => {
  for (const word of ['mom', 'Mom', 'MUM', 'mother', 'dad', 'Dad', 'father', 'daddy', 'grandma', 'bro', 'sis', 'auntie']) {
    assert.strictEqual(nameOk(word, `text mentioning ${word.toLowerCase()}`), false, `${word} should be dropped`);
  }
});

test('nameOk: still keeps real given names present in the text (not over-rejected)', () => {
  assert.strictEqual(nameOk('Sarah', 'my daughter Sarah'), true);
  assert.strictEqual(nameOk('Mom Susan', 'talked to Mom Susan today'), true); // multi-word, not a bare role
});

test('isGenericRoleName: single-token role match, tolerating a leading "my "/"the "', () => {
  assert.strictEqual(isGenericRoleName('mom'), true);
  assert.strictEqual(isGenericRoleName('my mom'), true); // model sometimes emits "my mom"
  assert.strictEqual(isGenericRoleName('the father'), true);
  assert.strictEqual(isGenericRoleName('Sarah'), false);
  assert.strictEqual(isGenericRoleName('Mom Susan'), false); // multi-word → a real name
});

// ── does the "name" name ANYBODY? ────────────────────────────────────────────────────────────────
// The split that decides whether a placeholder row is worth a reviewer's attention. A name built from
// kinship words carries a relationship and no referent, so the row can only ask the reviewer to
// invent a stranger; a stand-in that points at one particular person is something they can recognise
// and resolve. Only meaningful for a name already classified as a placeholder.
test('namesNobody: a name made of kinship words names nobody', () => {
  for (const name of [
    'mom', 'Mom', 'my mom', 'brother', 'the father',
    'our kids', 'kids', 'children',
    'mother in law', 'mother-in-law', 'mother – in – law',
    // Parse garbage. A naive "every token is kinship" test would wrongly keep this, because
    // "creation" is not a kinship word — but the kinship token is the only real content in it.
    'mother creation', 'mother of the bride',
    '', '   ',
  ]) {
    assert.strictEqual(namesNobody(name), true, `"${name}" should name nobody`);
  }
});

test('namesNobody: a stand-in that points at one person is NOT nobody', () => {
  for (const name of [
    // Not kinship words at all — whatever they are, they pick somebody out.
    'skies', 'jj', 'Sarah', 'Clinton Carter',
    // A diminutive the sender uses INSTEAD of a name. Deliberately carved out of the kinship
    // vocabulary: "the kiddo" identifies one child the way a nickname does.
    'kiddo', 'the kiddo', 'Kiddo',
  ]) {
    assert.strictEqual(namesNobody(name), false, `"${name}" points at someone`);
  }
});

// The rule must never key on the RELATIONSHIP. These are all parent/sibling rows; only the name differs.
test('namesNobody: identical relationships split purely on the name', () => {
  assert.strictEqual(namesNobody('mom'), true);
  assert.strictEqual(namesNobody('Susan'), false);
  assert.strictEqual(namesNobody('brother'), true);
  assert.strictEqual(namesNobody('Zach'), false);
});

// namesNobody reads a name with no source text, so it can only judge the WORDS — "Nana Pat" is a
// kinship word beside a given name and it cannot tell that apart from "mother creation". It never
// has to: a real name never reaches the rule, because callers gate on classifyFamilyName first.
test('namesNobody is only ever asked about a PLACEHOLDER', () => {
  assert.strictEqual(classifyFamilyName('Nana Pat', 'lunch with Nana Pat today'), 'name');
  assert.strictEqual(classifyFamilyName('Mom Susan', 'talked to Mom Susan today'), 'name');
  // Both would answer "nobody" if anything ever asked — which is exactly why nothing does.
  assert.strictEqual(namesNobody('Nana Pat'), true);
});

test('KINSHIP_ROLE_STOP: is a superset of FAMILY_REL plus colloquial variants', () => {
  for (const rel of FAMILY_REL) {
    assert.strictEqual(KINSHIP_ROLE_STOP.has(rel), true, `${rel} should be in the stop-set`);
  }
  for (const extra of ['mommy', 'daddy', 'bro', 'sis', 'auntie', 'stepmom', 'mother-in-law']) {
    assert.strictEqual(KINSHIP_ROLE_STOP.has(extra), true, `${extra} should be in the stop-set`);
  }
});

test('KINSHIP_ROLE_STOP: covers every word that can GROUND a relationship (the "kiddo" bug)', () => {
  // "kiddo" grounds the relationship "child" but was missing from the name stop-set, so the guard
  // recognised it as a role word and then let it through AS a relative's name. A word that can stand
  // for a relationship in a message is a relationship word, full stop — it can never be a given name.
  for (const family of REL_SYNONYM_FAMILIES) {
    for (const word of family) {
      assert.strictEqual(KINSHIP_ROLE_STOP.has(word), true, `"${word}" grounds a relationship, so it can't be a name`);
    }
  }
  assert.strictEqual(KINSHIP_ROLE_STOP.has('kiddo'), true, 'the word from the reported bug');
});

test('isPlaceholderName: kinship words and pronouns, never a real name', () => {
  for (const word of ['kiddo', 'mom', 'the father', 'my mom', 'baby', 'them', 'someone']) {
    assert.strictEqual(isPlaceholderName(word), true, `${word} is not a name`);
  }
  for (const word of ['Sarah', 'Emma', 'Mom Susan', 'Kiddoson', '', null, undefined]) {
    assert.strictEqual(isPlaceholderName(word), false, `${word} should pass`);
  }
});

test('PLACEHOLDER_NAME_WORDS: the frozen vocabulary the renderer matches against', () => {
  assert.ok(Object.isFrozen(PLACEHOLDER_NAME_WORDS));
  assert.deepStrictEqual([...PLACEHOLDER_NAME_WORDS].sort(), [...PLACEHOLDER_NAME_WORDS]);
  for (const word of PLACEHOLDER_NAME_WORDS) {
    assert.strictEqual(isPlaceholderName(word), true, `${word} must be rejected by the predicate too`);
  }
  for (const rel of FAMILY_REL) assert.ok(PLACEHOLDER_NAME_WORDS.includes(rel));
  for (const p of ['them', 'someone', 'her']) assert.ok(PLACEHOLDER_NAME_WORDS.includes(p));
});

test('classifyFamilyName: name vs placeholder vs reject', () => {
  assert.strictEqual(classifyFamilyName('Sarah', 'my daughter Sarah'), 'name');
  // A role word standing in for a name: kept for review, but flagged — it is not a name.
  assert.strictEqual(classifyFamilyName('kiddo', 'till after the kiddo is born'), 'placeholder');
  assert.strictEqual(classifyFamilyName('mom', 'talked to mom today'), 'placeholder');
  // Everything the old two-way guard dropped still drops.
  assert.strictEqual(classifyFamilyName('Sarah', 'Happy birthday!'), 'reject', 'not in the text');
  assert.strictEqual(classifyFamilyName('them', 'about them'), 'reject', 'a pronoun is no subject at all');
  assert.strictEqual(classifyFamilyName('123', 'code 123'), 'reject');
  assert.strictEqual(classifyFamilyName('', 'anything'), 'reject');
  // nameOk is the same rule, so it still answers false for anything that isn't a usable name.
  assert.strictEqual(nameOk('kiddo', 'the kiddo is born'), false);
  assert.strictEqual(nameOk('Sarah', 'my daughter Sarah'), true);
});

// ---------------------------------------------------------------- relationship guard
test('relOk: keeps whitelisted family relationships, drops junk', () => {
  assert.strictEqual(relOk('wife'), true);
  assert.strictEqual(relOk('  Daughter '), true); // trimmed + case-insensitive
  assert.strictEqual(relOk('in-law'), true);
  assert.strictEqual(relOk('coworker'), false);
  assert.strictEqual(relOk('friend'), false);
  assert.strictEqual(relOk(''), false);
  assert.strictEqual(relOk(null), false);
});

test('FAMILY_REL: is the whitelist from the spike (spot-check membership)', () => {
  for (const rel of ['wife', 'husband', 'son', 'daughter', 'mom', 'dad', 'grandmother']) {
    assert.strictEqual(FAMILY_REL.has(rel), true, `${rel} should be whitelisted`);
  }
  assert.strictEqual(FAMILY_REL.has('boss'), false);
});

// ---------------------------------------------------------------- guardExtraction (family)
test('guardExtraction: keeps a valid family member present in the text', () => {
  const text = 'my wife Sarah is amazing';
  const { family } = guardExtraction({ family: [{ name: 'Sarah', relationship: 'wife' }] }, text);

  assert.strictEqual(family.length, 1);
  assert.deepStrictEqual(family[0], { name: 'Sarah', relationship: 'wife', birthday: null });
});

test('guardExtraction: drops a family entry whose name is NOT in the source text', () => {
  const text = 'Happy birthday to you!';
  const { family } = guardExtraction({ family: [{ name: 'Sarah', relationship: 'wife' }] }, text);

  assert.deepStrictEqual(family, []);
});

test('guardExtraction: drops family with a non-whitelisted relationship', () => {
  const text = 'my coworker Bob and my brother Tom';
  const { family } = guardExtraction(
    {
      family: [
        { name: 'Bob', relationship: 'coworker' }, // junk relationship → dropped
        { name: 'Tom', relationship: 'brother' }, // whitelisted + present → kept
      ],
    },
    text,
  );

  assert.strictEqual(family.length, 1);
  assert.deepStrictEqual(family[0], { name: 'Tom', relationship: 'brother', birthday: null });
});

// ---------------------------------------------------------------- grounding (relationship-in-text)
test('relationshipStatedInText: requires a same-family kinship word to be present in the text', () => {
  // Present, whole-word, synonym-aware → true.
  assert.strictEqual(relationshipStatedInText('wife', 'my wife Paola is here'), true);
  assert.strictEqual(relationshipStatedInText('husband', 'my hubby cooked dinner'), true); // synonym
  assert.strictEqual(relationshipStatedInText('brother', 'her brother Sam called'), true);
  assert.strictEqual(relationshipStatedInText('mother', 'Joyce, my mom, turns 60'), true); // synonym
  assert.strictEqual(relationshipStatedInText('fiancee', 'my fiancée Dana'), true); // diacritics folded

  // Absent → false (no kinship word anywhere).
  assert.strictEqual(relationshipStatedInText('husband', 'Happy Birthday, James !!'), false);
  assert.strictEqual(relationshipStatedInText('dad', 'Matt turns 49 today'), false);
  // Wrong family present is not enough: text says "brother", finding claims "husband".
  assert.strictEqual(relationshipStatedInText('husband', 'her brother Sam called'), false);
  // Not fooled by substrings: "son" must not match inside "person"/"reason"; "mom" not in "moment".
  assert.strictEqual(relationshipStatedInText('son', 'the person in that reason'), false);
  assert.strictEqual(relationshipStatedInText('mother', 'just a moment ago'), false);
});

test('guardExtraction: FABRICATED relationships from birthday/event messages are all dropped', () => {
  // The exact reported hallucinations (contact "Noel Pullen") — none of the texts assert a kinship,
  // so every relationship finding must be dropped.
  const cases = [
    { text: 'Happy Birthday, James !!', family: [{ name: 'James', relationship: 'husband' }] },
    { text: 'Happy Birthday to Joyce!', family: [{ name: 'Joyce', relationship: 'mom' }] },
    { text: 'Happy Belated Birthday, Mr. Holmes!!', family: [{ name: 'Mr. Holmes', relationship: 'husband' }] },
    { text: 'Matt Lennox-King. Turns 49 today.', family: [{ name: 'Matt Lennox-King', relationship: 'husband' }] },
    {
      text: "Ellie's party is at the same time as Matt's birthday ride. There will be a piñata and candy!",
      family: [{ name: 'Ellie', relationship: 'mom' }, { name: 'Matt', relationship: 'dad' }],
    },
    { text: 'Happy Birthday, Dan!!', family: [{ name: 'Dan', relationship: 'husband' }] },
  ];

  for (const c of cases) {
    const { family } = guardExtraction({ family: c.family }, c.text);
    assert.deepStrictEqual(family, [], `should fabricate no relationship from: "${c.text}"`);
  }
});

test('guardExtraction: legitimately STATED relationships still pass the grounding gate', () => {
  const wife = guardExtraction({ family: [{ name: 'Paola', relationship: 'wife' }] }, 'my wife Paola').family;
  const brother = guardExtraction({ family: [{ name: 'Sam', relationship: 'brother' }] }, 'her brother Sam').family;
  const mom = guardExtraction({ family: [{ name: 'Joyce', relationship: 'mom' }] }, 'Joyce, my mom, is visiting').family;

  assert.deepStrictEqual(wife, [{ name: 'Paola', relationship: 'wife', birthday: null }]);
  assert.deepStrictEqual(brother, [{ name: 'Sam', relationship: 'brother', birthday: null }]);
  assert.deepStrictEqual(mom, [{ name: 'Joyce', relationship: 'mom', birthday: null }]);
});

test('guardExtraction: a "Happy Birthday, <Name>" wish yields NO relationship (birthdays unchanged)', () => {
  // No explicit date in the wish → no birthday finding either; the key requirement is zero relationships.
  const noDate = guardExtraction(
    { family: [{ name: 'James', relationship: 'husband' }], birthdays: [{ person: 'James', date: 'today' }] },
    'Happy Birthday, James !!',
  );
  assert.deepStrictEqual(noDate.family, [], 'no fabricated relationship');
  assert.deepStrictEqual(noDate.birthdays, [], 'no date in text → no birthday finding');

  // With an explicit date present, the birthday-only finding is kept and carries NO relationship.
  const withDate = guardExtraction(
    { family: [{ name: 'James', relationship: 'husband' }], birthdays: [{ person: 'James', date: 'March 3' }] },
    'Happy Birthday, James — March 3 already!',
  );
  assert.deepStrictEqual(withDate.family, [], 'still no fabricated relationship');
  assert.strictEqual(withDate.birthdays.length, 1);
  assert.strictEqual(withDate.birthdays[0].person, 'James');
  assert.strictEqual(withDate.birthdays[0].date, 'March 3');
  assert.strictEqual('relationship' in withDate.birthdays[0], false, 'birthday finding carries no relationship');
});

// ---------------------------------------------------------------- self-guard (owner identity)
test('subjectIsOwner: matches the owner display name, first name, and owned handles', () => {
  const owner = { displayName: 'Ryan Holmes', handles: ['+1 (415) 555-0199', 'Ryan@Example.com'] };

  const fullName = subjectIsOwner('Ryan Holmes', owner);
  const firstName = subjectIsOwner('ryan', owner); // case-insensitive first-name match
  const phone = subjectIsOwner('4155550199', owner); // last-10 digits, punctuation-insensitive
  const email = subjectIsOwner('ryan@example.com', owner);

  assert.strictEqual(fullName, true);
  assert.strictEqual(firstName, true);
  assert.strictEqual(phone, true);
  assert.strictEqual(email, true);
});

test('subjectIsOwner: does NOT match a different person or when the owner is unknown', () => {
  const owner = { displayName: 'Ryan Holmes', handles: [] };

  const otherFull = subjectIsOwner('Ryan Smith', owner); // shares a first name but is a distinct person
  const otherName = subjectIsOwner('Sam', owner);
  const noOwner = subjectIsOwner('Ryan', { displayName: '', handles: [] });
  const nullOwner = subjectIsOwner('Ryan', null);

  assert.strictEqual(otherFull, false, 'a fully-named different person is not the owner');
  assert.strictEqual(otherName, false);
  assert.strictEqual(noOwner, false, 'unknown owner → inert');
  assert.strictEqual(nullOwner, false);
});

test('guardExtraction: DROPS a relationship whose subject is the account owner', () => {
  const owner = { displayName: 'Ryan Holmes', handles: [] };

  // A friend (contact) states an explicit kinship for "Ryan" — but Ryan is the USER, so it is not the
  // contact's relative. Grounding passes (the word "brother" is present); the self-guard drops it.
  const kinship = guardExtraction(
    { family: [{ name: 'Ryan', relationship: 'brother' }] },
    'Ryan is my brother',
    { isFromMe: 0, contactName: 'Noah Bloom', owner },
  );
  assert.deepStrictEqual(kinship.family, [], 'self-subject relationship dropped');

  // The concrete failure: a birthday wish addressed to the owner. Grounding already kills this (no
  // kinship word), and the self-guard is a second, independent gate.
  const wish = guardExtraction(
    { family: [{ name: 'Ryan', relationship: 'husband' }] },
    'Happy birthday Ryan, have a great one!',
    { isFromMe: 0, contactName: 'Noah Bloom', owner },
  );
  assert.deepStrictEqual(wish.family, [], 'no relationship for the owner');
});

test('guardExtraction: a stated relationship for a NON-owner still passes the self-guard', () => {
  const owner = { displayName: 'Ryan Holmes', handles: [] };
  // Sam is not the owner → the self-guard is inert and the (grounded) relationship survives.
  const { family } = guardExtraction(
    { family: [{ name: 'Sam', relationship: 'brother' }] },
    'her brother Sam called',
    { owner },
  );

  assert.strictEqual(family.length, 1);
  assert.strictEqual(family[0].name, 'Sam');
  assert.strictEqual(family[0].relationship, 'brother');
});

test('aggregate: threads the owner identity into the guard (self-subject dropped)', () => {
  const owner = { displayName: 'Ryan', handles: [] };
  const records = [
    {
      candidate: { id: '1', source: 'imessage', handle: '+15550001111', is_from_me: 0, text: 'Ryan is my brother' },
      model: 'apple-fm',
      ok: true,
      extraction: { family: [{ name: 'Ryan', relationship: 'brother' }], birthdays: [] },
    },
  ];

  const aggregated = aggregate(records, { owner });

  assert.deepStrictEqual(aggregated, {}, 'the only finding is the owner → nothing aggregated');
});

test('guardExtraction: keeps a family birthday only when the date is literally in the text', () => {
  const withDate = guardExtraction(
    { family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3' }] },
    'my wife Sarah, born March 3',
  ).family[0];
  const withoutDate = guardExtraction(
    { family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3' }] },
    'my wife Sarah is here',
  ).family[0];

  assert.strictEqual(withDate.birthday, 'March 3');
  assert.strictEqual(withoutDate.birthday, null); // date not in source → stripped, member kept
});

// ---------------------------------------------------------------- guardExtraction (kinship names)
test('guardExtraction: flags a bare kinship-word name as a placeholder, keeps a real named relative', () => {
  // A role word is still not a NAME, but it is no longer thrown away with the finding: the
  // relationship behind it is grounded and real, and the review card can now take the name from the
  // reviewer (it asks for one and refuses to be accepted without it). "Dad" goes for a different
  // reason — the text carries no dad/father word, so the grounding guard drops it.
  const text = "talked to mom today, and my daughter Sarah's recital was great";
  const { family } = guardExtraction(
    {
      family: [
        { name: 'mom', relationship: 'mother' }, // role word → kept, flagged
        { name: 'Dad', relationship: 'father' }, // ungrounded relationship → dropped
        { name: 'Sarah', relationship: 'daughter' }, // real name → kept
      ],
    },
    text,
  );

  assert.strictEqual(family.length, 2);
  assert.deepStrictEqual(family[0], {
    name: 'mom', relationship: 'mother', birthday: null, namePlaceholder: true,
  });
  assert.deepStrictEqual(family[1], { name: 'Sarah', relationship: 'daughter', birthday: null });
  assert.strictEqual('namePlaceholder' in family[1], false, 'a real name carries no flag');
});

// ---------------------------------------------------------------- guardExtraction (partner dropped)
test('guardExtraction: drops "partner" (business-vs-spouse is unresolvable), even when named', () => {
  // "partner" is intentionally NOT in FAMILY_REL — a named business partner reads the same as a life
  // partner, so we discard the finding entirely rather than guess (and we never map it to spouse).
  const nameless = guardExtraction({ family: [{ relationship: 'partner' }] }, 'my partner is coming').family;
  const named = guardExtraction(
    { family: [{ name: 'Alex', relationship: 'partner' }] },
    'my partner Alex is coming',
  ).family;
  const business = guardExtraction(
    { family: [{ name: 'Ravi', relationship: 'partner' }] },
    'my business partner Ravi closed the deal',
  ).family;
  const lifePartner = guardExtraction(
    { family: [{ name: 'Jordan', relationship: 'life partner' }] },
    'my life partner Jordan and I',
  ).family;

  assert.deepStrictEqual(nameless, []);
  assert.deepStrictEqual(named, []);
  assert.deepStrictEqual(business, []);
  assert.deepStrictEqual(lifePartner, []);
});

test('guardExtraction: keeps spouse-type relationships (wife/husband/spouse) with a name', () => {
  const wife = guardExtraction(
    { family: [{ name: 'Paola', relationship: 'wife' }] },
    'my wife Paola is coming',
  ).family;
  const husband = guardExtraction(
    { family: [{ name: 'Sam', relationship: 'husband' }] },
    'my husband Sam is coming',
  ).family;
  const spouse = guardExtraction(
    { family: [{ name: 'Riley', relationship: 'spouse' }] },
    'my spouse Riley is coming',
  ).family;

  assert.deepStrictEqual(wife, [{ name: 'Paola', relationship: 'wife', birthday: null }]);
  assert.deepStrictEqual(husband, [{ name: 'Sam', relationship: 'husband', birthday: null }]);
  assert.deepStrictEqual(spouse, [{ name: 'Riley', relationship: 'spouse', birthday: null }]);
});

// ---------------------------------------------------------------- guardExtraction (birthdays)
test('guardExtraction: keeps a birthday whose date is present in the source', () => {
  const text = "Sarah's birthday is March 3";
  const { birthdays } = guardExtraction({ birthdays: [{ person: 'Sarah', date: 'March 3' }] }, text);

  assert.strictEqual(birthdays.length, 1);
  assert.strictEqual(birthdays[0].person, 'Sarah');
  assert.strictEqual(birthdays[0].date, 'March 3');
});

test('guardExtraction: drops a birthday whose date is NOT in the source (few-shot leakage)', () => {
  const text = 'thinking of you';
  const { birthdays } = guardExtraction({ birthdays: [{ person: 'Sarah', date: 'March 3' }] }, text);

  assert.deepStrictEqual(birthdays, []);
});

// ---------------------------------------------------------------- guardExtraction (end-to-end)
test('guardExtraction: realistic message keeps named relatives, flags role words, drops partner', () => {
  const text = "Dinner with mom and my sister Kate on Aug 22, then my partner Ravi joined for drinks";
  const { family } = guardExtraction(
    {
      family: [
        { name: 'mom', relationship: 'mother' }, // role word standing in for a name → flagged
        { name: 'Kate', relationship: 'sister', birthday: 'Aug 22' }, // real name, date in text → kept
        { name: 'Ravi', relationship: 'partner' }, // "partner" → dropped entirely
      ],
    },
    text,
  );

  assert.strictEqual(family.length, 2);
  assert.deepStrictEqual(family[0], {
    name: 'mom', relationship: 'mother', birthday: null, namePlaceholder: true,
  });
  assert.deepStrictEqual(family[1], { name: 'Kate', relationship: 'sister', birthday: 'August 22' });
});

test('guardExtraction: realistic message drops a life partner but keeps a named child', () => {
  const text = 'my life partner Jordan and our son Leo are visiting; Leo was born 12/25';
  const { family } = guardExtraction(
    {
      family: [
        { name: 'Jordan', relationship: 'partner' }, // "partner" → dropped
        { name: 'Leo', relationship: 'son', birthday: '12/25' },
      ],
    },
    text,
  );

  assert.strictEqual(family.length, 1);
  assert.deepStrictEqual(family[0], { name: 'Leo', relationship: 'son', birthday: 'December 25' });
});

// ---------------------------------------------------------------- never trust raw model output
test('guardExtraction: tolerates null / garbage model output (returns empty, never throws)', () => {
  const empty = { family: [], birthdays: [], ownerBirthdays: [] };
  assert.deepStrictEqual(guardExtraction(null, 'text'), empty);
  assert.deepStrictEqual(guardExtraction({ family: 'not-an-array' }, 'text'), empty);
  assert.deepStrictEqual(
    guardExtraction({ family: [null, 42, 'x'], birthdays: [null] }, 'text'),
    empty,
  );
});

// ---------------------------------------------------------------- sender-aware attribution (#2)
test('governingPossessive: classifies the possessive that governs the relationship word', () => {
  assert.strictEqual(governingPossessive('my wife Paola', 'wife', 'Paola').kind, 'first');
  assert.strictEqual(governingPossessive('our son Leo', 'son', 'Leo').kind, 'first');
  assert.strictEqual(governingPossessive('your daughter Mia', 'daughter', 'Mia').kind, 'second');
  assert.strictEqual(governingPossessive('her sister Kate', 'sister', 'Kate').kind, 'third-other');

  const named = governingPossessive("Louise's husband Rob", 'husband', 'Rob');
  assert.strictEqual(named.kind, 'third-named');
  assert.strictEqual(named.possessor, 'louise');

  assert.strictEqual(governingPossessive('wife Paola is here', 'wife', 'Paola').kind, 'unmarked');
});

test('familyOwner: first-person "my wife" belongs to whoever SENT the message', () => {
  const base = { text: 'my wife Paola', name: 'Paola', relationship: 'wife' };

  // Sent BY the user (is_from_me=1): "my wife" is the USER's relative → NOT the contact's.
  assert.strictEqual(familyOwner({ ...base, isFromMe: 1 }), 'self');
  // Sent BY the contact (is_from_me=0): "my wife" is the contact's relative.
  assert.strictEqual(familyOwner({ ...base, isFromMe: 0 }), 'contact');
});

test('familyOwner: second-person "your daughter" belongs to the addressee', () => {
  const base = { text: 'your daughter Mia', name: 'Mia', relationship: 'daughter' };

  // User → contact: "your daughter" is the CONTACT's relative.
  assert.strictEqual(familyOwner({ ...base, isFromMe: 1 }), 'contact');
  // Contact → user: "your daughter" is the USER's relative.
  assert.strictEqual(familyOwner({ ...base, isFromMe: 0 }), 'self');
});

test('familyOwner: third-person named attaches to the named contact, drops a different third party', () => {
  const rob = { text: "Louise's husband Rob", name: 'Rob', relationship: 'husband', isFromMe: 1 };
  assert.strictEqual(familyOwner({ ...rob, contactName: 'Louise Smith' }), 'contact');
  assert.strictEqual(familyOwner({ ...rob, contactName: 'Someone Else' }), 'other');
  assert.strictEqual(familyOwner({ ...rob }), 'contact'); // no contact name to compare → best-effort keep
});

test('birthdayOwner: the author\'s own birthday ("them") is not the contact\'s when sent by the user', () => {
  assert.strictEqual(birthdayOwner({ person: 'them', isFromMe: 1 }), 'self');
  assert.strictEqual(birthdayOwner({ person: 'them', isFromMe: 0 }), 'contact');
  assert.strictEqual(birthdayOwner({ person: 'Sarah', isFromMe: 1 }), 'contact'); // named → attach
});

// ---------------------------------------------------------------- birthday attribution matrix
test('birthdayPossessive: anchors on the birthday cue NEAREST the date being attributed', () => {
  // Two "birthday"s about two different people. Anchored on the first, this message reads unmarked
  // ("was a cheater birthday"); anchored next to December 30 it reads first-person ("My actual
  // birthday is December 30") — which is the one that says whose December 30 it is.
  assert.strictEqual(birthdayPossessive(OUTBOUND_BANGER_BIRTHDAY).kind, 'unmarked');
  assert.strictEqual(birthdayPossessive(OUTBOUND_BANGER_BIRTHDAY, '12-30').kind, 'first');
  assert.strictEqual(birthdayPossessive(OUTBOUND_CHEATER_BIRTHDAY, '12-30').kind, 'first');

  const named = birthdayPossessive("Louise's birthday is March 3", '3-3');
  assert.strictEqual(named.kind, 'third-named');
  assert.strictEqual(named.possessor, 'louise');

  assert.strictEqual(birthdayPossessive('nothing about dates here', '3-3').kind, 'unmarked');
  assert.strictEqual(birthdayPossessive('', '3-3').kind, 'unmarked');
});

test('birthdayOwner: first person belongs to the SENDER (the December 30 bug, both directions)', () => {
  const base = { text: OUTBOUND_CHEATER_BIRTHDAY, person: 'cheater', md: '12-30', contactName: 'Jeff Rosenthal', owner: OWNER };

  // The user wrote it → their own birthday, NOT Jeff's.
  assert.strictEqual(birthdayOwner({ ...base, isFromMe: 1 }), 'self');
  // The same words from the contact → the contact's birthday.
  assert.strictEqual(birthdayOwner({ ...base, isFromMe: 0 }), 'contact');
});

test('birthdayOwner: second person belongs to the ADDRESSEE (both directions)', () => {
  const base = { text: 'your birthday is March 3, right?', person: 'you', md: '3-3', contactName: 'Sarah Lee', owner: OWNER };

  assert.strictEqual(birthdayOwner({ ...base, isFromMe: 1 }), 'contact'); // user → contact
  assert.strictEqual(birthdayOwner({ ...base, isFromMe: 0 }), 'self'); // contact → user
});

test('birthdayOwner: third-person named resolves to the contact, the owner, or nobody', () => {
  const at = (contactName, isFromMe) => birthdayOwner({
    text: "Louise's birthday is March 3", person: '', md: '3-3', isFromMe, contactName, owner: OWNER,
  });
  assert.strictEqual(at('Louise Smith', 0), 'contact'); // the possessor IS the contact
  assert.strictEqual(at('Louise Smith', 1), 'contact');
  assert.strictEqual(at('Someone Else', 0), 'other'); // a third party → nowhere honest to put it
  assert.strictEqual(at('Someone Else', 1), 'other');
  assert.strictEqual(at(null, 0), 'contact'); // no name to compare → best-effort, as familyOwner does

  // "Ryan's Birthday (Dec 30th)" from a friend — the possessor is the OWNER, so it is the user's.
  assert.strictEqual(birthdayOwner({
    text: 'sorting out NYE as well as Ryan’s Birthday (Dec 30th)',
    person: '',
    md: '12-30',
    isFromMe: 0,
    contactName: 'Stephanie Koo',
    owner: OWNER,
  }), 'self');
});

test('birthdayOwner: third-person "his/her" is nobody on this thread', () => {
  const base = { text: 'Matt’s having his birthday dinner on Feb 22nd', person: '', md: '2-22', contactName: 'Lindsay Mackay', owner: OWNER };
  assert.strictEqual(birthdayOwner({ ...base, isFromMe: 0 }), 'other');
  assert.strictEqual(birthdayOwner({ ...base, isFromMe: 1 }), 'other');
});

test('birthdayOwner: a subject naming somebody who is NOT the contact never lands on their card', () => {
  // "Fraser's 1st bday … June 14", sent by Fraser's dad. Writing June 14 as DAD's birthday is the
  // failure; the possessive here is unmarked (the cue nearest the date is "born"), so it is the
  // SUBJECT that has to catch it.
  const text = 'Hey Ry, hope you’re having a good long weekend. Fraser’s 1st bday, space theme since '
    + 'he was born during a planetary parade. June 14 at Charleson Park';
  assert.strictEqual(birthdayOwner({
    text, person: 'Fraser', md: '6-14', isFromMe: 0, contactName: 'Daniel Dubois', owner: OWNER,
  }), 'other');

  // The same shape when the subject IS the contact stays on their card.
  assert.strictEqual(birthdayOwner({
    text: 'Happy birthday Daniel! June 14 already', person: 'Daniel', md: '6-14', isFromMe: 1, contactName: 'Daniel Dubois', owner: OWNER,
  }), 'contact');

  // An unresolved contact keeps the thread attachment rather than guessing.
  assert.strictEqual(birthdayOwner({
    text: 'celebrating Bob’s birthday March 3', person: 'Bob', md: '3-3', isFromMe: 0, contactName: null, owner: OWNER,
  }), 'contact');
});

test('birthdayOwner: the OWNER named as the subject is the owner\'s birthday, whoever typed it', () => {
  // The subject the model returned ("Ryan") is not even in this message; it is the owner's name.
  assert.strictEqual(birthdayOwner({
    text: OUTBOUND_BANGER_BIRTHDAY, person: 'Ryan', md: '12-30', isFromMe: 1, contactName: 'Matt Switzer', owner: OWNER,
  }), 'self');
  assert.strictEqual(birthdayOwner({
    text: 'Happy birthday Ryan — December 30 already!', person: 'Ryan Holmes', md: '12-30', isFromMe: 0, contactName: 'Matt Switzer', owner: OWNER,
  }), 'self');
});

test('birthdayOwner: with nothing marked, the model\'s own subject word decides', () => {
  const unmarked = { text: 'Happy birthday!! March 3 🎉', md: '3-3', contactName: 'Sarah Lee', owner: OWNER };
  assert.strictEqual(birthdayOwner({ ...unmarked, person: 'them', isFromMe: 1 }), 'self');
  assert.strictEqual(birthdayOwner({ ...unmarked, person: 'them', isFromMe: 0 }), 'contact');
  assert.strictEqual(birthdayOwner({ ...unmarked, person: 'you', isFromMe: 1 }), 'contact');
  assert.strictEqual(birthdayOwner({ ...unmarked, person: 'you', isFromMe: 0 }), 'self');
  assert.strictEqual(birthdayOwner({ ...unmarked, person: 'Sarah', isFromMe: 0 }), 'contact');
});

// ---------------------------------------------------------------- non-name birthday subjects
test('nameWrittenAsNameInText: a name is present AND capitalised; a common noun is neither', () => {
  // "cheater" is in the message, but only ever in lower case, in a conventionally-cased message.
  assert.strictEqual(nameWrittenAsNameInText('cheater', OUTBOUND_CHEATER_BIRTHDAY), false);
  // A name the message never contained at all.
  assert.strictEqual(nameWrittenAsNameInText('Ryan', OUTBOUND_BANGER_BIRTHDAY), false);
  // Real names, however uncommon, are written with a capital.
  assert.strictEqual(nameWrittenAsNameInText('Matt', OUTBOUND_BANGER_BIRTHDAY), true);
  assert.strictEqual(nameWrittenAsNameInText('Shahram', 'Jan 1st is Shahrams birthday'), true);
  assert.strictEqual(nameWrittenAsNameInText('Nkechi', 'Nkechi’s birthday is March 3'), true);
  // An ALL-LOWERCASE message can't be judged on casing, so presence alone decides.
  assert.strictEqual(nameWrittenAsNameInText('jane', 'my sister jane turns 30 on march 3'), true);
  // Substrings never count as presence.
  assert.strictEqual(nameWrittenAsNameInText('Kate', 'skateboarding on March 3'), false);
});

test('birthdaySubjectName: rejects a common noun, an ungrounded name, and the owner\'s own name', () => {
  assert.strictEqual(birthdaySubjectName('cheater', { text: OUTBOUND_CHEATER_BIRTHDAY }), null);
  assert.strictEqual(birthdaySubjectName('Ryan', { text: OUTBOUND_BANGER_BIRTHDAY }), null);
  assert.strictEqual(birthdaySubjectName('Ryan', { text: 'Happy birthday Ryan!', owner: OWNER }), null);
  // Legitimate uncommon names are untouched, and the checks are opt-in: with no text and no owner the
  // original (weaker) behaviour is preserved for callers that have neither.
  assert.strictEqual(birthdaySubjectName('Nkechi', { text: 'Nkechi’s birthday is March 3' }), 'Nkechi');
  assert.strictEqual(birthdaySubjectName('Ryan'), 'Ryan');
});

// ---------------------------------------------------------------- owner-targeted birthdays
test('guardExtraction: an outbound first-person birthday is the OWNER\'s, not the recipient\'s', () => {
  const guarded = guardExtraction(
    { birthdays: [{ person: 'cheater', date: 'December 30' }] },
    OUTBOUND_CHEATER_BIRTHDAY,
    { isFromMe: 1, contactName: 'Jeff Rosenthal', contactHandle: '+12145364007', owner: OWNER },
  );

  assert.deepStrictEqual(guarded.birthdays, [], 'never the recipient’s birthday');
  assert.strictEqual(guarded.ownerBirthdays.length, 1);
  assert.strictEqual(guarded.ownerBirthdays[0].date, 'December 30');
  assert.strictEqual(guarded.ownerBirthdays[0].md, '12-30');
  assert.strictEqual(guarded.ownerBirthdays[0].person, '', 'the noisy subject word is dropped');
});

test('guardExtraction: an INBOUND first-person birthday stays the contact\'s', () => {
  const guarded = guardExtraction(
    { birthdays: [{ person: 'them', date: 'March 3' }] },
    'btw my birthday is March 3 if you’re around',
    { isFromMe: 0, contactName: 'Sarah Lee', owner: OWNER },
  );

  assert.strictEqual(guarded.ownerBirthdays.length, 0);
  assert.strictEqual(guarded.birthdays.length, 1);
  assert.strictEqual(guarded.birthdays[0].date, 'March 3');
});

test('guardExtraction: a self-attributed DATE with no birthday language is not an owner birthday', () => {
  // Routing a date onto the user's own card asserts "this is your birthday", so it needs the words.
  const guarded = guardExtraction(
    { birthdays: [{ person: 'them', date: 'December 30' }] },
    'I land December 30, see you then',
    { isFromMe: 1, contactName: 'Jeff Rosenthal', owner: OWNER },
  );

  assert.deepStrictEqual(guarded.birthdays, []);
  assert.deepStrictEqual(guarded.ownerBirthdays, []);
});

test('aggregate: the same owner birthday said in two threads is ONE finding on the You card', () => {
  const records = [
    {
      candidate: { id: '1', source: 'imessage', handle: '+12145364007', is_from_me: 1, text: OUTBOUND_CHEATER_BIRTHDAY },
      model: 'apple-fm',
      ok: true,
      extraction: { birthdays: [{ person: 'cheater', date: 'December 30' }] },
    },
    {
      candidate: { id: '2', source: 'imessage', handle: '+16047265908', is_from_me: 1, text: OUTBOUND_BANGER_BIRTHDAY },
      model: 'apple-fm',
      ok: true,
      extraction: { birthdays: [{ person: 'Ryan', date: 'December 30' }] },
    },
  ];
  const names = { '+12145364007': 'Jeff Rosenthal', '+16047265908': 'Matt Switzer' };

  const aggregated = aggregate(records, { resolveName: (h) => names[h] || null, owner: OWNER });

  assert.deepStrictEqual(Object.keys(aggregated), ['me/unknown'], 'neither friend gets a birthday');
  const owned = aggregated['me/unknown'].birthdays;
  assert.strictEqual(owned.length, 1, 'both messages fold into one December 30 finding');
  assert.strictEqual(owned[0].date, 'December 30');
  assert.strictEqual(owned[0].ownerBirthday, true);
  assert.strictEqual(owned[0].sources.length, 2, 'and carry both messages as evidence');
});

test('aggregate: an owner birthday needs a You card — with no owner profile it is dropped', () => {
  const records = [{
    candidate: { id: '1', source: 'imessage', handle: '+12145364007', is_from_me: 1, text: OUTBOUND_CHEATER_BIRTHDAY },
    model: 'apple-fm',
    ok: true,
    extraction: { birthdays: [{ person: 'cheater', date: 'December 30' }] },
  }];

  assert.deepStrictEqual(aggregate(records, { owner: null }), {});
  assert.deepStrictEqual(aggregate(records, { owner: { displayName: '', handles: [] } }), {});
});

test('aggregate: a note-to-self keeps its owner birthday in its own bucket (no second You card)', () => {
  const records = [{
    candidate: { id: '1', source: 'imessage', handle: '+14155550199', is_from_me: 1, text: OUTBOUND_CHEATER_BIRTHDAY },
    model: 'apple-fm',
    ok: true,
    extraction: { birthdays: [{ person: 'cheater', date: 'December 30' }] },
  }];

  const aggregated = aggregate(records, { owner: OWNER });

  assert.deepStrictEqual(Object.keys(aggregated), ['+14155550199'], 'the owner’s own thread IS the You card');
  assert.strictEqual(aggregated['+14155550199'].birthdays[0].ownerBirthday, true);
});

test('guardExtraction (enforced): is_from_me "my wife Paola" is NOT attached to the contact', () => {
  const text = 'my wife Paola is amazing';
  const { family } = guardExtraction(
    { family: [{ name: 'Paola', relationship: 'wife' }] },
    text,
    { isFromMe: 1 }, // the USER sent this to the contact
  );

  assert.deepStrictEqual(family, [], 'the user\'s own wife must not pollute the contact');
});

test('guardExtraction (enforced): the contact\'s own "my wife Paola" IS attached to the contact', () => {
  const text = 'my wife Paola is amazing';
  const { family } = guardExtraction(
    { family: [{ name: 'Paola', relationship: 'wife' }] },
    text,
    { isFromMe: 0 }, // the CONTACT sent this
  );

  assert.strictEqual(family.length, 1);
  assert.deepStrictEqual(family[0], { name: 'Paola', relationship: 'wife', birthday: null });
});

test('guardExtraction (enforced): third-person mention attaches to the named person', () => {
  const text = "your daughter Mia turns 5"; // user → contact "Louise": Mia is the contact's daughter
  const { family } = guardExtraction(
    { family: [{ name: 'Mia', relationship: 'daughter' }] },
    text,
    { isFromMe: 1, contactName: 'Louise' },
  );

  assert.strictEqual(family.length, 1);
  assert.deepStrictEqual(family[0], { name: 'Mia', relationship: 'daughter', birthday: null });
});

test('guardExtraction: with no sender context, attribution is skipped (back-compat)', () => {
  // The teaser/legacy callers pass no isFromMe → everything guard-valid is kept (prior behavior).
  const { family } = guardExtraction({ family: [{ name: 'Paola', relationship: 'wife' }] }, 'my wife Paola');

  assert.strictEqual(family.length, 1);
});

test('aggregate (enforced): the Louise/Paola bug — "my wife Paola" the USER sent is not on Louise', () => {
  // The reported bug: the user texts Louise "my wife Paola…" and Paola became Louise's wife.
  const records = [
    {
      candidate: { id: '1', source: 'imessage', handle: '+15551112222', is_from_me: 1, text: 'my wife Paola says hi to you Louise' },
      model: 'apple-fm',
      extraction: { family: [{ name: 'Paola', relationship: 'wife' }] },
    },
  ];

  const out = aggregate(records, { resolveName: () => 'Louise' });

  assert.deepStrictEqual(out, {}, 'the user\'s wife Paola must not be attributed to Louise');
});

// ---------------------------------------------------------------- aggregation
test('aggregate: groups guarded findings per handle with model tags, source tags, and snippets', () => {
  const records = [
    {
      candidate: { id: '1', source: 'imessage', handle: '+15551112222', date: '2021-01-01', is_from_me: 0, text: 'my wife Sarah, born March 3' },
      model: 'apple-fm',
      extraction: { family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3' }] },
    },
    {
      // Same fact, second model, WhatsApp source → merges into one slot, unions models + sources.
      // Both are is_from_me:0 (sent BY the contact), so "my wife Sarah" correctly attaches to them.
      candidate: { id: '99', source: 'whatsapp', handle: '+15551112222', date: '2021-02-02', is_from_me: 0, text: 'my wife Sarah is the best' },
      model: 'mlx',
      extraction: { family: [{ name: 'Sarah', relationship: 'wife' }] },
    },
  ];

  const out = aggregate(records);
  const contact = out['+15551112222'];

  assert.ok(contact, 'handle grouped');
  assert.strictEqual(contact.family.length, 1);
  const fam = contact.family[0];
  assert.strictEqual(fam.name, 'Sarah');
  assert.strictEqual(fam.relationship, 'wife');
  assert.strictEqual(fam.birthday, 'March 3'); // filled from the record that carried a valid date
  assert.deepStrictEqual(fam.models, ['apple-fm', 'mlx']); // sorted union
  assert.deepStrictEqual(fam.sources.map((s) => s.source), ['imessage', 'whatsapp']);
  assert.deepStrictEqual(fam.sources.map((s) => s.id), ['1', '99']);
});

test('aggregate: carries the FULL message text on each source (untruncated), alongside the snippet', () => {
  // A message longer than the 240-char snippet cap, so we can prove `text` is the whole thing while
  // `snippet` is the short form the list used to rely on.
  const longText = `my wife Sarah is coming over. ${'details '.repeat(60)}see you soon`;
  assert.ok(longText.length > 240, 'fixture must exceed the snippet cap to be meaningful');

  const records = [
    {
      candidate: { id: '1', source: 'imessage', handle: '+15550001111', date: '2021-01-01', is_from_me: 0, text: longText },
      model: 'apple-fm',
      extraction: { family: [{ name: 'Sarah', relationship: 'wife' }] },
    },
  ];

  const out = aggregate(records);
  const source = out['+15550001111'].family[0].sources[0];

  assert.strictEqual(source.text, longText); // full, untruncated
  assert.ok(source.snippet.length <= 240 && source.snippet.endsWith('...'), 'snippet stays capped');
  assert.notStrictEqual(source.text, source.snippet);
});

test('aggregate: skips failed model runs (ok:false) and contacts with no guarded findings', () => {
  const records = [
    {
      candidate: { id: '1', source: 'imessage', handle: '+1', text: 'Happy birthday!' },
      model: 'apple-fm',
      ok: false, // failed run → ignored entirely
      extraction: { family: [{ name: 'Ghost', relationship: 'wife' }] },
    },
    {
      candidate: { id: '2', source: 'imessage', handle: '+2', text: 'Happy birthday!' },
      model: 'apple-fm',
      extraction: { family: [{ name: 'Ghost', relationship: 'wife' }] }, // name not in text → dropped
    },
  ];

  const out = aggregate(records);

  assert.deepStrictEqual(out, {}, 'no surviving findings → no contacts');
});
