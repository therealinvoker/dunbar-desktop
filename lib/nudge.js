'use strict';

// Pure daily-nudge selection + copy logic for the desktop, ported 1:1 from the mobile app so the
// desktop notification's CONTENT and DUE-COUNT SEMANTICS match the phone exactly. No Electron, no DB,
// no I/O — everything here is deterministic and unit-tested against the mobile assertions.
//
// DUPLICATION NOTE (mirrors the same pattern as lib/appdb.js): the phone owns this logic in
// TypeScript (dunbar-app/src/lib/{rhythm.ts,nudge-copy.ts,notification-routing.ts,broadcast.ts,
// format.ts}); the desktop is plain Node and can't import that TS, so this is a faithful mirror.
// If you change the phone's selection/copy logic, mirror it here (and vice-versa). The unit tests in
// test/nudge.test.js pin the two together.

// ── Rhythm constants (mirror dunbar-app/src/lib/rhythm.ts) ────────────────────────────────────────
const DAY_MS = 24 * 60 * 60 * 1000;

/** How many days each cadence WORD allows between reach-outs (fallback when no interval is set). */
const CADENCE_DAYS = { Weekly: 7, Monthly: 30, Quarterly: 90, Yearly: 365 };

/** A reach-out becomes a nudge once rhythm progress crosses this line. */
const NUDGE_THRESHOLD = 0.85;
const APPROACHING_THRESHOLD = 0.5;

/** Min closeness score for a "Never"-cadence person to be blended into the reconnect feed. */
const SIGNAL_BLEND_MIN_SCORE = 40;

/** Progress delta below which two same-circle people are a near-tie (day-salted rotation). */
const NEAR_TIE_EPSILON = 0.1;

/** The built-in circle keys, closest → most distant. */
const BUILTIN_CIRCLE_ORDER = ['inner', 'close', 'friends', 'acquaintances', 'network'];

/** The special intake ("New") circle key — always excluded from reconnect selection. */
const INTAKE_CIRCLE_KEY = 'new';

function cadenceToIntervalDays(cadence) {
  return CADENCE_DAYS[cadence] !== undefined ? CADENCE_DAYS[cadence] : 0;
}

/** The effective reach-out interval: explicit intervalDays (incl. 0 = Never) else the cadence word. */
function rhythmIntervalDays(input) {
  return input.intervalDays !== undefined ? input.intervalDays : cadenceToIntervalDays(input.cadence);
}

/** Whole days between a past timestamp and now (never negative). */
function daysSince(timestampMs, now) {
  return Math.max(0, Math.floor(((now === undefined ? Date.now() : now) - timestampMs) / DAY_MS));
}

/** Raw progress toward the next reach-out. 0 = just connected, 1 = exactly due, >1 = overdue. */
function rhythmProgress(input) {
  const interval = rhythmIntervalDays(input);
  if (interval <= 0) return 0; // Never ⇒ never due
  const phase = input.phase && input.phase > 0 ? input.phase : 0;
  return Math.max(0, input.lastContactDays / interval + phase);
}

/** Stable string hash → [0,1). Deterministic FNV-1a; used for day-salted near-tie breaks. */
function hashUnit(key) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

/** A key → order-index rank map (closest = 0), for urgency/diversity ordering. */
function circleRank(keys) {
  const rank = {};
  keys.forEach((k, i) => {
    rank[k] = i;
  });
  return rank;
}

function rankOf(circle, rank) {
  const r = rank[circle];
  return r === undefined ? Number.MAX_SAFE_INTEGER : r;
}

/** Within one circle: higher progress wins, but near-ties break via a day-salted hash. */
function byProgressWithDayRotation(a, b, dayKey) {
  const progA = rhythmProgress(a);
  const progB = rhythmProgress(b);
  if (Math.abs(progA - progB) < NEAR_TIE_EPSILON) {
    return hashUnit(b.id + dayKey) - hashUnit(a.id + dayKey);
  }
  return progB - progA;
}

/** Urgency with same-circle near-tie day rotation (for the nudge fill pass). */
function byUrgencyWithDay(a, b, dayKey, rank) {
  const rankDiff = rankOf(a.circle, rank) - rankOf(b.circle, rank);
  if (rankDiff !== 0) return rankDiff;
  return byProgressWithDayRotation(a, b, dayKey);
}

/**
 * The day's ~3 reach-out nudges: due-or-overdue people, diversified across circles then filled by
 * urgency. Mirror of `selectNudges` in rhythm.ts.
 */
function selectNudges(people, limit = 3, options = {}) {
  const dayKey = options.dayKey || (options.now || new Date()).toDateString();
  const order = options.circleOrder || BUILTIN_CIRCLE_ORDER;
  const rank = circleRank(order);
  const due = people.filter((p) => rhythmProgress(p) >= NUDGE_THRESHOLD);
  const picked = [];
  const pickedIds = new Set();

  // Diversity pass: one most-urgent person per circle, closest first.
  for (const circle of order) {
    if (picked.length >= limit) break;
    const candidates = due.filter((p) => p.circle === circle && !pickedIds.has(p.id));
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => byProgressWithDayRotation(a, b, dayKey));
    const best = candidates[0];
    picked.push(best);
    pickedIds.add(best.id);
  }

  // Fill pass: remaining slots by pure urgency (with near-tie day rotation).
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

/** Whether a person is "cadence-satisfied" (real reach-out AND comfortably in rhythm). */
function isCadenceSatisfied(input) {
  if (!input.hasRealContact) return false;
  return rhythmProgress(input) < APPROACHING_THRESHOLD;
}

/** Whether a "Never"-cadence person is high-signal enough to blend into the reconnect feed. */
function isSignalBlendCandidate(input) {
  if (input.circle === INTAKE_CIRCLE_KEY) return false;
  const interval =
    input.intervalDays !== undefined
      ? input.intervalDays
      : input.cadence !== undefined
        ? cadenceToIntervalDays(input.cadence)
        : 0;
  return interval <= 0 && (input.score || 0) >= SIGNAL_BLEND_MIN_SCORE;
}

/** Reconnect-feed tier: needs-attention (0), high-signal blend (1), cadence-satisfied (2). */
function reconnectTier(p) {
  if (isSignalBlendCandidate(p)) return 1;
  return isCadenceSatisfied(p) ? 2 : 0;
}

/** The full reconnect-feed order once daily nudges are done. Mirror of `selectReconnectFeed`. */
function selectReconnectFeed(people, excludeIds = []) {
  const exclude = new Set(excludeIds);
  const visible = people.filter((p) => !exclude.has(p.id));
  const eligible = visible.filter(
    (p) => rhythmIntervalDays(p) > 0 || isSignalBlendCandidate(p),
  );

  if (eligible.length === 0) {
    // Always-surface fallback: top-ranked by score, longest-since-contact next, intake excluded.
    return visible
      .filter((p) => p.circle !== INTAKE_CIRCLE_KEY)
      .sort((a, b) => {
        const scoreDiff = (b.score || 0) - (a.score || 0);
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
      const scoreDiff = (b.score || 0) - (a.score || 0);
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
 * The single source of truth behind BOTH Today's rhythm section and the daily notification. Mirror
 * of `selectDailyNudgeTargets` in rhythm.ts:
 *  - `due`: the day's rhythm nudges (`selectNudges`) — the small "due today" set, NOT the backlog.
 *  - `fallback`: when NOBODY is due, the single top high-signal reconnect person (or null).
 */
function selectDailyNudgeTargets(people, options) {
  const due = selectNudges(people, 3, options);
  if (due.length > 0) return { due, fallback: null };
  const fallback = selectReconnectFeed(people).find((p) => isSignalBlendCandidate(p)) || null;
  return { due: [], fallback };
}

// ── Nudge copy (mirror dunbar-app/src/lib/nudge-copy.ts) ──────────────────────────────────────────
const NUDGE_BODY = 'A quick note is plenty to stay close.';
const NUDGE_FALLBACK_TITLE = 'A few friends would love to hear from you.';
const SINGLE_NUDGE_TITLES = [
  'Miss {Name}? A quick hi goes a long way.',
  "It's been a while — say hey to {Name}? 👋",
  '{Name} would love to hear from you.',
  'Got a sec? Send {Name} a quick hello.',
  "Today's a good day to check in on {Name}.",
  'Keep the thread alive with {Name} 💬',
  'A little hello to {Name} could make their day.',
  "{Name}'s just one message away.",
  'No big deal — just a quick hi to {Name}? 👋',
  'When did you last catch up with {Name}? Maybe now. ☕',
];
const NO_VARIANT = -1;

/** Build the nudge title from due-today first names, count-based. Mirror of `buildNudgeTitle`. */
function buildNudgeTitle(names, opts = {}) {
  const clean = names.map((n) => n.trim()).filter(Boolean);

  if (clean.length === 0) {
    return { title: NUDGE_FALLBACK_TITLE, variantIndex: NO_VARIANT };
  }

  if (clean.length === 1) {
    const last = opts.lastVariantIndex;
    const prev =
      typeof last === 'number' && last >= 0 && last < SINGLE_NUDGE_TITLES.length ? last : NO_VARIANT;
    const variantIndex = (prev + 1) % SINGLE_NUDGE_TITLES.length;
    const title = SINGLE_NUDGE_TITLES[variantIndex].replace(/\{Name\}/g, clean[0]);
    return { title, variantIndex };
  }

  if (clean.length === 2) {
    return { title: `Say hey to ${clean[0]} & ${clean[1]} today? 👋`, variantIndex: NO_VARIANT };
  }

  const more = clean.length - 2;
  return {
    title: `${clean[0]}, ${clean[1]} & ${more} more are just a hello away.`,
    variantIndex: NO_VARIANT,
  };
}

// ── First-name extraction (mirror dunbar-app/src/lib/format.ts + broadcast.ts) ────────────────────
const FALLBACK_FIRST_NAME = 'there';
const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'sir', 'madam', 'mx', 'rev', 'fr']);
const EMAIL_TOKEN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function unwrapEmailToken(token) {
  return token.replace(/^[<"']+/, '').replace(/[>"']+$/, '');
}

function stripNameQualifiers(raw) {
  let s = raw.trim();
  const at = s.indexOf(' @ ');
  if (at >= 0) s = s.slice(0, at).trim();
  let prev;
  do {
    prev = s;
    s = s.replace(/[([{][^)\]}]*[)\]}]\s*$/, '').trim();
  } while (s !== prev);
  return s;
}

/** Ordered name tokens with original casing preserved. Mirror of `personNameParts`. */
function personNameParts(raw) {
  if (!raw) return [];
  let s = stripNameQualifiers(raw);

  // "Last, First [Middle]" → "First [Middle] Last" (only the classic single-surname form).
  const comma = s.indexOf(',');
  if (comma >= 0) {
    const before = s.slice(0, comma).trim();
    const after = s.slice(comma + 1).trim();
    if (before && after && !before.includes(' ')) s = `${after} ${before}`;
  }

  let parts = s
    .split(/\s+/)
    .filter((t) => !EMAIL_TOKEN.test(unwrapEmailToken(t)))
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ''))
    .filter(Boolean);
  while (parts.length > 1 && HONORIFICS.has(parts[0].toLowerCase().replace(/\./g, ''))) {
    parts = parts.slice(1);
  }
  while (parts.length > 1 && parts[parts.length - 1].replace(/[^A-Za-z]/g, '').length < 2) {
    parts = parts.slice(0, -1);
  }
  return parts;
}

/** A member's first name for personalization. Mirror of `firstNameOf`. */
function firstNameOf(name) {
  const parts = personNameParts(name);
  return parts[0] !== undefined ? parts[0] : FALLBACK_FIRST_NAME;
}

// ── Notification content builder (mirror dunbar-app/src/lib/notifications.ts resolveNudgeContent) ──

/**
 * Build the daily nudge content purely from the notification DATA + the last rotation variant. This
 * is the pure heart of the mobile `resolveNudgeContent`: I/O (reading people, reading/writing the
 * rotation setting) is done by the caller in notifications.js.
 *
 * @param {{ dueNames: string[], fallbackPerson: { id: string, name: string } | null }} data
 * @param {number|undefined} lastVariantIndex  previously-persisted single-person variant (no-repeat)
 * @returns {{ title: string, body: string, data?: { focusPerson: string }, variantIndexToPersist: number|null }}
 *   `variantIndexToPersist` is the rotating variant the caller should store, or null when nothing
 *   rotating was chosen (the 0/2/3+ cases).
 */
function buildNudgeContent(data, lastVariantIndex) {
  const { dueNames, fallbackPerson } = data;

  if (dueNames.length > 0) {
    const names = dueNames.map((n) => firstNameOf(n));
    const { title, variantIndex } = buildNudgeTitle(names, { lastVariantIndex });
    return {
      title,
      body: NUDGE_BODY,
      variantIndexToPersist: variantIndex >= 0 ? variantIndex : null,
    };
  }

  if (fallbackPerson) {
    const { title, variantIndex } = buildNudgeTitle([firstNameOf(fallbackPerson.name)], {
      lastVariantIndex,
    });
    return {
      title,
      body: NUDGE_BODY,
      data: { focusPerson: fallbackPerson.id },
      variantIndexToPersist: variantIndex >= 0 ? variantIndex : null,
    };
  }

  return { title: NUDGE_FALLBACK_TITLE, body: NUDGE_BODY, variantIndexToPersist: null };
}

// ── Tap routing (mirror dunbar-app/src/lib/notification-routing.ts) ───────────────────────────────
const NUDGE_TAP_ROUTE = '/(tabs)/today';

/**
 * The in-app route a tapped daily-nudge notification opens. When it carries a `focusPerson` payload
 * (the zero-due, high-signal fallback), Today opens focused on that person's card via a query param —
 * exactly like `routeForNotificationResponse` on mobile.
 */
function routeForNudge(payload) {
  const focusPerson = payload && payload.focusPerson;
  if (typeof focusPerson === 'string' && focusPerson.length > 0) {
    return `${NUDGE_TAP_ROUTE}?focusPerson=${encodeURIComponent(focusPerson)}`;
  }
  return NUDGE_TAP_ROUTE;
}

module.exports = {
  // constants
  DAY_MS,
  CADENCE_DAYS,
  NUDGE_THRESHOLD,
  APPROACHING_THRESHOLD,
  SIGNAL_BLEND_MIN_SCORE,
  BUILTIN_CIRCLE_ORDER,
  INTAKE_CIRCLE_KEY,
  NUDGE_BODY,
  NUDGE_FALLBACK_TITLE,
  SINGLE_NUDGE_TITLES,
  NO_VARIANT,
  NUDGE_TAP_ROUTE,
  // rhythm
  daysSince,
  hashUnit,
  rhythmIntervalDays,
  rhythmProgress,
  cadenceToIntervalDays,
  circleRank,
  selectNudges,
  isCadenceSatisfied,
  isSignalBlendCandidate,
  selectReconnectFeed,
  selectDailyNudgeTargets,
  // copy + names
  buildNudgeTitle,
  firstNameOf,
  personNameParts,
  // content + routing
  buildNudgeContent,
  routeForNudge,
};
