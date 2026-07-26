'use strict';

// Plain-Node port of the rhythm/overdue math that lives in TypeScript at
// dunbar-app/src/lib/rhythm.ts. The desktop main process is plain CommonJS and CANNOT import that
// TS (or the repository.ts derivations that build on it), so this is a faithful, dependency-free
// mirror of the SUBSET the read-only MCP tools need: cadence → interval, days-since, rhythm
// progress, overdue/drifting predicates, and the daily-nudge / drifting / reconnect selectors.
//
// DUPLICATION NOTE (same contract as appdb.js ↔ ddl.ts): the phone owns this logic in TS; if the
// rhythm rules change there, mirror them here. The co-located test (test/rhythm.test.js) mirrors
// dunbar-app/src/lib/rhythm.test.ts so behavioural drift is caught. Only the small pieces this port
// depends on from lib/circles.ts (BUILTIN_CIRCLE_ORDER, INTAKE_CIRCLE_KEY, circleRank) are inlined
// below rather than ported wholesale.

const DAY_MS = 24 * 60 * 60 * 1000;

// ── Inlined from dunbar-app/src/lib/circles.ts (only what rhythm needs) ─────────────────────────
/** The built-in circle keys, closest → most distant. */
const BUILTIN_CIRCLE_ORDER = ['inner', 'close', 'friends', 'acquaintances', 'network'];

/** The special intake circle key — newly-added device contacts land here. */
const INTAKE_CIRCLE_KEY = 'new';

/** A key → order-index rank map (closest = 0), for urgency/diversity ordering. */
function circleRank(keys) {
  const rank = {};
  keys.forEach((k, i) => {
    rank[k] = i;
  });
  return rank;
}

// ── Cadence → interval ──────────────────────────────────────────────────────────────────────────
/** How many days each cadence allows between reach-outs. */
const CADENCE_DAYS = {
  Weekly: 7,
  Monthly: 30,
  Quarterly: 90,
  Yearly: 365,
};

/**
 * A reach-out becomes a nudge once rhythm progress crosses this line; below the approaching line a
 * relationship is comfortably in rhythm.
 */
const NUDGE_THRESHOLD = 0.85;
const APPROACHING_THRESHOLD = 0.5;

/**
 * Minimum closeness `score` for a high-signal "Never"-cadence person to be blended into the
 * reconnect feed despite having no reach-out cadence (mirrors the "friends" band, >= 40).
 */
const SIGNAL_BLEND_MIN_SCORE = 40;

function cadenceToIntervalDays(cadence) {
  return CADENCE_DAYS[cadence];
}

/**
 * The effective reach-out interval: the user's custom value (including an explicit `0` = Never),
 * else the categorical cadence. `<= 0` means Never.
 */
function rhythmIntervalDays(input) {
  return input.intervalDays !== undefined ? input.intervalDays : cadenceToIntervalDays(input.cadence);
}

/** Whole days between a past timestamp and now (never negative). */
function daysSince(timestampMs, now = Date.now()) {
  return Math.max(0, Math.floor((now - timestampMs) / DAY_MS));
}

/**
 * Raw progress toward the next reach-out. 0 = just connected, 1 = exactly due, >1 = overdue. Not
 * clamped, so it can be used for sorting urgency.
 */
function rhythmProgress(input) {
  const interval = rhythmIntervalDays(input);
  if (interval <= 0) return 0; // Never ⇒ never due
  const phase = input.phase && input.phase > 0 ? input.phase : 0;
  return Math.max(0, input.lastContactDays / interval + phase);
}

/** Progress clamped to 0..1 for bar rendering. */
function displayProgress(input) {
  return Math.min(1, rhythmProgress(input));
}

/**
 * Whether the reach-out interval has fully elapsed since the anchor — genuinely past due.
 * Phase-FREE (see rhythm.ts): overdue iff whole days since the anchor >= the effective interval;
 * "Never" (interval <= 0) is never overdue.
 */
function isOverdue(input) {
  const interval = rhythmIntervalDays(input);
  if (interval <= 0) return false; // Never ⇒ never overdue
  return input.lastContactDays >= interval;
}

/** Intent-named wrapper over isOverdue for a live person shape. */
function isPersonOverdue(person) {
  return isOverdue(person);
}

/** Whole days a person is past due (0 when still in rhythm or Never). */
function daysOverdue(input) {
  const interval = rhythmIntervalDays(input);
  if (interval <= 0) return 0;
  return Math.max(0, input.lastContactDays - interval);
}

function rhythmStatus(input) {
  const p = rhythmProgress(input);
  if (p >= 1) return 'overdue';
  if (p >= NUDGE_THRESHOLD) return 'due';
  if (p >= APPROACHING_THRESHOLD) return 'approaching';
  return 'in-rhythm';
}

/** A short status note + tone for cards, derived live from rhythm. */
function deriveNote(input) {
  switch (rhythmStatus(input)) {
    case 'overdue':
      return { note: "It's been a while", tone: 'warm' };
    case 'due':
      return { note: 'Coming due', tone: 'warm' };
    case 'approaching':
      return { note: 'On track', tone: 'calm' };
    default:
      return { note: 'In rhythm', tone: 'calm' };
  }
}

/**
 * Progress delta below which two same-circle people are treated as a near-tie and broken by a
 * day-salted hash so the winner rotates across calendar days.
 */
const NEAR_TIE_EPSILON = 0.1;

/**
 * Whether a person is "cadence-satisfied" for the reconnect feed: they've had a REAL reach-out AND
 * are still comfortably in rhythm. A never-contacted-yet person is never satisfied.
 */
function isCadenceSatisfied(input) {
  if (!input.hasRealContact) return false;
  return rhythmProgress(input) < APPROACHING_THRESHOLD;
}

/**
 * Whether a person is a high-signal contact worth blending into the reconnect feed even though
 * their cadence is "Never" (interval <= 0). Blended by SIGNAL (closeness score), not circle key.
 * The intake ("new") staging circle is always excluded.
 */
function isSignalBlendCandidate(input) {
  if (input.circle === INTAKE_CIRCLE_KEY) return false;
  const interval =
    input.intervalDays !== undefined
      ? input.intervalDays
      : input.cadence !== undefined
        ? cadenceToIntervalDays(input.cadence)
        : 0;
  return interval <= 0 && (input.score ?? 0) >= SIGNAL_BLEND_MIN_SCORE;
}

/** Stable string hash → [0,1). Deterministic; used for day-salted near-tie breaks. */
function hashUnit(key) {
  let h = 2166136261; // FNV-1a
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

function rankOf(circle, rank) {
  const r = rank[circle];
  return r === undefined ? Number.MAX_SAFE_INTEGER : r;
}

/** Order people by how much they need a reach-out: closer circles first, then most overdue. */
function byUrgency(a, b, rank) {
  const rankDiff = rankOf(a.circle, rank) - rankOf(b.circle, rank);
  if (rankDiff !== 0) return rankDiff;
  return rhythmProgress(b) - rhythmProgress(a);
}

/** Within one circle: higher progress wins, near-ties break via a day-salted hash. */
function byProgressWithDayRotation(a, b, dayKey) {
  const progA = rhythmProgress(a);
  const progB = rhythmProgress(b);
  if (Math.abs(progA - progB) < NEAR_TIE_EPSILON) {
    return hashUnit(b.id + dayKey) - hashUnit(a.id + dayKey);
  }
  return progB - progA;
}

function byUrgencyWithDay(a, b, dayKey, rank) {
  const rankDiff = rankOf(a.circle, rank) - rankOf(b.circle, rank);
  if (rankDiff !== 0) return rankDiff;
  return byProgressWithDayRotation(a, b, dayKey);
}

/**
 * The day's ~3 reach-out nudges: due-or-overdue people, diversified across circles then filled by
 * urgency. Faithful port of selectNudges in rhythm.ts.
 */
function selectNudges(people, limit = 3, options) {
  const dayKey = options?.dayKey ?? (options?.now ?? new Date()).toDateString();
  const order = options?.circleOrder ?? BUILTIN_CIRCLE_ORDER;
  const rank = circleRank(order);
  const due = people.filter((p) => rhythmProgress(p) >= NUDGE_THRESHOLD);
  const picked = [];
  const pickedIds = new Set();

  for (const circle of order) {
    if (picked.length >= limit) break;
    const candidates = due.filter((p) => p.circle === circle && !pickedIds.has(p.id));
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => byProgressWithDayRotation(a, b, dayKey));
    const best = candidates[0];
    picked.push(best);
    pickedIds.add(best.id);
  }

  if (picked.length < limit) {
    const remaining = due
      .filter((p) => !pickedIds.has(p.id))
      .sort((a, b) => byUrgencyWithDay(a, b, dayKey, rank));
    for (const person of remaining) {
      if (picked.length >= limit) break;
      picked.push(person);
      pickedIds.add(person.id);
    }
  }

  return picked;
}

/** "Also worth a hello" — approaching due but not yet a nudge. */
function selectAlsoThisWeek(people, excludeIds = [], limit = 4) {
  const exclude = new Set(excludeIds);
  return people
    .filter((p) => {
      const prog = rhythmProgress(p);
      return prog >= APPROACHING_THRESHOLD && prog < NUDGE_THRESHOLD && !exclude.has(p.id);
    })
    .sort((a, b) => rhythmProgress(b) - rhythmProgress(a))
    .slice(0, limit);
}

/**
 * Reconnect-feed tier for the three-tier sort: needs-attention (0), high-signal blend (1), then
 * cadence-satisfied (2).
 */
function reconnectTier(p) {
  if (isSignalBlendCandidate(p)) return 1;
  return isCadenceSatisfied(p) ? 2 : 0;
}

/** The full "reconnect feed" order for the Today deck. Faithful port of selectReconnectFeed. */
function selectReconnectFeed(people, excludeIds = []) {
  const exclude = new Set(excludeIds);
  const visible = people.filter((p) => !exclude.has(p.id));
  const eligible = visible.filter((p) => rhythmIntervalDays(p) > 0 || isSignalBlendCandidate(p));

  if (eligible.length === 0) {
    return visible
      .filter((p) => p.circle !== INTAKE_CIRCLE_KEY)
      .sort((a, b) => {
        const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
        const contactDiff = b.lastContactDays - a.lastContactDays;
        if (contactDiff !== 0) return contactDiff;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
  }

  return eligible.sort((a, b) => {
    const tierDiff = reconnectTier(a) - reconnectTier(b);
    if (tierDiff !== 0) return tierDiff;
    if (isSignalBlendCandidate(a) && isSignalBlendCandidate(b)) {
      const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    const progDiff = rhythmProgress(b) - rhythmProgress(a);
    if (progDiff !== 0) return progDiff;
    const contactDiff = b.lastContactDays - a.lastContactDays;
    if (contactDiff !== 0) return contactDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * The daily-notification target set, computed from the SAME selectNudges that feeds Today's rhythm
 * section. `due` is the ~3 rhythm nudges; `fallback` is the single top high-signal reconnect person
 * when nobody is due (else null). Faithful port of selectDailyNudgeTargets.
 */
function selectDailyNudgeTargets(people, options) {
  const due = selectNudges(people, 3, options);
  if (due.length > 0) return { due, fallback: null };
  const fallback = selectReconnectFeed(people).find((p) => isSignalBlendCandidate(p)) ?? null;
  return { due: [], fallback };
}

/** Whether a relationship has drifted — due or overdue for a reach-out. */
function isDrifting(input) {
  return rhythmProgress(input) >= NUDGE_THRESHOLD;
}

/** Everyone who is drifting (due or overdue), most-urgent first. */
function selectDrifting(people, circleOrder = BUILTIN_CIRCLE_ORDER) {
  const rank = circleRank(circleOrder);
  return people.filter((p) => isDrifting(p)).sort((a, b) => byUrgency(a, b, rank));
}

/** Count of relationships that are due or overdue (drifting away). */
function driftingCount(people) {
  return people.filter((p) => isDrifting(p)).length;
}

module.exports = {
  DAY_MS,
  BUILTIN_CIRCLE_ORDER,
  INTAKE_CIRCLE_KEY,
  CADENCE_DAYS,
  NUDGE_THRESHOLD,
  APPROACHING_THRESHOLD,
  SIGNAL_BLEND_MIN_SCORE,
  circleRank,
  cadenceToIntervalDays,
  rhythmIntervalDays,
  daysSince,
  rhythmProgress,
  displayProgress,
  isOverdue,
  isPersonOverdue,
  daysOverdue,
  rhythmStatus,
  deriveNote,
  isCadenceSatisfied,
  isSignalBlendCandidate,
  hashUnit,
  selectNudges,
  selectAlsoThisWeek,
  selectReconnectFeed,
  selectDailyNudgeTargets,
  isDrifting,
  selectDrifting,
  driftingCount,
};
