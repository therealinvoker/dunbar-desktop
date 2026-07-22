'use strict';

// Unit tests for the pure daily-nudge selection + copy logic (lib/nudge.js). These MIRROR the mobile
// assertions in dunbar-app/src/lib/{rhythm.test.ts,nudge-copy.test.ts,notification-routing.test.ts}
// so the desktop notification's content + due-count semantics can never drift from the phone.

const test = require('node:test');
const assert = require('node:assert');

const nudge = require('../lib/nudge');

// ── Fixtures (mirror dunbar-app/src/lib/rhythm.test.ts) ───────────────────────────────────────────
// With a 10-day interval: 9d ⇒ 0.9 (due), 12d ⇒ 1.2 (overdue), 3d ⇒ 0.3 (in rhythm).
const overdueInner = { id: 'overdue-inner', circle: 'inner', cadence: 'Weekly', lastContactDays: 12, intervalDays: 10 };
const dueClose = { id: 'due-close', circle: 'close', cadence: 'Monthly', lastContactDays: 9, intervalDays: 10 };
const inRhythm = { id: 'in-rhythm', circle: 'inner', cadence: 'Weekly', lastContactDays: 3, intervalDays: 10 };
const dueFriends = { id: 'due-friends', circle: 'friends', cadence: 'Monthly', lastContactDays: 10, intervalDays: 10 };

// Network people are on a "Never" cadence (interval 0) — blended by SIGNAL (score), not circle key.
const topNetwork = { id: 'top-network', circle: 'network', cadence: 'Yearly', lastContactDays: 40, intervalDays: 0, hasRealContact: true, score: 90 };
const strongNetwork = { ...topNetwork, id: 'strong-network', score: 60 };
const weakNetwork = { ...topNetwork, id: 'weak-network', score: 10 };

test('selectDailyNudgeTargets: returns exactly the selectNudges set as `due`, not the backlog', () => {
  const anotherInner = { ...overdueInner, id: 'another-inner', lastContactDays: 11 };
  const thirdInner = { ...overdueInner, id: 'third-inner', lastContactDays: 10 };
  const people = [overdueInner, anotherInner, thirdInner, dueClose, dueFriends];

  const { due, fallback } = nudge.selectDailyNudgeTargets(people);
  const nudges = nudge.selectNudges(people, 3);

  assert.deepStrictEqual(due.map((p) => p.id), nudges.map((p) => p.id));
  assert.strictEqual(due.length, 3);
  assert.strictEqual(fallback, null);
});

test('selectDailyNudgeTargets: falls back to the single top high-signal person when nobody is due', () => {
  const { due, fallback } = nudge.selectDailyNudgeTargets([inRhythm, strongNetwork, topNetwork]);

  assert.deepStrictEqual(due, []);
  assert.strictEqual(fallback && fallback.id, 'top-network');
});

test('selectDailyNudgeTargets: null fallback when nobody is due and no high-signal candidate', () => {
  const { due, fallback } = nudge.selectDailyNudgeTargets([inRhythm, weakNetwork]);

  assert.deepStrictEqual(due, []);
  assert.strictEqual(fallback, null);
});

test('selectNudges: diversifies across circles when inner+close+friends are due', () => {
  const anotherInner = { ...overdueInner, id: 'another-inner', lastContactDays: 11 };
  const thirdInner = { ...overdueInner, id: 'third-inner', lastContactDays: 10 };
  const people = [overdueInner, anotherInner, thirdInner, dueClose, dueFriends];

  const nudges = nudge.selectNudges(people, 3);
  const circles = new Set(nudges.map((p) => p.circle));

  assert.strictEqual(nudges.length, 3);
  assert.deepStrictEqual(circles, new Set(['inner', 'close', 'friends']));
});

test('selectNudges: excludes Never-interval people (progress 0)', () => {
  const never = { ...overdueInner, id: 'never', intervalDays: 0, lastContactDays: 100 };

  const nudges = nudge.selectNudges([never, dueClose], 3);

  assert.deepStrictEqual(nudges.map((p) => p.id), ['due-close']);
});

test('selectNudges: rotates same-circle near-ties when dayKey changes (FNV day salt)', () => {
  const alice = { ...overdueInner, id: 'alice', lastContactDays: 12 };
  const bob = { ...overdueInner, id: 'bob', lastContactDays: 11.5 };

  const dayOne = nudge.selectNudges([alice, bob], 1, { dayKey: 'Mon Jul 06 2026' });
  const dayTwo = nudge.selectNudges([alice, bob], 1, { dayKey: 'Thu Jul 09 2026' });

  assert.strictEqual(dayOne[0].id, 'bob');
  assert.strictEqual(dayTwo[0].id, 'alice');
});

test('isSignalBlendCandidate: at/above threshold true, below false, real-cadence false', () => {
  assert.strictEqual(nudge.isSignalBlendCandidate({ ...topNetwork, score: nudge.SIGNAL_BLEND_MIN_SCORE }), true);
  assert.strictEqual(nudge.isSignalBlendCandidate({ ...topNetwork, score: nudge.SIGNAL_BLEND_MIN_SCORE - 1 }), false);
  assert.strictEqual(nudge.isSignalBlendCandidate({ circle: 'friends', score: 100, intervalDays: 90 }), false);
});

// ── Copy (mirror dunbar-app/src/lib/nudge-copy.ts) ────────────────────────────────────────────────
test('buildNudgeTitle: 0 names → fallback title, NO_VARIANT', () => {
  const { title, variantIndex } = nudge.buildNudgeTitle([]);

  assert.strictEqual(title, nudge.NUDGE_FALLBACK_TITLE);
  assert.strictEqual(variantIndex, nudge.NO_VARIANT);
});

test('buildNudgeTitle: 1 name rotates forward from lastVariantIndex (no immediate repeat)', () => {
  const first = nudge.buildNudgeTitle(['Ada'], { lastVariantIndex: 0 });
  const wrap = nudge.buildNudgeTitle(['Ada'], { lastVariantIndex: nudge.SINGLE_NUDGE_TITLES.length - 1 });

  assert.strictEqual(first.variantIndex, 1);
  assert.ok(first.title.includes('Ada'));
  assert.notStrictEqual(first.variantIndex, 0); // never repeats the previous variant
  assert.strictEqual(wrap.variantIndex, 0); // wraps around
});

test('buildNudgeTitle: 2 names and 3+ names use the count-based copy', () => {
  const two = nudge.buildNudgeTitle(['Ada', 'Bo']);
  const many = nudge.buildNudgeTitle(['Ada', 'Bo', 'Cy', 'Di']);

  assert.strictEqual(two.title, 'Say hey to Ada & Bo today? 👋');
  assert.strictEqual(two.variantIndex, nudge.NO_VARIANT);
  assert.strictEqual(many.title, 'Ada, Bo & 2 more are just a hello away.');
});

// ── First-name extraction (mirror dunbar-app/src/lib/format.ts firstNameOf) ───────────────────────
test('firstNameOf: first token, "Last, First" swap, honorifics dropped, fallback "there"', () => {
  assert.strictEqual(nudge.firstNameOf('Ada Lovelace'), 'Ada');
  assert.strictEqual(nudge.firstNameOf('Finnegan, Tara @ Vancouver'), 'Tara');
  assert.strictEqual(nudge.firstNameOf('Dr. Grace Hopper'), 'Grace');
  assert.strictEqual(nudge.firstNameOf('   '), 'there');
});

// ── Content builder (mirror dunbar-app/src/lib/notifications.ts resolveNudgeContent) ──────────────
test('buildNudgeContent: due people → count-based title, body, no deep link', () => {
  const content = nudge.buildNudgeContent({ dueNames: ['Ada Lovelace', 'Bo Diddley'], fallbackPerson: null });

  assert.strictEqual(content.title, 'Say hey to Ada & Bo today? 👋');
  assert.strictEqual(content.body, nudge.NUDGE_BODY);
  assert.strictEqual(content.data, undefined);
  assert.strictEqual(content.variantIndexToPersist, null);
});

test('buildNudgeContent: zero due + fallback person → rotating single title + focusPerson deep link', () => {
  const content = nudge.buildNudgeContent(
    { dueNames: [], fallbackPerson: { id: 'p_42', name: 'Grace Hopper' } },
    0,
  );

  assert.ok(content.title.includes('Grace'));
  assert.deepStrictEqual(content.data, { focusPerson: 'p_42' });
  assert.strictEqual(content.variantIndexToPersist, 1); // rotated forward from 0, persisted
});

test('buildNudgeContent: nobody due and no fallback → generic fallback title', () => {
  const content = nudge.buildNudgeContent({ dueNames: [], fallbackPerson: null });

  assert.strictEqual(content.title, nudge.NUDGE_FALLBACK_TITLE);
  assert.strictEqual(content.body, nudge.NUDGE_BODY);
  assert.strictEqual(content.variantIndexToPersist, null);
});

// ── Tap routing (mirror dunbar-app/src/lib/notification-routing.ts) ───────────────────────────────
test('routeForNudge: plain Today when no focusPerson, focusPerson query when present', () => {
  assert.strictEqual(nudge.routeForNudge(undefined), '/(tabs)/today');
  assert.strictEqual(nudge.routeForNudge({}), '/(tabs)/today');
  assert.strictEqual(nudge.routeForNudge({ focusPerson: 'p 1&2' }), '/(tabs)/today?focusPerson=p%201%262');
});
