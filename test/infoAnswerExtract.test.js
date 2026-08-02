'use strict';

// Unit tests for lib/infoAnswerExtract.js — the pure info-answer extractor for the four requestable
// InfoFields. The on-device model is PRIMARY for the fuzzy fields (mailing_address, birthday), accepted
// only when GROUNDED in the reply text; the deterministic parser (with broad international postal-code
// recognition) is the no-LLM fallback; email/phone stay format-validated. A human confirms before apply.

const test = require('node:test');
const assert = require('node:assert');

const {
  extractEmail,
  extractPhone,
  extractBirthday,
  extractMailingAddress,
  extractInfoAnswers,
} = require('../lib/infoAnswerExtract');

test('extractEmail: pulls a valid email, lowercased; rejects junk', () => {
  assert.strictEqual(extractEmail('reach me at Foo.Bar+x@Sub.Example.com anytime'), 'foo.bar+x@sub.example.com');
  assert.strictEqual(extractEmail('no email here'), null);
  assert.strictEqual(extractEmail('not@a'), null);
});

test('extractPhone: normalizes to +digits with a country code, else national digits', () => {
  assert.strictEqual(extractPhone('call +1 (415) 555-0100'), '+14155550100');
  assert.strictEqual(extractPhone('4155550100'), '4155550100');
  assert.strictEqual(extractPhone('1 415 555 0100'), '+14155550100');
  assert.strictEqual(extractPhone('too short 12345'), null);
});

test('extractBirthday: reuses parseDate; attaches a year when present; no cue required', () => {
  assert.deepStrictEqual(extractBirthday('March 3'), { month: 3, day: 3 });
  assert.deepStrictEqual(extractBirthday('my birthday is 3/3/1990'), { month: 3, day: 3, year: 1990 });
  assert.strictEqual(extractBirthday('no date at all'), null);
});

// ---------------------------------------------------------------- no-LLM fallback (deterministic parser)
test('extractMailingAddress (fallback): grabs a street-number line / ZIP; null on none', () => {
  const single = extractMailingAddress('123 Main St, Springfield IL 62704');
  const multiline = extractMailingAddress('Here you go:\n42 Elm Avenue\nPortland, OR 97205');
  const none = extractMailingAddress('thanks so much!');

  assert.match(single, /123 Main St/);
  assert.match(multiline, /42 Elm Avenue/);
  assert.match(multiline, /97205/);
  assert.strictEqual(none, null);
});

test('extractMailingAddress (fallback): accepts an alphanumeric street number + Canadian postal code (regression)', () => {
  // The live-run failure: a Whistler reply whose street number carries a unit letter ("8999B") and
  // whose postal code is Canadian ("V8E 0G6").
  const withPreamble = extractMailingAddress("My address is 8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
  const bare = extractMailingAddress("8999B Trudy's Lndg, Whistler, BC, V8E 0G6");

  // The preamble ("My address is ") is trimmed off — we anchor at the street number.
  assert.strictEqual(withPreamble, "8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
  assert.strictEqual(bare, "8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
});

test('extractMailingAddress (fallback): recognizes UK and numeric-5 (non-US) postal formats', () => {
  const uk = extractMailingAddress('221B Baker Street, London NW1 6XE');
  const numeric5 = extractMailingAddress('Berlin, 10115'); // bare city/postal line, no street number

  assert.match(uk, /221B Baker Street/);
  assert.match(uk, /NW1 6XE/);
  assert.match(numeric5, /10115/); // the 5-digit run is treated as a postal code in an address-ish line
});

test('extractMailingAddress (fallback): does NOT treat a chatty numeric run as an address', () => {
  // A bare 5-digit number with no address-ish context (no comma, not beside letters) is not an address.
  assert.strictEqual(extractMailingAddress('sounds good, talk soon'), null);
});

// ---------------------------------------------------------------- FM-primary + grounding
test('extractInfoAnswers: limits to requested fields and validates each', () => {
  const text = 'birthday March 3, email jane@doe.com, 123 Main St, Austin TX 78701, phone 512-555-0101';

  const { answers, fields } = extractInfoAnswers(text, ['birthday', 'email']);

  assert.deepStrictEqual(answers.birthday, { month: 3, day: 3 });
  assert.strictEqual(answers.email, 'jane@doe.com');
  assert.ok(!('phone' in answers)); // not requested
  assert.ok(!('mailing_address' in answers));
  assert.deepStrictEqual(fields.sort(), ['birthday', 'email']);
});

test('extractInfoAnswers: a model email guess is format-validated (hallucination dropped), phone accepted', () => {
  const model = { email: 'not-an-email', phone: '+1 (206) 555-0199' };

  const { answers, dropped } = extractInfoAnswers('no contact info in this reply', ['email', 'phone'], model);

  assert.ok(!('email' in answers)); // model email failed format validation → dropped
  assert.strictEqual(dropped.email, 'invalid-format');
  assert.strictEqual(answers.phone, '+12065550199'); // model phone validated + normalized (no grounding needed)
});

test('extractInfoAnswers (FM-primary): accepts a model Canadian address grounded in the reply', () => {
  const model = { mailing_address: "8999B Trudy's Lndg, Whistler, BC, V8E 0G6" };

  const { answers, fields } = extractInfoAnswers(
    "My address is 8999B Trudy's Lndg, Whistler, BC, V8E 0G6",
    ['mailing_address'],
    model,
  );

  assert.strictEqual(answers.mailing_address, "8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
  assert.deepStrictEqual(fields, ['mailing_address']);
});

test('extractInfoAnswers (FM-primary): accepts model UK / Dutch / German addresses grounded in the reply', () => {
  const uk = extractInfoAnswers(
    "sure it's 221B Baker Street, London NW1 6XE",
    ['mailing_address'],
    { mailing_address: '221B Baker Street, London, NW1 6XE' },
  );
  const nl = extractInfoAnswers(
    "it's Prinsengracht 263, 1016 GV Amsterdam",
    ['mailing_address'],
    { mailing_address: 'Prinsengracht 263, 1016 GV Amsterdam' },
  );
  const de = extractInfoAnswers(
    'my place is Hauptstraße 5, 10115 Berlin',
    ['mailing_address'],
    { mailing_address: 'Hauptstraße 5, 10115 Berlin' },
  );

  assert.strictEqual(uk.answers.mailing_address, '221B Baker Street, London, NW1 6XE');
  assert.strictEqual(nl.answers.mailing_address, 'Prinsengracht 263, 1016 GV Amsterdam');
  assert.strictEqual(de.answers.mailing_address, 'Hauptstraße 5, 10115 Berlin');
});

test('extractInfoAnswers (FM-primary): normalizes a model address (strips preamble, collapses whitespace)', () => {
  const model = { mailing_address: 'My address is   88 Oak   Ave, Denver CO 80203' };

  const { answers } = extractInfoAnswers('here it is: 88 Oak Ave, Denver CO 80203', ['mailing_address'], model);

  assert.strictEqual(answers.mailing_address, '88 Oak Ave, Denver CO 80203');
});

test('extractInfoAnswers (grounding): drops a fabricated model address NOT present in the reply', () => {
  const fabricated = extractInfoAnswers(
    "thanks, I'll text it over later!",
    ['mailing_address'],
    { mailing_address: '742 Evergreen Terrace, Springfield, OR 97477' },
  );
  const mismatched = extractInfoAnswers(
    'my place is 12 Oak Rd',
    ['mailing_address'],
    { mailing_address: '999 Fake Blvd, Nowhere, NV 88888' },
  );

  assert.ok(!('mailing_address' in fabricated.answers));
  assert.strictEqual(fabricated.dropped.mailing_address, 'not-grounded');
  assert.ok(!('mailing_address' in mismatched.answers));
  assert.strictEqual(mismatched.dropped.mailing_address, 'not-grounded');
});

test('extractInfoAnswers (grounding): tolerates model reformatting when the street number is grounded', () => {
  // Model rewrote "St" → "Street" and dropped the unit — grounded via the street-number anchor.
  const model = { mailing_address: '412 Main Street' };

  const { answers } = extractInfoAnswers("it's the place on 412 Main St apt 3", ['mailing_address'], model);

  assert.strictEqual(answers.mailing_address, '412 Main Street');
});

test('extractInfoAnswers (FM-primary): birthday prefers the model when grounded (structured + string)', () => {
  const structured = extractInfoAnswers(
    'bday is the 14th of next month (June)',
    ['birthday'],
    { birthday: { month: 6, day: 14 } },
  );
  const stringForm = extractInfoAnswers('born March 14', ['birthday'], { birthday: 'March 14' });
  const withYear = extractInfoAnswers('March 3 1990', ['birthday'], { birthday: { month: 3, day: 3, year: 1990 } });

  assert.deepStrictEqual(structured.answers.birthday, { month: 6, day: 14 });
  assert.deepStrictEqual(stringForm.answers.birthday, { month: 3, day: 14 });
  assert.deepStrictEqual(withYear.answers.birthday, { month: 3, day: 3, year: 1990 });
});

test('extractInfoAnswers (grounding): drops a model birthday NOT present in the reply', () => {
  const { answers, dropped } = extractInfoAnswers('thanks so much!', ['birthday'], { birthday: { month: 12, day: 25 } });

  assert.ok(!('birthday' in answers));
  assert.strictEqual(dropped.birthday, 'not-grounded');
});

test('extractInfoAnswers (fallback): parses the fuzzy fields deterministically when the model has no value', () => {
  const model = { email: null, phone: null }; // model returned nothing for address/birthday
  const text = 'Birthday is March 3, and 123 Main St, Austin TX 78701';

  const { answers } = extractInfoAnswers(text, ['mailing_address', 'birthday'], model);

  assert.deepStrictEqual(answers.birthday, { month: 3, day: 3 });
  assert.match(answers.mailing_address, /123 Main St/);
});

test('extractInfoAnswers: empty reply yields no fields', () => {
  const { answers, fields } = extractInfoAnswers('   ', ['birthday', 'email', 'phone', 'mailing_address']);

  assert.deepStrictEqual(answers, {});
  assert.deepStrictEqual(fields, []);
});
