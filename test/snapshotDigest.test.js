'use strict';

// The snapshot digest is a CROSS-REPO CONTRACT: the phone compares a digest this Mac computed with one it
// computed itself, and concludes "identical body, skip the transfer". If the two implementations ever
// disagree the optimisation silently stops working, so both suites pin the algorithm against the SAME
// vectors — this file and dunbar-app's `src/lib/full-db-wire.test.ts`. Keep the two arrays identical: if
// you add a vector here, add it there.
//
// The vectors deliberately include non-ASCII and an astral-plane grapheme (an emoji ZWJ sequence, i.e.
// surrogate pairs), because both sides must iterate UTF-16 CODE UNITS over the DECODED string. Hashing
// utf8 bytes on one side and code units on the other agrees for pure ASCII and diverges the moment a real
// contact has an accent in their name — exactly the drift that would be invisible in a lazier test.

const test = require('node:test');
const assert = require('node:assert');

const { SNAPSHOT_DIGEST_VERSION, snapshotDigest } = require('../lib/snapshotDigest');

/** [body, expected digest] — MUST match dunbar-app's `DIGEST_VECTORS` byte-for-byte. */
const DIGEST_VECTORS = [
  ['', '811c9dc5-9e3779b9-0'],
  ['{}', '5465b825-4c6d42b9-2'],
  [
    '{"v":4,"people":[],"suppressed":[],"touchpoints":[],"circles":[],"settings":[]}',
    'cc8a2690-a4f93054-4f',
  ],
  ['{"v":4,"people":[{"id":"p1","name":"Zoë Ångström","circle":"inner"}]}', 'e6b6e659-11df329d-45'],
  ['{"v":4,"people":[{"id":"p1","name":"Ada 👩‍💻 Lovelace"}]}', 'bcd91149-44997bc5-3a'],
];

test('snapshotDigest: reproduces the shared cross-repo vectors', () => {
  const digests = DIGEST_VECTORS.map(([body]) => snapshotDigest(body));

  const expected = DIGEST_VECTORS.map(([, digest]) => digest);

  assert.deepStrictEqual(digests, expected);
});

test('snapshotDigest: folds in the character length, so a same-hash body of a different size cannot match', () => {
  const short = snapshotDigest('abc');
  const padded = snapshotDigest('abc ');

  assert.notStrictEqual(short, padded);
  assert.strictEqual(short.split('-')[2], (3).toString(16));
  assert.strictEqual(padded.split('-')[2], (4).toString(16));
});

test('snapshotDigest: a single-character edit anywhere changes the digest', () => {
  const body = `{"v":4,"people":[${Array.from({ length: 500 }, (_, i) => `{"id":"p${i}","score":0}`).join(',')}]}`;
  const mutated = `${body.slice(0, body.length - 4)}1}]}`;

  const before = snapshotDigest(body);
  const after = snapshotDigest(mutated);

  assert.strictEqual(body.length, mutated.length);
  assert.notStrictEqual(before, after);
});

test('snapshotDigest: is deterministic across repeated calls on the same body', () => {
  const body = '{"v":4,"settings":[{"key":"theme_pref","value":"dark"}]}';

  const first = snapshotDigest(body);
  const second = snapshotDigest(body);

  assert.strictEqual(first, second);
});

test('snapshotDigest: the algorithm version the wire advertises is 1', () => {
  const version = SNAPSHOT_DIGEST_VERSION;

  assert.strictEqual(version, 1);
});
