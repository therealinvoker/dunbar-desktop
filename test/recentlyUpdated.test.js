'use strict';

// Unit tests for renderer/recentlyUpdated.js — the PURE decision behind the Assistant "Recently
// updated" section: the recency window (mirrors the app's 7-day info-update surfacing), most-recent-first
// selection + cap, count copy, and the friendly relative-time. No DOM/IPC is exercised (the UMD shim
// exports the API under node).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DAY_MS,
  RECENTLY_UPDATED_RECENCY_DAYS,
  RECENTLY_UPDATED_MAX,
  isRecentlyUpdated,
  dismissalSignature,
  selectRecentlyUpdated,
  displayName,
  recentlyUpdatedSummary,
  formatUpdatedWhen,
  recentlyUpdatedLine,
} = require('../renderer/recentlyUpdated');

const NOW = 1_700_000_000_000;
const WINDOW_MS = RECENTLY_UPDATED_RECENCY_DAYS * DAY_MS;

test('recency window is 7 days, matching the app surfacing window', () => {
  assert.equal(RECENTLY_UPDATED_RECENCY_DAYS, 7);
  assert.equal(DAY_MS, 24 * 60 * 60 * 1000);
});

test('isRecentlyUpdated is true inside the window and inclusive at the boundary', () => {
  assert.equal(isRecentlyUpdated(NOW - DAY_MS, NOW), true);
  assert.equal(isRecentlyUpdated(NOW - WINDOW_MS, NOW), true);
});

test('isRecentlyUpdated is false once strictly past the window', () => {
  assert.equal(isRecentlyUpdated(NOW - WINDOW_MS - 1, NOW), false);
});

test('isRecentlyUpdated treats a future stamp as recent (clock-skew safe)', () => {
  assert.equal(isRecentlyUpdated(NOW + DAY_MS, NOW), true);
});

test('isRecentlyUpdated treats missing / non-finite stamps as not updated', () => {
  assert.equal(isRecentlyUpdated(null, NOW), false);
  assert.equal(isRecentlyUpdated(undefined, NOW), false);
  assert.equal(isRecentlyUpdated(Number.NaN, NOW), false);
});

test('selectRecentlyUpdated returns in-window people most-recent first', () => {
  const people = [
    { personId: 'a', name: 'A', infoUpdatedAt: NOW - 3 * DAY_MS },
    { personId: 'b', name: 'B', infoUpdatedAt: NOW - DAY_MS },
    { personId: 'c', name: 'C', infoUpdatedAt: NOW - 2 * DAY_MS },
  ];

  const out = selectRecentlyUpdated(people, NOW).map((p) => p.personId);

  assert.deepEqual(out, ['b', 'c', 'a']);
});

test('selectRecentlyUpdated drops out-of-window and undated people', () => {
  const people = [
    { personId: 'stale', infoUpdatedAt: NOW - WINDOW_MS - 1 },
    { personId: 'undated', infoUpdatedAt: null },
    { personId: 'fresh', infoUpdatedAt: NOW - DAY_MS },
  ];

  const out = selectRecentlyUpdated(people, NOW).map((p) => p.personId);

  assert.deepEqual(out, ['fresh']);
});

test('selectRecentlyUpdated caps the list to the requested count', () => {
  const people = Array.from({ length: 20 }, (_, i) => ({
    personId: `p${i}`,
    infoUpdatedAt: NOW - i * 60_000,
  }));

  const capped = selectRecentlyUpdated(people, NOW, RECENTLY_UPDATED_RECENCY_DAYS, 5);

  assert.equal(capped.length, 5);
  assert.equal(capped[0].personId, 'p0');
});

test('selectRecentlyUpdated defaults to RECENTLY_UPDATED_MAX and never mutates input', () => {
  const people = Array.from({ length: RECENTLY_UPDATED_MAX + 3 }, (_, i) => ({
    personId: `p${i}`,
    infoUpdatedAt: NOW - i * 60_000,
  }));
  const before = people.map((p) => p.personId);

  const out = selectRecentlyUpdated(people, NOW);

  assert.equal(out.length, RECENTLY_UPDATED_MAX);
  assert.deepEqual(people.map((p) => p.personId), before);
});

test('dismissalSignature keys the person AND the exact update stamp', () => {
  assert.equal(dismissalSignature({ personId: 'jon', infoUpdatedAt: NOW }), `jon:${NOW}`);
  // Same person, a later update → a DIFFERENT signature (so a newer update is not pre-dismissed).
  assert.notEqual(
    dismissalSignature({ personId: 'jon', infoUpdatedAt: NOW }),
    dismissalSignature({ personId: 'jon', infoUpdatedAt: NOW + DAY_MS }),
  );
  // Missing fields degrade deterministically rather than throwing.
  assert.equal(dismissalSignature(null), ':0');
  assert.equal(dismissalSignature({ personId: 'jon' }), 'jon:0');
});

test('selectRecentlyUpdated hides rows whose signature has been dismissed', () => {
  const people = [
    { personId: 'jon', name: 'Jon', infoUpdatedAt: NOW - DAY_MS },
    { personId: 'ada', name: 'Ada', infoUpdatedAt: NOW - 2 * DAY_MS },
  ];
  const dismissed = new Set([dismissalSignature(people[0])]);

  const out = selectRecentlyUpdated(people, NOW, undefined, undefined, (p) =>
    dismissed.has(dismissalSignature(p)),
  ).map((p) => p.personId);

  assert.deepEqual(out, ['ada']);
});

test('selectRecentlyUpdated re-surfaces a friend after a NEWER update (dismissal is per-update)', () => {
  const oldEntry = { personId: 'jon', name: 'Jon', infoUpdatedAt: NOW - 3 * DAY_MS };
  // The user dismissed Jon's earlier update…
  const dismissed = new Set([dismissalSignature(oldEntry)]);
  const isDismissed = (p) => dismissed.has(dismissalSignature(p));

  assert.deepEqual(
    selectRecentlyUpdated([oldEntry], NOW, undefined, undefined, isDismissed),
    [],
  );

  // …but a NEW friend-update re-stamps info_updated_at → a new signature → the row returns.
  const newEntry = { personId: 'jon', name: 'Jon', infoUpdatedAt: NOW - DAY_MS };
  const out = selectRecentlyUpdated([newEntry], NOW, undefined, undefined, isDismissed).map((p) => p.personId);
  assert.deepEqual(out, ['jon']);
});

test('selectRecentlyUpdated without a dismiss predicate is unchanged (backward compatible)', () => {
  const people = [{ personId: 'a', infoUpdatedAt: NOW - DAY_MS }];
  assert.deepEqual(selectRecentlyUpdated(people, NOW).map((p) => p.personId), ['a']);
});

test('displayName falls back to a neutral label, never a raw/empty value', () => {
  assert.equal(displayName({ name: 'Sam' }), 'Sam');
  assert.equal(displayName({ name: '  ' }), 'A friend');
  assert.equal(displayName(null), 'A friend');
});

test('recentlyUpdatedSummary is count-aware', () => {
  assert.equal(recentlyUpdatedSummary([]), 'No recent updates');
  assert.equal(recentlyUpdatedSummary([{}]), '1 friend updated their details recently');
  assert.equal(recentlyUpdatedSummary([{}, {}]), '2 friends updated their details recently');
});

test('formatUpdatedWhen renders friendly relative time buckets', () => {
  assert.equal(formatUpdatedWhen(NOW - 10_000, NOW), 'Just now');
  assert.equal(formatUpdatedWhen(NOW - 5 * 60_000, NOW), '5 minutes ago');
  assert.equal(formatUpdatedWhen(NOW - 60 * 60_000, NOW), '1 hour ago');
  assert.equal(formatUpdatedWhen(NOW - 2 * DAY_MS, NOW), '2 days ago');
  assert.equal(formatUpdatedWhen(0, NOW), '');
});

test('recentlyUpdatedLine never leaks field values', () => {
  assert.equal(recentlyUpdatedLine({ name: 'Sam' }), 'Sam updated their details');
  assert.equal(recentlyUpdatedLine({}), 'A friend updated their details');
});

test('recentlyUpdatedLine names the detail that changed, still never its value', () => {
  assert.equal(recentlyUpdatedLine({ name: 'Rob' }, 'birthday'), 'Rob updated their birthday');
  assert.equal(
    recentlyUpdatedLine({ name: 'Mia' }, 'address and birthday'),
    'Mia updated their address and birthday',
  );
  // The value itself is never part of the line — only which detail moved.
  assert.doesNotMatch(recentlyUpdatedLine({ name: 'Rob' }, 'birthday'), /\d/);
});

test('recentlyUpdatedLine falls back for rows answered before the detail was recorded', () => {
  assert.equal(recentlyUpdatedLine({ name: 'Sam' }, ''), 'Sam updated their details');
  assert.equal(recentlyUpdatedLine({ name: 'Sam' }, '   '), 'Sam updated their details');
  assert.equal(recentlyUpdatedLine({ name: 'Sam' }, undefined), 'Sam updated their details');
});
