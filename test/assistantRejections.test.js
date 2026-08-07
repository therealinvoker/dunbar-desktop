'use strict';

// Unit tests for lib/assistantRejections.js — the ONE shared per-match rejection signature, used by
// both the write path (appdb.addAssistantRejection) and the filter path (assistantJob). These pin the
// two properties the feature depends on:
//   1. GRANULARITY — one signature per distinct recommendation as the reviewer sees it, so rejecting
//      "Date mentioned · June 18" cannot also suppress "Date mentioned · December 11"; and
//   2. MIGRATION — a rejection stored under the old (v1) scheme still suppresses what it suppressed
//      before, so nothing the user already dismissed comes back.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  rejectionSignature,
  legacyRejectionSignature,
  findingRejectionFields,
  findingRejectionSignature,
  findingRejectionSignatures,
  isRejectedFinding,
  normalizeDateKey,
} = require('../lib/assistantRejections');

const CONTACT = { personId: 'p1', handle: '+15551234567' };
const UNMATCHED = { personId: null, handle: '  +1 (555) 000-1111 ' };

/** A staged birthday-kind finding, as lib/assistantJob.makeFinding builds it. */
const birthday = ({ person = 'them', subjectName = null, md = '6-18', date = 'June 18', confirmed = false } = {}) => ({
  kind: 'birthday',
  person,
  subjectName,
  md,
  date,
  birthdayConfirmed: confirmed,
});

const family = (name, relationship) => ({ kind: 'family', name, relationship });

test('birthday signatures are keyed on the DATE — two dates for one contact are two rejections', () => {
  const june = findingRejectionSignature(CONTACT, birthday({ md: '6-18', date: 'June 18' }));
  const december = findingRejectionSignature(CONTACT, birthday({ md: '12-11', date: 'December 11' }));

  assert.notStrictEqual(june, december);
  // The regression this replaces: v1 keyed only on (identity, '', person), so both were one signature.
  assert.strictEqual(
    legacyRejectionSignature({ personId: 'p1', relationship: '', subjectName: 'them' }),
    'person:p1||them',
  );
});

test('a confirmed birthday and a bare date mention on the SAME day are different assertions', () => {
  const asserted = findingRejectionSignature(CONTACT, birthday({ subjectName: 'Paola', confirmed: true }));
  const mentioned = findingRejectionSignature(CONTACT, birthday({ subjectName: 'Paola', confirmed: false }));

  assert.notStrictEqual(asserted, mentioned);
  assert.match(asserted, /\|birthday\|/);
  assert.match(mentioned, /\|mention\|/);
});

test('birthday signatures key on the DISPLAYED subject, so rows a reviewer cannot tell apart are one', () => {
  // Both render as "Date mentioned · December 11" — the model's raw `person` word ("them" vs "mom") is
  // never shown, and neither survives birthdaySubjectName, so they are ONE recommendation.
  const them = findingRejectionSignature(CONTACT, birthday({ person: 'them', md: '12-11' }));
  const mom = findingRejectionSignature(CONTACT, birthday({ person: 'mom', md: '12-11' }));
  assert.strictEqual(them, mom);

  // A real name IS displayed, so it stays its own recommendation.
  const named = findingRejectionSignature(CONTACT, birthday({ person: 'Paola', subjectName: 'Paola', md: '12-11' }));
  assert.notStrictEqual(named, them);
});

test('family signatures stay keyed on (relationship, name) and normalize case/space', () => {
  const a = findingRejectionSignature(CONTACT, family('  Sarah   Connor ', 'Wife'));
  const b = findingRejectionSignature(CONTACT, family('sarah connor', 'wife'));

  assert.strictEqual(a, b);
  assert.strictEqual(a, 'v2|person:p1|family|wife|sarah connor');
  assert.notStrictEqual(a, findingRejectionSignature(CONTACT, family('Sarah Connor', 'sister')));
});

test('identity falls back to the normalized handle when the contact is unmatched', () => {
  const sig = findingRejectionSignature(UNMATCHED, family('Grandma Joan', 'grandmother'));
  assert.strictEqual(sig, 'v2|handle:+1 (555) 000-1111|family|grandmother|grandma joan');
});

test('normalizeDateKey collapses padded/spaced m-d forms', () => {
  assert.strictEqual(normalizeDateKey(' 06-18 '), '6-18');
  assert.strictEqual(normalizeDateKey('6-18'), '6-18');
  assert.strictEqual(normalizeDateKey(null), '');
});

test('findingRejectionFields is what the renderer echoes back — it re-derives the same signature', () => {
  const finding = birthday({ person: 'Paola', subjectName: 'Paola', md: '12-11', confirmed: true });
  const fields = findingRejectionFields(CONTACT, finding);

  assert.deepStrictEqual(fields, {
    personId: 'p1',
    handle: '+15551234567',
    kind: 'birthday',
    relationship: '',
    subjectName: 'Paola',
    dateKey: '12-11',
    birthdayConfirmed: true,
  });
  // The write path hashes exactly these fields, so it lands on the filter path's signature.
  assert.strictEqual(rejectionSignature(fields), findingRejectionSignature(CONTACT, finding));
});

test('MIGRATION: a rejection stored under the OLD scheme still suppresses its finding', () => {
  const finding = birthday({ person: 'them', md: '6-18' });
  const storedUnderV1 = new Set([legacyRejectionSignature({ personId: 'p1', relationship: '', subjectName: 'them' })]);

  assert.strictEqual(isRejectedFinding(storedUnderV1, CONTACT, finding), true);
  // …and the same is true for a family match rejected before the version bump.
  const familyV1 = new Set(['person:p1|wife|sarah']);
  assert.strictEqual(isRejectedFinding(familyV1, CONTACT, family('Sarah', 'wife')), true);
});

test('MIGRATION: the v1 and v2 namespaces are disjoint, so dual-matching cannot cross-hit', () => {
  const [current, legacy] = findingRejectionSignatures(CONTACT, family('Sarah', 'wife'));

  assert.ok(current.startsWith('v2|'));
  assert.ok(!legacy.startsWith('v2|'));
  // A v2 rejection for one contact never matches an unrelated finding.
  assert.strictEqual(isRejectedFinding(new Set([current]), CONTACT, family('Sarah', 'sister')), false);
  assert.strictEqual(isRejectedFinding(new Set([current]), { personId: 'p2' }, family('Sarah', 'wife')), false);
});

test('isRejectedFinding tolerates a missing/garbage rejection set', () => {
  assert.strictEqual(isRejectedFinding(null, CONTACT, family('Sarah', 'wife')), false);
  assert.strictEqual(isRejectedFinding({}, CONTACT, family('Sarah', 'wife')), false);
});
