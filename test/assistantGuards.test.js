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
  nameOk,
  relOk,
  guardExtraction,
  aggregate,
  FAMILY_REL,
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
