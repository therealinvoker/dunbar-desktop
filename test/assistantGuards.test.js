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
  nameOk,
  relOk,
  relationshipStatedInText,
  subjectIsOwner,
  governingPossessive,
  familyOwner,
  birthdayOwner,
  guardExtraction,
  aggregate,
  FAMILY_REL,
  KINSHIP_ROLE_STOP,
} = require('../lib/assistantGuards');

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

test('KINSHIP_ROLE_STOP: is a superset of FAMILY_REL plus colloquial variants', () => {
  for (const rel of FAMILY_REL) {
    assert.strictEqual(KINSHIP_ROLE_STOP.has(rel), true, `${rel} should be in the stop-set`);
  }
  for (const extra of ['mommy', 'daddy', 'bro', 'sis', 'auntie', 'stepmom', 'mother-in-law']) {
    assert.strictEqual(KINSHIP_ROLE_STOP.has(extra), true, `${extra} should be in the stop-set`);
  }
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
test('guardExtraction: drops a bare kinship-word name, keeps a real named relative', () => {
  const text = "talked to mom today, and my daughter Sarah's recital was great";
  const { family } = guardExtraction(
    {
      family: [
        { name: 'mom', relationship: 'mother' }, // bare role word → dropped
        { name: 'Dad', relationship: 'father' }, // bare role word → dropped
        { name: 'Sarah', relationship: 'daughter' }, // real name → kept
      ],
    },
    text,
  );

  assert.strictEqual(family.length, 1);
  assert.deepStrictEqual(family[0], { name: 'Sarah', relationship: 'daughter', birthday: null });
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
test('guardExtraction: realistic message keeps named relatives, drops bare role words + partner', () => {
  const text = "Dinner with mom and my sister Kate on Aug 22, then my partner Ravi joined for drinks";
  const { family } = guardExtraction(
    {
      family: [
        { name: 'mom', relationship: 'mother' }, // bare role word (no given name) → dropped
        { name: 'Kate', relationship: 'sister', birthday: 'Aug 22' }, // real name, date in text → kept
        { name: 'Ravi', relationship: 'partner' }, // "partner" → dropped entirely
      ],
    },
    text,
  );

  assert.strictEqual(family.length, 1);
  assert.deepStrictEqual(family[0], { name: 'Kate', relationship: 'sister', birthday: 'August 22' });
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
  assert.deepStrictEqual(guardExtraction(null, 'text'), { family: [], birthdays: [] });
  assert.deepStrictEqual(guardExtraction({ family: 'not-an-array' }, 'text'), { family: [], birthdays: [] });
  assert.deepStrictEqual(
    guardExtraction({ family: [null, 42, 'x'], birthdays: [null] }, 'text'),
    { family: [], birthdays: [] },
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
