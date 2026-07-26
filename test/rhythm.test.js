'use strict';

// Mirrors dunbar-app/src/lib/rhythm.test.ts (the phone's source-of-truth suite) against the plain-
// Node port in lib/rhythm.js, so a divergence in the ported overdue/rhythm math is caught here.
// Same fixtures + expectations as the TS suite; translated from jest to node:test.

const test = require('node:test');
const assert = require('node:assert');

const {
  driftingCount,
  isCadenceSatisfied,
  isDrifting,
  isOverdue,
  isPersonOverdue,
  isSignalBlendCandidate,
  selectDailyNudgeTargets,
  selectDrifting,
  selectNudges,
  selectReconnectFeed,
  SIGNAL_BLEND_MIN_SCORE,
} = require('../lib/rhythm');

const overdueInner = { id: 'overdue-inner', circle: 'inner', cadence: 'Weekly', lastContactDays: 12, intervalDays: 10 };
const dueClose = { id: 'due-close', circle: 'close', cadence: 'Monthly', lastContactDays: 9, intervalDays: 10 };
const inRhythm = { id: 'in-rhythm', circle: 'inner', cadence: 'Weekly', lastContactDays: 3, intervalDays: 10 };

test('isPersonOverdue: true past the circle cadence interval', () => {
  assert.strictEqual(isPersonOverdue({ circle: 'inner', cadence: 'Weekly', lastContactDays: 12, intervalDays: 10 }), true);
});

test('isPersonOverdue: false comfortably within the interval', () => {
  assert.strictEqual(isPersonOverdue({ circle: 'inner', cadence: 'Weekly', lastContactDays: 3, intervalDays: 10 }), false);
});

test('isPersonOverdue: never overdue on a "Never" cadence (interval <= 0)', () => {
  assert.strictEqual(isPersonOverdue({ circle: 'network', cadence: 'Monthly', lastContactDays: 9999, intervalDays: 0 }), false);
});

test('isPersonOverdue: not overdue for a never-contacted person added less than the cadence ago', () => {
  assert.strictEqual(isPersonOverdue({ circle: 'friends', cadence: 'Quarterly', lastContactDays: 26, intervalDays: 90 }), false);
});

test('isPersonOverdue: overdue for a never-contacted person added longer than the cadence ago', () => {
  assert.strictEqual(isPersonOverdue({ circle: 'friends', cadence: 'Quarterly', lastContactDays: 120, intervalDays: 90 }), true);
});

test('isOverdue: true once whole days since the anchor reach the interval', () => {
  assert.strictEqual(isOverdue({ circle: 'close', cadence: 'Monthly', lastContactDays: 30, intervalDays: 30 }), true);
  assert.strictEqual(isOverdue({ circle: 'close', cadence: 'Monthly', lastContactDays: 45, intervalDays: 30 }), true);
});

test('isOverdue: false while still within the interval', () => {
  assert.strictEqual(isOverdue({ circle: 'close', cadence: 'Monthly', lastContactDays: 12, intervalDays: 30 }), false);
});

test('isOverdue: ignores the nudge-stagger phase (same elapsed data ⇒ same result)', () => {
  const base = { circle: 'friends', cadence: 'Quarterly', lastContactDays: 26, intervalDays: 90 };
  assert.strictEqual(isOverdue({ ...base, phase: 0.95 }), false);
  assert.strictEqual(isOverdue({ ...base, phase: 0.05 }), false);
});

test('isOverdue: never overdue on a "Never" cadence even with a large phase', () => {
  assert.strictEqual(
    isOverdue({ circle: 'network', cadence: 'Monthly', lastContactDays: 9999, intervalDays: 0, phase: 0.99 }),
    false,
  );
});

test('isDrifting: true for overdue, true for due-not-overdue, false in rhythm', () => {
  assert.strictEqual(isDrifting(overdueInner), true);
  assert.strictEqual(isDrifting(dueClose), true);
  assert.strictEqual(isDrifting(inRhythm), false);
});

test('selectDrifting: returns only due-or-overdue people', () => {
  const result = selectDrifting([overdueInner, dueClose, inRhythm]);
  assert.deepStrictEqual(result.map((p) => p.id), ['overdue-inner', 'due-close']);
});

test('selectDrifting: orders closer circles first, then most overdue', () => {
  const overdueFriends = { ...overdueInner, id: 'overdue-friends', circle: 'friends' };
  const result = selectDrifting([overdueFriends, dueClose, overdueInner]);
  assert.deepStrictEqual(result.map((p) => p.id), ['overdue-inner', 'due-close', 'overdue-friends']);
});

test('selectDrifting: agrees with driftingCount for the same input', () => {
  const people = [overdueInner, dueClose, inRhythm];
  assert.strictEqual(selectDrifting(people).length, driftingCount(people));
});

test('selectDrifting: empty when no one is drifting', () => {
  assert.deepStrictEqual(selectDrifting([inRhythm]), []);
});

test('selectNudges: diversifies across circles when due people span inner+close+friends', () => {
  const dueFriends = { id: 'due-friends', circle: 'friends', cadence: 'Monthly', lastContactDays: 10, intervalDays: 10 };
  const anotherInner = { ...overdueInner, id: 'another-inner', lastContactDays: 11 };
  const thirdInner = { ...overdueInner, id: 'third-inner', lastContactDays: 10 };
  const nudges = selectNudges([overdueInner, anotherInner, thirdInner, dueClose, dueFriends], 3);
  const circles = new Set(nudges.map((p) => p.circle));

  assert.strictEqual(nudges.length, 3);
  assert.deepStrictEqual(circles, new Set(['inner', 'close', 'friends']));
});

test('selectNudges: still returns three inners when only inners are overdue', () => {
  const innerA = { ...overdueInner, id: 'inner-a', lastContactDays: 15 };
  const innerB = { ...overdueInner, id: 'inner-b', lastContactDays: 12 };
  const innerC = { ...overdueInner, id: 'inner-c', lastContactDays: 10 };
  const nudges = selectNudges([innerA, innerB, innerC], 3);
  assert.deepStrictEqual(nudges.map((p) => p.id), ['inner-a', 'inner-b', 'inner-c']);
});

test('selectNudges: rotates same-circle near-ties when dayKey changes', () => {
  const alice = { ...overdueInner, id: 'alice', lastContactDays: 12 };
  const bob = { ...overdueInner, id: 'bob', lastContactDays: 11.5 };
  const dayOne = selectNudges([alice, bob], 1, { dayKey: 'Mon Jul 06 2026' });
  const dayTwo = selectNudges([alice, bob], 1, { dayKey: 'Thu Jul 09 2026' });
  assert.strictEqual(dayOne[0].id, 'bob');
  assert.strictEqual(dayTwo[0].id, 'alice');
});

test('selectNudges: excludes Never-interval people (progress 0)', () => {
  const never = { ...overdueInner, id: 'never', intervalDays: 0, lastContactDays: 100 };
  const nudges = selectNudges([never, dueClose], 3);
  assert.deepStrictEqual(nudges.map((p) => p.id), ['due-close']);
});

test('selectNudges: fills remaining slots by urgency after the diversity pass', () => {
  const secondInner = { ...overdueInner, id: 'second-inner', lastContactDays: 11 };
  const nudges = selectNudges([overdueInner, secondInner, dueClose], 3);
  assert.strictEqual(nudges.length, 3);
  assert.strictEqual(nudges.map((p) => p.circle).filter((c) => c === 'inner').length, 2);
  assert.ok(nudges.some((p) => p.circle === 'close'));
});

const overdueReal = { id: 'overdue-real', circle: 'inner', cadence: 'Weekly', lastContactDays: 15, intervalDays: 10, hasRealContact: true };
const dueSoonReal = { id: 'due-soon-real', circle: 'inner', cadence: 'Weekly', lastContactDays: 6, intervalDays: 10, hasRealContact: true };
const contactedYesterday = { id: 'contacted-yesterday', circle: 'inner', cadence: 'Weekly', lastContactDays: 1, intervalDays: 10, hasRealContact: true };
const neverContacted = { id: 'never-contacted', circle: 'inner', cadence: 'Weekly', lastContactDays: 2, intervalDays: 10, hasRealContact: false };

test('isCadenceSatisfied: recently contacted + in rhythm ⇒ true; else false', () => {
  assert.strictEqual(isCadenceSatisfied(contactedYesterday), true);
  assert.strictEqual(isCadenceSatisfied(dueSoonReal), false);
  assert.strictEqual(isCadenceSatisfied(overdueReal), false);
  assert.strictEqual(isCadenceSatisfied(neverContacted), false);
});

test('selectReconnectFeed: sinks cadence-satisfied below everyone needing attention', () => {
  const result = selectReconnectFeed([contactedYesterday, overdueReal, neverContacted, dueSoonReal]);
  assert.deepStrictEqual(result.map((p) => p.id), ['overdue-real', 'due-soon-real', 'never-contacted', 'contacted-yesterday']);
});

test('selectReconnectFeed: orders satisfied tier closest-to-due before just-contacted', () => {
  const contactedFourDaysAgo = { ...contactedYesterday, id: 'four-days', lastContactDays: 4 };
  const result = selectReconnectFeed([contactedYesterday, contactedFourDaysAgo]);
  assert.deepStrictEqual(result.map((p) => p.id), ['four-days', 'contacted-yesterday']);
});

test('selectReconnectFeed: still includes a fully satisfied friend', () => {
  assert.deepStrictEqual(selectReconnectFeed([contactedYesterday]).map((p) => p.id), ['contacted-yesterday']);
});

test('selectReconnectFeed: omits people on a Never rhythm (interval <= 0)', () => {
  const never = { ...contactedYesterday, id: 'never-rhythm', intervalDays: 0 };
  assert.deepStrictEqual(selectReconnectFeed([overdueReal, never]).map((p) => p.id), ['overdue-real']);
});

test('selectReconnectFeed: always-surface fallback (top-ranked by score) when nobody clears the bar', () => {
  const stranded = [
    { id: 'lo', circle: 'network', cadence: 'Yearly', lastContactDays: 30, intervalDays: 0, hasRealContact: true, score: 5 },
    { id: 'hi', circle: 'network', cadence: 'Yearly', lastContactDays: 30, intervalDays: 0, hasRealContact: true, score: 25 },
    { id: 'mid', circle: 'network', cadence: 'Yearly', lastContactDays: 30, intervalDays: 0, hasRealContact: true, score: 15 },
  ];
  assert.deepStrictEqual(selectReconnectFeed(stranded).map((p) => p.id), ['hi', 'mid', 'lo']);
});

test('selectReconnectFeed: excludes intake ("new") from the always-surface fallback', () => {
  const stranded = [
    { id: 'net', circle: 'network', cadence: 'Yearly', lastContactDays: 30, intervalDays: 0, hasRealContact: true, score: 5 },
    { id: 'intake', circle: 'new', cadence: 'Yearly', lastContactDays: 30, intervalDays: 0, hasRealContact: false, score: 99 },
  ];
  assert.deepStrictEqual(selectReconnectFeed(stranded).map((p) => p.id), ['net']);
});

test('selectReconnectFeed: no fallback when a real-circle person is eligible', () => {
  const lowNetwork = { id: 'net-low', circle: 'network', cadence: 'Yearly', lastContactDays: 30, intervalDays: 0, hasRealContact: true, score: 5 };
  assert.deepStrictEqual(selectReconnectFeed([overdueReal, lowNetwork]).map((p) => p.id), ['overdue-real']);
});

const topNetwork = { id: 'top-network', circle: 'network', cadence: 'Yearly', lastContactDays: 40, intervalDays: 0, hasRealContact: true, score: 90 };
const strongNetwork = { ...topNetwork, id: 'strong-network', score: 60 };
const weakNetwork = { ...topNetwork, id: 'weak-network', score: 10 };
const zeroNetwork = { ...topNetwork, id: 'zero-network', score: 0 };

test('isSignalBlendCandidate: threshold behaviour and circle rules', () => {
  assert.strictEqual(isSignalBlendCandidate({ ...topNetwork, score: SIGNAL_BLEND_MIN_SCORE }), true);
  assert.strictEqual(isSignalBlendCandidate({ ...topNetwork, score: SIGNAL_BLEND_MIN_SCORE - 1 }), false);
  assert.strictEqual(isSignalBlendCandidate({ circle: 'friends', score: 100, intervalDays: 90 }), false);
  assert.strictEqual(isSignalBlendCandidate({ circle: 'custom_x', score: 100, intervalDays: 0 }), true);
  assert.strictEqual(isSignalBlendCandidate({ circle: 'new', score: 100, intervalDays: 0 }), false);
  assert.strictEqual(isSignalBlendCandidate({ circle: 'network', intervalDays: 0 }), false);
});

test('selectReconnectFeed — Network blend: blends top-score in, omits low-score', () => {
  assert.deepStrictEqual(selectReconnectFeed([topNetwork, weakNetwork, zeroNetwork]).map((p) => p.id), ['top-network']);
});

test('selectReconnectFeed — Network blend: orders blended group by score (higher first)', () => {
  assert.deepStrictEqual(selectReconnectFeed([strongNetwork, topNetwork]).map((p) => p.id), ['top-network', 'strong-network']);
});

test('selectReconnectFeed — Network blend: placed between needs-attention and cadence-satisfied', () => {
  const result = selectReconnectFeed([contactedYesterday, topNetwork, overdueReal, neverContacted, dueSoonReal, strongNetwork]);
  assert.deepStrictEqual(result.map((p) => p.id), [
    'overdue-real',
    'due-soon-real',
    'never-contacted',
    'top-network',
    'strong-network',
    'contacted-yesterday',
  ]);
});

const justSkipped = { ...overdueInner, id: 'just-skipped', lastContactDays: 0 };

test('a Skip resets the anchor: drops from nudges, not drifting, resurfaces on own cadence', () => {
  assert.deepStrictEqual(selectNudges([justSkipped], 3), []);
  assert.strictEqual(isDrifting(justSkipped), false);
  assert.deepStrictEqual(selectDrifting([overdueInner, justSkipped]).map((p) => p.id), ['overdue-inner']);

  const weeklySkipped = { ...justSkipped, id: 'weekly', intervalDays: 7, lastContactDays: 7 };
  const monthlySkipped = { ...justSkipped, id: 'monthly', intervalDays: 30, lastContactDays: 7 };
  assert.deepStrictEqual(selectDrifting([weeklySkipped, monthlySkipped]).map((p) => p.id), ['weekly']);
});

test('selectDailyNudgeTargets: returns the selectNudges set as due (not the whole backlog)', () => {
  const dueFriends = { id: 'due-friends', circle: 'friends', cadence: 'Monthly', lastContactDays: 10, intervalDays: 10 };
  const anotherInner = { ...overdueInner, id: 'another-inner', lastContactDays: 11 };
  const thirdInner = { ...overdueInner, id: 'third-inner', lastContactDays: 10 };
  const people = [overdueInner, anotherInner, thirdInner, dueClose, dueFriends];
  const { due, fallback } = selectDailyNudgeTargets(people);
  assert.deepStrictEqual(due.map((p) => p.id), selectNudges(people, 3).map((p) => p.id));
  assert.strictEqual(due.length, 3);
  assert.strictEqual(fallback, null);
});

test('selectDailyNudgeTargets: falls back to top high-signal person when nobody is due', () => {
  const { due, fallback } = selectDailyNudgeTargets([inRhythm, strongNetwork, topNetwork]);
  assert.deepStrictEqual(due, []);
  assert.strictEqual(fallback?.id, 'top-network');
});

test('selectDailyNudgeTargets: null fallback when nobody due and no high-signal candidate', () => {
  const { due, fallback } = selectDailyNudgeTargets([inRhythm, weakNetwork]);
  assert.deepStrictEqual(due, []);
  assert.strictEqual(fallback, null);
});
