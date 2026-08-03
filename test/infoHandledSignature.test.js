'use strict';

// Unit tests for lib/infoHandledSignature.js — the STABLE per-field handled signatures behind the
// Suggested-updates de-dupe. The point is that formatting-only differences (whitespace/case/
// punctuation) or a merged re-sweep produce the SAME signature, while a genuinely new/corrected value
// produces a DIFFERENT one. Uses the real normalizeForGrounding (no mock) so this guards the actual
// normalization the extractor's grounding uses.

const test = require('node:test');
const assert = require('node:assert');

const {
  normalizeFieldValue,
  fieldHandledSignature,
  proposalFieldSignatures,
} = require('../lib/infoHandledSignature');

test('normalizeFieldValue is invariant to case / punctuation / whitespace for text fields', () => {
  const a = normalizeFieldValue('mailing_address', '123 Main St., Apt 4');
  const b = normalizeFieldValue('mailing_address', '  123   MAIN st  Apt 4 ');

  assert.equal(a, b);
});

test('normalizeFieldValue distinguishes a genuinely different value', () => {
  const a = normalizeFieldValue('mailing_address', '123 Main St');
  const b = normalizeFieldValue('mailing_address', '456 Oak Ave');

  assert.notEqual(a, b);
});

test('normalizeFieldValue canonicalizes a structured birthday (year-optional)', () => {
  const noYear = normalizeFieldValue('birthday', { month: 3, day: 4 });
  const withYear = normalizeFieldValue('birthday', { month: 3, day: 4, year: 1990 });

  assert.equal(noYear, '3/4');
  assert.equal(withYear, '3/4/1990');
  assert.notEqual(noYear, withYear); // a later year-completing correction is a NEW value
});

test('fieldHandledSignature is stable across re-extraction formatting differences', () => {
  const first = fieldHandledSignature('tok', 'mailing_address', '123 Main St, Reno, NV 89501');
  const remerged = fieldHandledSignature('tok', 'mailing_address', '123 main st reno nv 89501');

  assert.equal(first, remerged);
});

test('fieldHandledSignature keys on token + field + value (token-less vCard → empty token segment)', () => {
  const withToken = fieldHandledSignature('tok', 'email', 'a@b.com');
  const noToken = fieldHandledSignature('', 'email', 'a@b.com');

  assert.match(withToken, /^tok::email=/);
  assert.match(noToken, /^::email=/);
  assert.notEqual(withToken, noToken);
});

test('proposalFieldSignatures maps each field with a value and skips nulls', () => {
  const sigs = proposalFieldSignatures({
    token: 'tok',
    fields: ['mailing_address', 'birthday', 'email'],
    answers: { mailing_address: '1 A St', birthday: { month: 1, day: 2 }, email: null },
  });

  assert.deepEqual(Object.keys(sigs).sort(), ['birthday', 'mailing_address']);
  assert.equal(sigs.mailing_address, fieldHandledSignature('tok', 'mailing_address', '1 A St'));
});

test('a merged proposal reuses the SAME per-field signature as the pre-merge single-field proposal', () => {
  // Pre-merge: the user saw + handled only the address.
  const preMerge = proposalFieldSignatures({
    token: 'tok',
    fields: ['mailing_address'],
    answers: { mailing_address: '123 Main St' },
  });
  // Post-merge (7bf1ed5): the same request now unions in a birthday too, and the address string was
  // re-extracted with different punctuation/casing.
  const postMerge = proposalFieldSignatures({
    token: 'tok',
    fields: ['mailing_address', 'birthday'],
    answers: { mailing_address: '123 main st.', birthday: { month: 3, day: 4 } },
  });

  assert.equal(postMerge.mailing_address, preMerge.mailing_address);
});
