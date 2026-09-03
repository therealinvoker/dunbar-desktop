'use strict';

// AUTO INFO-REQUEST (pure) — decides (a) whether the automatic "Assistant Request" is active at all
// and (b) which newly-arrived friends are eligible for one right now.
//
// This feature SENDS MESSAGES TO REAL PEOPLE with no per-message confirmation. It is strictly
// OPT-IN and OFF BY DEFAULT (see {@link isAutoRequestPreferenceOn}): nothing runs until the user
// knowingly enables it. Everything in here exists to make that safe even after they do, so read the
// invariants before changing a number.
//
// ── The failure mode this is built against ──────────────────────────────────────────────────────
// A user enables the feature while already holding a large address book. If "new contact" meant "a
// contact we haven't asked yet", flipping it on would text their ENTIRE address book. Four
// independent brakes prevent that, and a target must clear ALL of them:
//
//   1. WATERMARK (the load-bearing one). The first time the feature is observed active we persist
//      `now` as a watermark and never move it. Only people whose arrival (`createdAt`) is STRICTLY
//      AFTER that instant are ever eligible. Everyone who existed at activation — however they got
//      there, whether from Contacts, a sync, or a hand add — is permanently ineligible. So the
//      upgrade itself can reach NOBODY: at watermark time the eligible set is empty by construction.
//   2. SETTLE DELAY. A person must have been on file for {@link SETTLE_MS} before they can be
//      messaged. Nothing can go out in the first day after activation, which is the window in which
//      a surprised user would go and switch this off. It also means a mis-imported contact deleted
//      the same day is never contacted.
//   3. BURST SUPPRESSION. Arrivals are clustered by time; a cluster of {@link BURST_MAX_ARRIVALS} or
//      more people within {@link BURST_WINDOW_MS} is a BULK IMPORT, not people you met, and the whole
//      cluster is dropped permanently. Connecting Contacts after activation therefore sends nothing.
//      A hand-added friend is a trickle and survives.
//   4. RATE CAP. At most {@link MAX_PER_DAY} sends per rolling day, and only
//      {@link MAX_PER_DAY_FIRST_WINDOW} per day for the first {@link FIRST_WINDOW_MS} after the
//      watermark. Even if every brake above were somehow defeated at once, the blast radius is a
//      couple of messages a day rather than an address book.
//
// The brakes are deliberately redundant: any ONE of them alone is enough to stop the upgrade
// stampede. This module is side-effect-free — it reads no DB and no clock — so all of it unit-tests
// against synthetic rows and an injected `now`.

/** Persisted (synced `settings`) key for the user's own on/off choice. Unset = ON (see below). */
const AUTO_REQUEST_ENABLED_KEY = 'assistant_auto_request_enabled';

/**
 * Persisted key for the activation watermark (epoch ms, stored as TEXT like every other setting).
 * Written ONCE, the first time the feature is seen active, and never rewritten — a watermark that
 * could move forward would re-open the whole back catalogue behind it.
 */
const AUTO_REQUEST_WATERMARK_KEY = 'assistant_auto_request_watermark_ms';

/**
 * The intake ("New Friends") circle key — mirrors the app's `INTAKE_CIRCLE_KEY`. Auto-requests
 * target ONLY this circle: the ice-breaker is for genuinely NEW intake friends, never people who
 * already sit in an established tier (`network`, etc.). Without this, a Messages scan that surfaces
 * any new handle — a business, an unknown number, even the "Meta AI" bot — into `network` would be
 * auto-texted "Hi, this is …'s assistant" just for having arrived after the watermark. The brake in
 * {@link selectAutoRequestTargets} only applies when the caller passes `intakeCircleKey` (so the
 * pure function stays backward-compatible for callers/tests that don't scope by circle).
 */
const INTAKE_CIRCLE_KEY = 'new';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A person must be on file this long before they can be auto-messaged (brake 2). */
const SETTLE_MS = DAY_MS;

/** Arrivals within this span of each other are treated as one arrival cluster (brake 3). */
const BURST_WINDOW_MS = 60 * 60 * 1000;

/** A cluster of this many arrivals (or more) is a bulk import and is dropped wholesale (brake 3). */
const BURST_MAX_ARRIVALS = 5;

/** Steady-state ceiling on automatic sends per rolling day (brake 4). */
const MAX_PER_DAY = 2;

/** How long after the watermark the stricter first-activation ceiling applies (brake 4). */
const FIRST_WINDOW_MS = 7 * DAY_MS;

/** Ceiling on automatic sends per rolling day during {@link FIRST_WINDOW_MS} (brake 4). */
const MAX_PER_DAY_FIRST_WINDOW = 1;

/**
 * PURE: the user's stored preference, which DEFAULTS OFF when unset (strictly OPT-IN).
 *
 * ONLY the literal string `'true'` turns the feature on; every other value — including unset
 * (`null`/`undefined`/`''`) — is off. This is deliberate: the feature SENDS MESSAGES TO REAL PEOPLE
 * with no per-message confirmation, so it must never run until the user has knowingly enabled it
 * (via the "Turn on" switch in New Friends, or the Settings ▸ Assistant toggle). An absent row means
 * "never asked for", which is OFF.
 *
 * @param {unknown} raw the stored setting value (`null`/`undefined` when unset)
 * @returns {boolean}
 */
function isAutoRequestPreferenceOn(raw) {
  return String(raw == null ? '' : raw) === 'true';
}

/**
 * PURE: is the automatic request path active right now?
 *
 * `active = userPreference (default ON) AND an on-device model is available`. The model term is the
 * caller's `llm`, which MUST come from the existing `app-capabilities` gate (the selected provider's
 * own `isAvailable()`) — this module deliberately does not form a second opinion about what "a model
 * is enabled" means.
 *
 * @param {{pref?:unknown, llm?:boolean}} o
 * @returns {{active:boolean, reason:string|null}} `reason` is a non-PII code for the debug log
 */
function resolveAutoRequestActive({ pref, llm } = {}) {
  if (!isAutoRequestPreferenceOn(pref)) return { active: false, reason: 'user-off' };
  if (!llm) return { active: false, reason: 'no-model' };
  return { active: true, reason: null };
}

/**
 * PURE: read the persisted watermark, or mint `now` as a fresh one.
 *
 * `established:true` means the caller MUST persist `watermarkMs` before acting on any selection —
 * otherwise the next launch mints a later watermark and the people who arrived in between would
 * silently become eligible.
 *
 * @param {{stored?:unknown, now:number}} o
 * @returns {{watermarkMs:number, established:boolean}}
 */
function resolveWatermark({ stored, now } = {}) {
  const parsed = Number(stored);
  if (Number.isFinite(parsed) && parsed > 0) return { watermarkMs: parsed, established: false };
  return { watermarkMs: Number(now), established: true };
}

/**
 * PURE: the per-rolling-day ceiling in force at `now` — the stricter first-activation cap while we
 * are still inside {@link FIRST_WINDOW_MS} of the watermark, the steady-state cap after that.
 *
 * @param {{watermarkMs:number, now:number}} o
 * @returns {number}
 */
function dailyCapFor({ watermarkMs, now } = {}) {
  const w = Number(watermarkMs);
  const t = Number(now);
  if (!Number.isFinite(w) || !Number.isFinite(t)) return MAX_PER_DAY_FIRST_WINDOW;
  return t - w < FIRST_WINDOW_MS ? MAX_PER_DAY_FIRST_WINDOW : MAX_PER_DAY;
}

/** A usable outbound handle for a candidate (phone preferred — this sends over Messages). */
function handleFor(person) {
  const phone = person && typeof person.phone === 'string' ? person.phone.trim() : '';
  if (phone) return phone;
  const email = person && typeof person.email === 'string' ? person.email.trim() : '';
  return email;
}

/**
 * PURE: which post-watermark arrivals sit in a BULK-IMPORT cluster (brake 3).
 *
 * Clustering is done over arrival times with a simple symmetric window: a person is in a burst when
 * {@link BURST_MAX_ARRIVALS} or more arrivals (including their own) fall within
 * {@link BURST_WINDOW_MS} on either side. Counting over the whole post-watermark set — NOT just the
 * settled subset — is deliberate: a 300-contact import must be recognised as a burst on the day it
 * lands, not re-evaluated a day later once it has settled into eligibility.
 *
 * @param {Array<{personId:string, createdAt:number}>} arrivals
 * @returns {Set<string>} personIds that belong to a burst
 */
function burstPersonIds(arrivals) {
  const times = arrivals
    .map((p) => Number(p.createdAt))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
  const burst = new Set();
  for (const person of arrivals) {
    const t = Number(person.createdAt);
    if (!Number.isFinite(t)) continue;
    let count = 0;
    for (const other of times) {
      if (other < t - BURST_WINDOW_MS) continue;
      if (other > t + BURST_WINDOW_MS) break;
      count += 1;
    }
    if (count >= BURST_MAX_ARRIVALS) burst.add(person.personId);
  }
  return burst;
}

/**
 * PURE: choose who (if anyone) should get an automatic info request on this pass.
 *
 * Every brake in the module header is applied here, in cheapest-first order, and each rejection is
 * reported in `skipped` with a non-PII reason code so a debug log can explain a quiet pass. Targets
 * come back OLDEST-ARRIVAL-FIRST: the longest-settled person is the least surprising one to contact,
 * and it makes the selection deterministic for tests.
 *
 * @param {object} o
 * @param {Array<{personId:string, name?:string, createdAt:number, phone?:string, email?:string,
 *                hasOpenRequest?:boolean, hasAnswered?:boolean}>} o.people  visible friends
 * @param {number} o.watermarkMs   activation watermark (brake 1)
 * @param {number} o.now
 * @param {Iterable<string>} [o.alreadyRequested]  personIds this device has already auto-requested
 * @param {number} [o.sentInLastDay]  automatic sends already made in the trailing 24h (brake 4)
 * @returns {{targets:Array<object>, skipped:Array<{personId:string, reason:string}>}}
 */
function selectAutoRequestTargets({
  people,
  watermarkMs,
  now,
  alreadyRequested = [],
  sentInLastDay = 0,
  intakeCircleKey,
} = {}) {
  const skipped = [];
  const list = Array.isArray(people) ? people : [];
  const wm = Number(watermarkMs);
  const t = Number(now);
  if (!Number.isFinite(wm) || !Number.isFinite(t)) return { targets: [], skipped };

  const done = new Set(alreadyRequested);

  // Brake 1 — the watermark. Anyone already on file at activation is permanently out.
  const arrivals = [];
  for (const person of list) {
    if (!person || !person.personId) continue;
    const createdAt = Number(person.createdAt);
    if (!Number.isFinite(createdAt) || createdAt <= wm) {
      skipped.push({ personId: person && person.personId, reason: 'pre-watermark' });
      continue;
    }
    arrivals.push({ ...person, createdAt });
  }

  // Brake 3 — bulk-import clusters, measured across every post-watermark arrival.
  const burst = burstPersonIds(arrivals);

  const eligible = [];
  for (const person of arrivals) {
    // Brake 0 — the intake circle. Only genuinely NEW friends (the "New Friends" circle) get the
    // ice-breaker; anyone already sorted into an established tier is out, so a re-imported / merged
    // contact or a bot/business handle that landed in `network` is never auto-texted. Applied only
    // when the caller scopes by circle (real desktop caller does; circle-agnostic tests don't).
    if (intakeCircleKey && person.circle !== intakeCircleKey) {
      skipped.push({ personId: person.personId, reason: 'not-new-circle' });
      continue;
    }
    if (done.has(person.personId)) {
      skipped.push({ personId: person.personId, reason: 'already-requested' });
      continue;
    }
    if (person.hasOpenRequest) {
      skipped.push({ personId: person.personId, reason: 'request-open' });
      continue;
    }
    if (person.hasAnswered) {
      skipped.push({ personId: person.personId, reason: 'already-answered' });
      continue;
    }
    if (burst.has(person.personId)) {
      skipped.push({ personId: person.personId, reason: 'bulk-import' });
      continue;
    }
    // Brake 2 — settle delay.
    if (t - person.createdAt < SETTLE_MS) {
      skipped.push({ personId: person.personId, reason: 'settling' });
      continue;
    }
    const handle = handleFor(person);
    if (!handle) {
      skipped.push({ personId: person.personId, reason: 'no-handle' });
      continue;
    }
    eligible.push({ ...person, handle });
  }

  // Brake 4 — the rolling-day ceiling.
  const cap = dailyCapFor({ watermarkMs: wm, now: t });
  const slots = Math.max(0, cap - Math.max(0, Number(sentInLastDay) || 0));
  eligible.sort((a, b) => a.createdAt - b.createdAt);
  const targets = eligible.slice(0, slots);
  for (const over of eligible.slice(slots)) skipped.push({ personId: over.personId, reason: 'rate-capped' });

  return { targets, skipped };
}

module.exports = {
  AUTO_REQUEST_ENABLED_KEY,
  AUTO_REQUEST_WATERMARK_KEY,
  INTAKE_CIRCLE_KEY,
  DAY_MS,
  SETTLE_MS,
  BURST_WINDOW_MS,
  BURST_MAX_ARRIVALS,
  MAX_PER_DAY,
  FIRST_WINDOW_MS,
  MAX_PER_DAY_FIRST_WINDOW,
  isAutoRequestPreferenceOn,
  resolveAutoRequestActive,
  resolveWatermark,
  dailyCapFor,
  burstPersonIds,
  selectAutoRequestTargets,
};
