'use strict';

// Unit tests for lib/personSearch — the PURE matching + ranking behind the Assistant review row's
// friend picker. No DB, no Electron, no DOM.
//
// The point of this module is that it is NOT a third search implementation. dunbar-app already
// decided both halves, and these tests pin the port against them:
//   • WHICH people match  — src/utils/person-search.ts personMatchesQuery (trimmed, lowercased
//     substring anywhere across the searchable fields; a blank query matches everyone).
//   • IN WHAT ORDER       — src/lib/birthday-assign.ts rankBirthdayMatches → nameRank
//     (exact ▸ name prefix ▸ word prefix ▸ substring ▸ matched on a non-name field), then name, then
//     id, capped at 8.

const test = require('node:test');
const assert = require('node:assert');

const {
  MAX_MATCHES,
  buildPersonHaystack,
  personMatchesQuery,
  nameRank,
  rankPeople,
} = require('../lib/personSearch');

const person = (personId, name, values = []) => ({ personId, name, values });

// ── the haystack ──────────────────────────────────────────────────────────────────────────────────

test('buildPersonHaystack: unions name + every identity value, lowercased', () => {
  const hay = buildPersonHaystack(person('p1', 'Jamie Doe', ['+16045551234', 'JAMIE@example.com']));

  assert.equal(hay, 'jamie doe +16045551234 jamie@example.com');
});

test('buildPersonHaystack: blank and absent fields contribute nothing', () => {
  assert.equal(buildPersonHaystack(person('p1', 'Ann', ['', null, '  '])), 'ann');
  assert.equal(buildPersonHaystack({}), '');
  assert.equal(buildPersonHaystack(null), '');
});

// ── matching ──────────────────────────────────────────────────────────────────────────────────────

test('personMatchesQuery: substring anywhere, case- and whitespace-insensitive', () => {
  const p = person('p1', 'Jamie Doe', ['jamie@example.com']);

  assert.equal(personMatchesQuery(p, 'jam'), true);
  assert.equal(personMatchesQuery(p, '  DOE '), true);
  assert.equal(personMatchesQuery(p, 'mie d'), true, 'a substring may span the whole haystack');
  assert.equal(personMatchesQuery(p, 'example.com'), true, 'a non-name field matches too');
  assert.equal(personMatchesQuery(p, 'zeb'), false);
});

test('personMatchesQuery: a blank query matches everyone (the app\'s no-filter contract)', () => {
  assert.equal(personMatchesQuery(person('p1', 'Ann'), ''), true);
  assert.equal(personMatchesQuery(person('p1', 'Ann'), '   '), true);
});

// ── ranking ───────────────────────────────────────────────────────────────────────────────────────

test('nameRank: the app\'s five tiers, lowest best', () => {
  assert.equal(nameRank('sam', 'sam'), 0, 'exact');
  assert.equal(nameRank('Sam Weller', 'sam'), 1, 'name prefix');
  assert.equal(nameRank('Jo Sampson', 'sam'), 2, 'a later WORD starts with it');
  assert.equal(nameRank('Rosamund', 'sam'), 3, 'substring inside a word');
  assert.equal(nameRank('Ann Blake', 'sam'), 4, 'no name hit at all');
});

test('rankPeople: orders by name rank, then name, then id', () => {
  const people = [
    person('p5', 'Ann Blake', ['sam@example.com']), // rank 4 — matched on email only
    person('p4', 'Rosamund Hale'), // rank 3
    person('p3', 'Jo Sampson'), // rank 2
    person('p2', 'Sam Weller'), // rank 1
    person('p1', 'Sam'), // rank 0
  ];

  assert.deepEqual(rankPeople(people, 'sam').map((p) => p.name), [
    'Sam', 'Sam Weller', 'Jo Sampson', 'Rosamund Hale', 'Ann Blake',
  ]);
});

test('rankPeople: ties break by name then id, so the list is stable', () => {
  const people = [
    person('p3', 'Sam Weller'),
    person('p1', 'Sam Adams'),
    person('p2', 'Sam Adams'),
  ];

  assert.deepEqual(rankPeople(people, 'sam').map((p) => p.personId), ['p1', 'p2', 'p3']);
});

test('rankPeople: caps at the app\'s menu size by default', () => {
  const people = Array.from({ length: 40 }, (_, i) => person(`p${i}`, `Sam ${String(i).padStart(2, '0')}`));

  assert.equal(rankPeople(people, 'sam').length, MAX_MATCHES);
  assert.equal(rankPeople(people, 'sam', { limit: 3 }).length, 3);
  assert.equal(rankPeople(people, 'sam', { limit: 0 }).length, MAX_MATCHES, 'a nonsense cap falls back');
});

test('rankPeople: a blank query offers NOTHING rather than an arbitrary alphabetical eight', () => {
  const people = [person('p1', 'Ann'), person('p2', 'Bob')];

  assert.deepEqual(rankPeople(people, ''), []);
  assert.deepEqual(rankPeople(people, '   '), []);
});

test('rankPeople: the self-link guard MARKS the contact rather than hiding them', () => {
  const people = [person('p1', 'Sharam Rafaziti'), person('p2', 'Sharam Junior')];

  const rows = rankPeople(people, 'sharam', { blocked: ['p1'] });

  assert.deepEqual(rows.map((p) => [p.name, p.blocked]), [
    ['Sharam Junior', false],
    ['Sharam Rafaziti', true],
  ]);
});

test('rankPeople: results carry only what the picker renders', () => {
  const rows = rankPeople([person('p1', 'Ann', ['ann@example.com'])], 'ann');

  assert.deepEqual(rows, [{ personId: 'p1', name: 'Ann', blocked: false }]);
});

test('rankPeople: tolerates junk input', () => {
  assert.deepEqual(rankPeople(null, 'a'), []);
  assert.deepEqual(rankPeople([null, {}, { name: 'no id' }], 'a'), []);
});
