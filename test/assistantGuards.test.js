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
  isGenericRoleName,
  nameOk,
  relOk,
  partnerIsSpousal,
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

// ---------------------------------------------------------------- guardExtraction (partner)
test('partnerIsSpousal: only unambiguous spousal/romantic markers count', () => {
  assert.strictEqual(partnerIsSpousal('my life partner Alex'), true);
  assert.strictEqual(partnerIsSpousal('I married my partner Alex last year'), true);
  assert.strictEqual(partnerIsSpousal('my wife and my partner Alex'), true); // co-occurring "wife"
  assert.strictEqual(partnerIsSpousal("we're engaged to be married"), true);
  assert.strictEqual(partnerIsSpousal('my fiancée Alex'), true);
  assert.strictEqual(partnerIsSpousal('my partner Alex'), false); // too ambiguous
  assert.strictEqual(partnerIsSpousal('my business partner Alex'), false);
  assert.strictEqual(partnerIsSpousal('Alex, our partner at the firm'), false);
});

test('guardExtraction: drops "partner" by default — "my partner", bare, and business senses', () => {
  const cases = [
    'my partner Alex is coming',
    'chatting with Alex, our partner',
    'my business partner Alex closed the deal',
    'Alex is a co-founder and partner at the firm',
  ];
  for (const text of cases) {
    const { family } = guardExtraction({ family: [{ name: 'Alex', relationship: 'partner' }] }, text);
    assert.deepStrictEqual(family, [], `"${text}" → partner should be dropped`);
  }
});

test('guardExtraction: keeps "partner" only with an unambiguous spousal marker', () => {
  const lifePartner = guardExtraction(
    { family: [{ name: 'Alex', relationship: 'partner' }] },
    'my life partner Alex and I',
  ).family;
  const marriedPartner = guardExtraction(
    { family: [{ name: 'Alex', relationship: 'partner' }] },
    'I married my partner Alex last spring',
  ).family;

  assert.deepStrictEqual(lifePartner, [{ name: 'Alex', relationship: 'partner', birthday: null }]);
  assert.deepStrictEqual(marriedPartner, [{ name: 'Alex', relationship: 'partner', birthday: null }]);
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
test('guardExtraction: realistic message keeps named relatives, drops role words + business partner', () => {
  const text = "Dinner with mom and my sister Kate on Aug 22, then my business partner Ravi joined for drinks";
  const { family } = guardExtraction(
    {
      family: [
        { name: 'mom', relationship: 'mother' }, // bare role word → dropped
        { name: 'Kate', relationship: 'sister', birthday: 'Aug 22' }, // real name, date in text → kept
        { name: 'Ravi', relationship: 'partner' }, // business partner context → dropped
      ],
    },
    text,
  );

  assert.strictEqual(family.length, 1);
  assert.deepStrictEqual(family[0], { name: 'Kate', relationship: 'sister', birthday: 'August 22' });
});

test('guardExtraction: realistic message keeps a life partner and a named child', () => {
  const text = 'my life partner Jordan and our son Leo are visiting; Leo was born 12/25';
  const { family } = guardExtraction(
    {
      family: [
        { name: 'Jordan', relationship: 'partner' }, // "life partner" → kept
        { name: 'Leo', relationship: 'son', birthday: '12/25' },
      ],
    },
    text,
  );

  assert.strictEqual(family.length, 2);
  assert.deepStrictEqual(family[0], { name: 'Jordan', relationship: 'partner', birthday: null });
  assert.deepStrictEqual(family[1], { name: 'Leo', relationship: 'son', birthday: 'December 25' });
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
      candidate: { id: '99', source: 'whatsapp', handle: '+15551112222', date: '2021-02-02', is_from_me: 1, text: 'my wife Sarah is the best' },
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
