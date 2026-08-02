'use strict';

// Unit tests for the text-back info-response prompt/schema helpers (lib/modelProviders/infoExtractPrompt):
// the prompt builder threads the requested fields, and the tolerant parser normalizes a model's
// (possibly chatty/fenced) JSON into the { email?, phone?, mailing_address?, birthday? } guess.

const test = require('node:test');
const assert = require('node:assert');

const {
  INFO_FIELDS,
  buildInfoPrompt,
  parseInfoExtraction,
  requestedFieldList,
} = require('../lib/modelProviders/infoExtractPrompt');

test('INFO_FIELDS covers the four requestable fields', () => {
  assert.deepStrictEqual([...INFO_FIELDS].sort(), ['birthday', 'email', 'mailing_address', 'phone']);
});

test('requestedFieldList lists the requested fields (and falls back to all four)', () => {
  assert.strictEqual(requestedFieldList(['email', 'phone']), 'email, phone');
  assert.strictEqual(requestedFieldList([]), 'mailing_address, birthday, email, phone');
  assert.strictEqual(requestedFieldList(['bogus']), 'mailing_address, birthday, email, phone');
});

test('buildInfoPrompt threads the requested fields and the reply text', () => {
  const prompt = buildInfoPrompt('call me at 415-555-0100', ['phone']);
  assert.match(prompt, /Requested fields: phone/);
  assert.match(prompt, /call me at 415-555-0100/);
  // The contract + the "null when not stated" rule are present.
  assert.match(prompt, /JSON only/);
});

test('parseInfoExtraction: plain JSON → normalized guess (only present, trimmed values)', () => {
  const out = parseInfoExtraction(
    '{"email":" Sam@Work.com ","phone":null,"mailing_address":"88 Oak Ave","birthday":{"month":6,"day":14}}',
  );
  assert.strictEqual(out.email, 'Sam@Work.com');
  assert.ok(!('phone' in out)); // null dropped
  assert.strictEqual(out.mailing_address, '88 Oak Ave');
  assert.deepStrictEqual(out.birthday, { month: 6, day: 14 });
});

test('parseInfoExtraction: tolerates code fences + prose around the JSON', () => {
  const out = parseInfoExtraction('Here you go:\n```json\n{"email":"a@b.co"}\n```');
  assert.deepStrictEqual(out, { email: 'a@b.co' });
});

test('parseInfoExtraction: birthday needs both month and day (else dropped)', () => {
  const out = parseInfoExtraction('{"birthday":{"day":14}}');
  assert.ok(!('birthday' in out));
});

test('parseInfoExtraction: birthday keeps a stated year', () => {
  const out = parseInfoExtraction('{"birthday":{"month":3,"day":3,"year":1990}}');
  assert.deepStrictEqual(out.birthday, { month: 3, day: 3, year: 1990 });
});

test('parseInfoExtraction: unparseable content → null', () => {
  assert.strictEqual(parseInfoExtraction('no json here'), null);
  assert.strictEqual(parseInfoExtraction(''), null);
});
