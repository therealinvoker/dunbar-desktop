'use strict';

// Unit tests for lib/autoInfoRequest.js — the safety envelope around the AUTOMATIC "Assistant Request".
//
// This feature is strictly OPT-IN (OFF by default) and sends messages to real people, so these tests
// are mostly about what must NOT happen. The headline case is the ENABLE STAMPEDE: a user with a
// large address book flips the feature on, and must not have their existing contacts texted. Each of
// the four brakes (watermark / settle / burst / rate cap) is asserted to stop that on its own,
// because relying on them collectively is how one gets quietly removed later.

const test = require('node:test');
const assert = require('node:assert');

const {
  SETTLE_MS,
  DAY_MS,
  BURST_MAX_ARRIVALS,
  MAX_PER_DAY,
  MAX_PER_DAY_FIRST_WINDOW,
  FIRST_WINDOW_MS,
  isAutoRequestPreferenceOn,
  resolveAutoRequestActive,
  resolveWatermark,
  dailyCapFor,
  selectAutoRequestTargets,
} = require('../lib/autoInfoRequest');

const NOW = 1_800_000_000_000;

/** A post-watermark friend who has settled and is reachable — eligible unless a test breaks them. */
function person(over = {}) {
  return {
    personId: 'p1',
    name: 'Brian Chen',
    createdAt: NOW - 2 * DAY_MS,
    phone: '+16045550100',
    email: '',
    hasOpenRequest: false,
    hasAnswered: false,
    ...over,
  };
}

// ── The on/off gate ──────────────────────────────────────────────────────────────────────────────

test('preference DEFAULTS OFF when the setting has never been written (strictly opt-in)', () => {
  // The feature sends real messages, so an untouched user must read as OFF — never texts anyone.
  assert.strictEqual(isAutoRequestPreferenceOn(undefined), false);
  assert.strictEqual(isAutoRequestPreferenceOn(null), false);
  assert.strictEqual(isAutoRequestPreferenceOn(''), false);
});

test('only the literal string "true" is on, so opting in is unambiguous', () => {
  assert.strictEqual(isAutoRequestPreferenceOn('true'), true);
  // Near-misses must NOT be read as on — an on state has exactly one representation.
  assert.strictEqual(isAutoRequestPreferenceOn('false'), false);
  assert.strictEqual(isAutoRequestPreferenceOn('True'), false);
  assert.strictEqual(isAutoRequestPreferenceOn('1'), false);
  assert.strictEqual(isAutoRequestPreferenceOn('0'), false);
});

test('active requires BOTH the preference (explicitly on) and an available model', () => {
  assert.deepStrictEqual(resolveAutoRequestActive({ pref: 'true', llm: true }), { active: true, reason: null });
  assert.deepStrictEqual(resolveAutoRequestActive({ pref: 'true', llm: false }), {
    active: false,
    reason: 'no-model',
  });
  // Unset preference is now OFF regardless of model availability.
  assert.deepStrictEqual(resolveAutoRequestActive({ pref: null, llm: true }), {
    active: false,
    reason: 'user-off',
  });
});

test('an explicit opt-out STICKS even once a model becomes available', () => {
  // The whole reason the preference is stored rather than inferred: turning it off must be durable.
  const { active, reason } = resolveAutoRequestActive({ pref: 'false', llm: true });
  assert.strictEqual(active, false);
  assert.strictEqual(reason, 'user-off');
});

test('with no model the feature is inert regardless of preference', () => {
  assert.strictEqual(resolveAutoRequestActive({ pref: 'true', llm: false }).active, false);
  assert.strictEqual(resolveAutoRequestActive({ pref: 'false', llm: false }).active, false);
});

// ── Brake 1: the activation watermark (the upgrade stampede) ──────────────────────────────────────

test('watermark: minted at `now` on first activation, then never moved', () => {
  const fresh = resolveWatermark({ stored: null, now: NOW });
  assert.deepStrictEqual(fresh, { watermarkMs: NOW, established: true });

  // A later pass must adopt the STORED value — re-minting would re-open the back catalogue behind it.
  const later = resolveWatermark({ stored: String(NOW), now: NOW + 30 * DAY_MS });
  assert.deepStrictEqual(later, { watermarkMs: NOW, established: false });

  // A CLEARED watermark ('' — what main.js writes while the feature is off, so opt-in re-mints) reads
  // as "mint fresh". This is what keeps the opt-in promise: turning the switch on starts the eligible
  // window at that moment, not at some watermark left over from the old default-ON era.
  assert.deepStrictEqual(resolveWatermark({ stored: '', now: NOW }), { watermarkMs: NOW, established: true });
  assert.deepStrictEqual(resolveWatermark({ stored: null, now: NOW }), { watermarkMs: NOW, established: true });
});

test('UPGRADE STAMPEDE: a whole existing address book is ineligible at activation', () => {
  // 400 contacts already on file, arriving over years, all long settled and reachable. This is the
  // exact state of a real user upgrading to a build where this feature is on by default.
  const people = Array.from({ length: 400 }, (_, i) =>
    person({ personId: `existing-${i}`, createdAt: NOW - (i + 1) * DAY_MS }),
  );
  const { watermarkMs } = resolveWatermark({ stored: null, now: NOW });

  const { targets, skipped } = selectAutoRequestTargets({ people, watermarkMs, now: NOW });

  assert.deepStrictEqual(targets, [], 'nobody who existed at activation may be contacted');
  assert.strictEqual(skipped.length, 400);
  assert.ok(skipped.every((s) => s.reason === 'pre-watermark'));
});

test('a contact that arrived EXACTLY at the watermark is excluded (strictly-after)', () => {
  // The boundary belongs to "already existed": ties must not be eligible.
  const { targets } = selectAutoRequestTargets({
    people: [person({ createdAt: NOW - 5 * DAY_MS })],
    watermarkMs: NOW - 5 * DAY_MS,
    now: NOW,
  });
  assert.deepStrictEqual(targets, []);
});

test('someone who arrives AFTER the watermark and settles does become eligible', () => {
  // The feature must actually work — otherwise the tests above are satisfied by a broken no-op.
  const { targets } = selectAutoRequestTargets({
    people: [person({ personId: 'new-1', createdAt: NOW - 2 * DAY_MS })],
    watermarkMs: NOW - 10 * DAY_MS,
    now: NOW,
  });
  assert.deepStrictEqual(targets.map((t) => t.personId), ['new-1']);
  assert.strictEqual(targets[0].handle, '+16045550100', 'phone is the outbound handle');
});

// ── Brake 0: the intake ("New Friends") circle ────────────────────────────────────────────────────

test('with intakeCircleKey set, only New-Friends-circle contacts are auto-requested', () => {
  // The real desktop bug: a Messages scan drops new handles (a business, a bot like "Meta AI", an
  // unknown number) into the established `network` circle. They arrive post-watermark and settle, so
  // without this brake they'd be auto-texted. Scoping to the intake circle excludes them entirely.
  const base = { watermarkMs: NOW - 10 * DAY_MS, now: NOW, intakeCircleKey: 'new' };
  const people = [
    person({ personId: 'new-friend', circle: 'new', createdAt: NOW - 2 * DAY_MS }),
    person({ personId: 'network-contact', circle: 'network', createdAt: NOW - 2 * DAY_MS }),
    person({ personId: 'meta-ai', circle: 'network', createdAt: NOW - 3 * DAY_MS }),
  ];
  const { targets, skipped } = selectAutoRequestTargets({ people, ...base });
  assert.deepStrictEqual(
    targets.map((t) => t.personId),
    ['new-friend'],
    'only the intake-circle friend is eligible',
  );
  assert.ok(
    skipped.some((s) => s.personId === 'meta-ai' && s.reason === 'not-new-circle'),
    'established-circle handles are skipped as not-new-circle',
  );
});

test('without intakeCircleKey the circle brake is inert (backward-compatible)', () => {
  // Callers/tests that do not scope by circle must behave exactly as before: circle is ignored.
  const { targets } = selectAutoRequestTargets({
    people: [person({ personId: 'p', circle: 'network', createdAt: NOW - 2 * DAY_MS })],
    watermarkMs: NOW - 10 * DAY_MS,
    now: NOW,
  });
  assert.deepStrictEqual(targets.map((t) => t.personId), ['p']);
});

// ── Brake 2: the settle delay ─────────────────────────────────────────────────────────────────────

test('a just-arrived contact is held until the settle delay elapses', () => {
  const base = { watermarkMs: NOW - 10 * DAY_MS, now: NOW };

  const tooNew = selectAutoRequestTargets({
    people: [person({ createdAt: NOW - (SETTLE_MS - 60_000) })],
    ...base,
  });
  assert.deepStrictEqual(tooNew.targets, []);
  assert.strictEqual(tooNew.skipped[0].reason, 'settling');

  const settled = selectAutoRequestTargets({
    people: [person({ createdAt: NOW - SETTLE_MS })],
    ...base,
  });
  assert.strictEqual(settled.targets.length, 1);
});

test('nothing can be sent in the first day after activation', () => {
  // Combined effect of brakes 1+2: post-watermark arrivals are by definition younger than the
  // watermark, so within SETTLE_MS of activation the eligible set is necessarily empty. This is the
  // window in which a surprised user goes and turns the feature off.
  const activation = NOW;
  const people = [
    person({ personId: 'a', createdAt: activation + 60_000 }),
    person({ personId: 'b', createdAt: activation + 2 * 60 * 60 * 1000 }),
  ];
  for (const t of [activation, activation + 60_000, activation + SETTLE_MS - 1]) {
    const { targets } = selectAutoRequestTargets({ people, watermarkMs: activation, now: t });
    assert.deepStrictEqual(targets, [], `nothing eligible at +${t - activation}ms`);
  }
});

// ── Brake 3: bulk-import burst suppression ────────────────────────────────────────────────────────

test('IMPORT STAMPEDE: a bulk address-book import after activation sends nothing', () => {
  // 300 contacts landing within a couple of minutes of each other = connecting Contacts, not 300
  // people the user met. Every one of them is post-watermark AND fully settled, so ONLY the burst
  // detector can save this case.
  const importedAt = NOW - 3 * DAY_MS;
  const people = Array.from({ length: 300 }, (_, i) =>
    person({ personId: `imported-${i}`, createdAt: importedAt + i * 400 }),
  );

  const { targets, skipped } = selectAutoRequestTargets({
    people,
    watermarkMs: NOW - 10 * DAY_MS,
    now: NOW,
  });

  assert.deepStrictEqual(targets, []);
  assert.ok(skipped.every((s) => s.reason === 'bulk-import'));
});

test('burst suppression is permanent, not merely a delay', () => {
  // A suppressed import must not become eligible weeks later once it has "aged" — otherwise the
  // stampede is postponed rather than prevented.
  const importedAt = NOW - 3 * DAY_MS;
  const people = Array.from({ length: 50 }, (_, i) =>
    person({ personId: `imported-${i}`, createdAt: importedAt + i * 500 }),
  );

  const { targets } = selectAutoRequestTargets({
    people,
    watermarkMs: NOW - 10 * DAY_MS,
    now: NOW + 90 * DAY_MS,
  });

  assert.deepStrictEqual(targets, []);
});

test('a trickle of hand-added friends is NOT treated as a burst', () => {
  // Below the threshold, spread out — this is the case the feature exists for.
  const people = [
    person({ personId: 'x', createdAt: NOW - 6 * DAY_MS }),
    person({ personId: 'y', createdAt: NOW - 4 * DAY_MS }),
    person({ personId: 'z', createdAt: NOW - 2 * DAY_MS }),
  ];

  const { targets } = selectAutoRequestTargets({
    people,
    watermarkMs: NOW - 30 * DAY_MS,
    now: NOW,
    // Past the first-activation window so the steady-state cap applies.
    sentInLastDay: 0,
  });

  assert.ok(targets.length >= 1, 'ordinary new friends stay reachable');
  assert.strictEqual(targets[0].personId, 'x', 'oldest arrival first');
});

test('the burst threshold is the documented boundary', () => {
  const at = NOW - 3 * DAY_MS;
  const build = (n) =>
    Array.from({ length: n }, (_, i) => person({ personId: `c${i}`, createdAt: at + i * 1000 }));
  const base = { watermarkMs: NOW - 30 * DAY_MS, now: NOW, sentInLastDay: 0 };

  const under = selectAutoRequestTargets({ people: build(BURST_MAX_ARRIVALS - 1), ...base });
  const over = selectAutoRequestTargets({ people: build(BURST_MAX_ARRIVALS), ...base });

  assert.ok(under.targets.length > 0, 'just under the threshold is a trickle');
  assert.deepStrictEqual(over.targets, [], 'at the threshold it is an import');
});

// ── Brake 4: the rolling-day rate cap ─────────────────────────────────────────────────────────────

test('first activation is more conservative than steady state', () => {
  const wm = NOW;
  assert.strictEqual(dailyCapFor({ watermarkMs: wm, now: wm + DAY_MS }), MAX_PER_DAY_FIRST_WINDOW);
  assert.strictEqual(dailyCapFor({ watermarkMs: wm, now: wm + FIRST_WINDOW_MS }), MAX_PER_DAY);
  assert.ok(MAX_PER_DAY_FIRST_WINDOW < MAX_PER_DAY, 'the first window must be the stricter one');
});

test('the daily cap bounds a pass even when many people are eligible', () => {
  // Spread arrivals wide enough that the burst detector does NOT fire, so the cap is what limits us.
  const people = Array.from({ length: 12 }, (_, i) =>
    person({ personId: `n${i}`, createdAt: NOW - (i + 2) * DAY_MS }),
  );

  const { targets, skipped } = selectAutoRequestTargets({
    people,
    watermarkMs: NOW - 60 * DAY_MS,
    now: NOW,
    sentInLastDay: 0,
  });

  assert.strictEqual(targets.length, MAX_PER_DAY);
  assert.ok(skipped.some((s) => s.reason === 'rate-capped'));
});

test('sends already made in the trailing day consume the allowance', () => {
  const people = Array.from({ length: 5 }, (_, i) =>
    person({ personId: `n${i}`, createdAt: NOW - (i + 2) * DAY_MS }),
  );
  const base = { people, watermarkMs: NOW - 60 * DAY_MS, now: NOW };

  assert.strictEqual(selectAutoRequestTargets({ ...base, sentInLastDay: MAX_PER_DAY - 1 }).targets.length, 1);
  assert.strictEqual(selectAutoRequestTargets({ ...base, sentInLastDay: MAX_PER_DAY }).targets.length, 0);
  assert.strictEqual(selectAutoRequestTargets({ ...base, sentInLastDay: 999 }).targets.length, 0);
});

// ── Never ask the wrong person ────────────────────────────────────────────────────────────────────

test('people already asked, mid-request, or already answered are skipped', () => {
  const base = { watermarkMs: NOW - 30 * DAY_MS, now: NOW };

  const alreadyAsked = selectAutoRequestTargets({
    people: [person({ personId: 'p1' })],
    alreadyRequested: ['p1'],
    ...base,
  });
  assert.deepStrictEqual(alreadyAsked.targets, []);
  assert.strictEqual(alreadyAsked.skipped[0].reason, 'already-requested');

  const open = selectAutoRequestTargets({ people: [person({ hasOpenRequest: true })], ...base });
  assert.strictEqual(open.skipped[0].reason, 'request-open');

  const answered = selectAutoRequestTargets({ people: [person({ hasAnswered: true })], ...base });
  assert.strictEqual(answered.skipped[0].reason, 'already-answered');
});

test('a contact with no phone or email is skipped rather than half-sent', () => {
  const { targets, skipped } = selectAutoRequestTargets({
    people: [person({ phone: '', email: '' })],
    watermarkMs: NOW - 30 * DAY_MS,
    now: NOW,
  });
  assert.deepStrictEqual(targets, []);
  assert.strictEqual(skipped[0].reason, 'no-handle');
});

test('email is used when there is no phone', () => {
  const { targets } = selectAutoRequestTargets({
    people: [person({ phone: '', email: 'brian@example.com' })],
    watermarkMs: NOW - 30 * DAY_MS,
    now: NOW,
  });
  assert.strictEqual(targets[0].handle, 'brian@example.com');
});

test('malformed input can never produce a target', () => {
  // A missing/garbled watermark or arrival time must fail CLOSED, not default to "eligible".
  assert.deepStrictEqual(selectAutoRequestTargets({}).targets, []);
  assert.deepStrictEqual(
    selectAutoRequestTargets({ people: [person()], watermarkMs: NaN, now: NOW }).targets,
    [],
  );
  assert.deepStrictEqual(
    selectAutoRequestTargets({
      people: [person({ createdAt: undefined })],
      watermarkMs: NOW - DAY_MS,
      now: NOW,
    }).targets,
    [],
  );
});
