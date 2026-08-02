'use strict';

// Unit tests for lib/infoAnswerExtract.js — the pure info-answer extractor + light validators for the
// four requestable InfoFields. Never emit a field we can't ground in the reply text; a human confirms
// before apply. Birthday parsing reuses assistantGuards.parseDate.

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

test('extractMailingAddress: grabs a street-number line / ZIP; null on none', () => {
  const single = extractMailingAddress('123 Main St, Springfield IL 62704');
  const multiline = extractMailingAddress('Here you go:\n42 Elm Avenue\nPortland, OR 97205');
  const none = extractMailingAddress('thanks so much!');

  assert.match(single, /123 Main St/);
  assert.match(multiline, /42 Elm Avenue/);
  assert.match(multiline, /97205/);
  assert.strictEqual(none, null);
});

test('extractMailingAddress: accepts an alphanumeric street number + Canadian postal code (regression)', () => {
  // The live-run failure: a Whistler reply whose street number carries a unit letter ("8999B") and
  // whose postal code is Canadian ("V8E 0G6") — neither the old STREET_LINE_RE (needed whitespace
  // right after the digits) nor the US-only ZIP_RE matched, so the address was dropped → no proposal.
  const withPreamble = extractMailingAddress("My address is 8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
  const bare = extractMailingAddress("8999B Trudy's Lndg, Whistler, BC, V8E 0G6");

  // The preamble ("My address is ") is trimmed off — we anchor at the street number.
  assert.strictEqual(withPreamble, "8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
  assert.strictEqual(bare, "8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
});

test('extractInfoAnswers: limits to requested fields and validates each', () => {
  const text = 'birthday March 3, email jane@doe.com, 123 Main St, Austin TX 78701, phone 512-555-0101';

  const { answers, fields } = extractInfoAnswers(text, ['birthday', 'email']);

  assert.deepStrictEqual(answers.birthday, { month: 3, day: 3 });
  assert.strictEqual(answers.email, 'jane@doe.com');
  assert.ok(!('phone' in answers)); // not requested
  assert.ok(!('mailing_address' in answers));
  assert.deepStrictEqual(fields.sort(), ['birthday', 'email']);
});

test('extractInfoAnswers: a model guess is re-validated (hallucination dropped)', () => {
  const model = { email: 'not-an-email', phone: '+1 (206) 555-0199' };

  const { answers } = extractInfoAnswers('no contact info in this reply', ['email', 'phone'], model);

  assert.ok(!('email' in answers)); // model email failed validation → dropped
  assert.strictEqual(answers.phone, '+12065550199'); // model phone validated + normalized
});

test('extractInfoAnswers: a model-supplied Canadian address is validated into a field (regression)', () => {
  // What the apple-fm helper returns for the Trudy's-Landing reply: a clean `mailing_address` string.
  const model = { mailing_address: "8999B Trudy's Lndg, Whistler, BC, V8E 0G6" };

  const { answers, fields } = extractInfoAnswers(
    "My address is 8999B Trudy's Lndg, Whistler, BC, V8E 0G6",
    ['mailing_address'],
    model,
  );

  assert.strictEqual(answers.mailing_address, "8999B Trudy's Lndg, Whistler, BC, V8E 0G6");
  assert.deepStrictEqual(fields, ['mailing_address']);
});

test('extractInfoAnswers: empty reply yields no fields', () => {
  const { answers, fields } = extractInfoAnswers('   ', ['birthday', 'email', 'phone', 'mailing_address']);

  assert.deepStrictEqual(answers, {});
  assert.deepStrictEqual(fields, []);
});
