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
