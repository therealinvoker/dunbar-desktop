'use strict';

// READ-ONLY query surface for the in-app MCP server. Every function here reads through the SAME
// live sql.js handle the app view uses, via appdb's synchronous `handle({op:'all'|'rawAll', ...})`
// bridge — never a second connection to userData/dunbar.db (that would race the debounced persist
// and risk stale/clobbered data). Electron main stays the single DB owner.
//
// LAZY HANDLE: we take a `dbApi` object (appdb) and call `dbApi.handle(...)` on every query, so if a
// full-DB sync swaps the underlying Database mid-session (appdb.hydrateFromBytes), the next tool call
// automatically reads the NEW handle. Nothing here caches a Database/Statement reference.
//
// The rhythm/overdue math (list_due_today, list_drifting, get_insights) is the plain-Node port in
// lib/rhythm.js — a faithful mirror of dunbar-app/src/lib/rhythm.ts (which plain-Node main can't
// import). Person → rhythm-input mapping mirrors rowToPerson() in dunbar-app/src/data/repository.ts.

const rhythm = require('./rhythm');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ENGAGEMENT_EXCLUDED_SOURCES = ['skip', 'import'];

/** Run a read (`all` = object-mode rows) through appdb's synchronous bridge. Read-only. */
function allRows(dbApi, sql, params = []) {
  const res = dbApi.handle({ op: 'all', sql, params });
  if (res && res.error) throw new Error(res.error);
  return (res && res.rows) || [];
}

/** A single scalar from `SELECT <expr> AS v` (0/undefined-safe). */
function scalar(dbApi, sql, params = []) {
  const rows = allRows(dbApi, sql, params);
  return rows.length > 0 ? rows[0].v : undefined;
}

/** Read one settings value (or undefined). */
function getSetting(dbApi, key) {
  const rows = allRows(dbApi, 'SELECT value FROM settings WHERE key = ?', [key]);
  return rows.length > 0 ? rows[0].value : undefined;
}

// ── Circle ordering (mirror of sortCircles/orderedKeys in dunbar-app/src/lib/circles.ts) ─────────
const INTAKE_CIRCLE_KEY = rhythm.INTAKE_CIRCLE_KEY;

/**
 * Raw circle rows mapped to a small camelCase def used for ordering + output.
 * Tombstoned rows (`deleted_at IS NOT NULL`) are excluded: a soft-deleted circle
 * keeps its row for cross-device convergence, but it must never be offered to the
 * assistant as a place to put someone. It also keeps its old `position`, which
 * COLLIDES with a live circle's after the delete re-sequenced the survivors — so
 * including it would corrupt the closest→distant ordering too.
 */
function circleDefs(dbApi) {
  const rows = allRows(
    dbApi,
    'SELECT key, label, short_label, position, cadence_days, soft_limit, is_builtin, is_terminal ' +
      'FROM circles WHERE deleted_at IS NULL',
  );
  return rows.map((r) => ({
    key: r.key,
    label: r.label,
    shortLabel: r.short_label,
    position: Number(r.position),
    cadenceDays: r.cadence_days == null ? 0 : Number(r.cadence_days),
    softLimit: r.soft_limit == null ? undefined : Number(r.soft_limit),
    isBuiltin: r.is_builtin === 1,
    isTerminal: r.is_terminal === 1,
  }));
}

/** Sort circle defs on the closest → most-distant axis (intake first, terminal last). */
function sortCircles(defs) {
  return [...defs].sort((a, b) => {
    const ra = a.key === INTAKE_CIRCLE_KEY ? -1 : a.isTerminal ? 1 : 0;
    const rb = b.key === INTAKE_CIRCLE_KEY ? -1 : b.isTerminal ? 1 : 0;
    if (ra !== rb) return ra - rb;
    if (a.position !== b.position) return a.position - b.position;
    return a.key.localeCompare(b.key);
  });
}

/** Ordered circle keys (closest → most distant); falls back to the built-in five if none stored. */
function orderedKeys(defs) {
  const keys = sortCircles(defs).map((d) => d.key);
  return keys.length > 0 ? keys : [...rhythm.BUILTIN_CIRCLE_ORDER];
}

/** Per-circle cadence-days map keyed by circle key (empty when no circles stored). */
function cadenceDaysMap(defs) {
  const map = {};
  for (const d of defs) map[d.key] = d.cadenceDays;
  return map;
}

// ── Person mapping (mirror of rowToPerson in dunbar-app/src/data/repository.ts) ──────────────────
/** Map a stored people row to the rhythm-input + display shape the selectors and output need. */
function buildPerson(row, now, cadenceDays) {
  const lastContactAt = Number(row.last_contact_at) || 0;
  const lastContactDays = rhythm.daysSince(lastContactAt, now);
  const intervalDays = cadenceDays[row.circle]; // undefined ⇒ rhythm falls back to the cadence word
  const phase = row.anchor_phase_zero ? 0 : rhythm.hashUnit(row.id);
  const birthday =
    row.birthday_month != null && row.birthday_day != null
      ? { month: Number(row.birthday_month), day: Number(row.birthday_day), year: row.birthday_year ?? null }
      : undefined;
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    circle: row.circle,
    cadence: row.cadence,
    intervalDays,
    email: row.email ?? undefined,
    phone: row.phone ?? undefined,
    photoUri: row.photo_uri ?? undefined,
    channelLabel: row.channel_label ?? '',
    note: row.note ?? undefined,
    contactNote: row.contact_note ?? undefined,
    mailingAddress: row.mailing_address ?? undefined,
    lastContactAt,
    lastContactDays,
    createdAt: Number(row.created_at) || 0,
    hasRealContact: !!row.contact_anchor_real,
    score: Number(row.score) || 0,
    messageCount: Number(row.message_count) || 0,
    inContacts: row.in_contacts === 1,
    source: row.source ?? undefined,
    hidden: row.hidden === 1,
    birthday,
    phase,
  };
}

/** Compact person summary for list/search/feed output (rhythm fields computed live). */
function toSummary(person) {
  return {
    id: person.id,
    name: person.name,
    initials: person.initials,
    circle: person.circle,
    cadence: person.cadence,
    intervalDays: person.intervalDays ?? null,
    email: person.email ?? null,
    phone: person.phone ?? null,
    lastContactAt: person.lastContactAt,
    lastContactDays: person.lastContactDays,
    createdAt: person.createdAt,
    hasRealContact: person.hasRealContact,
    score: person.score,
    rhythmProgress: Number(rhythm.rhythmProgress(person).toFixed(4)),
    rhythmStatus: rhythm.rhythmStatus(person),
    isOverdue: rhythm.isOverdue(person),
    daysOverdue: rhythm.daysOverdue(person),
    birthday: person.birthday ?? null,
  };
}

/** Full person detail for get_person (adds the human-facing note/address/message flags). */
function toDetail(person) {
  return {
    ...toSummary(person),
    photoUri: person.photoUri ?? null,
    channelLabel: person.channelLabel,
    note: person.note ?? null,
    contactNote: person.contactNote ?? null,
    mailingAddress: person.mailingAddress ?? null,
    messageCount: person.messageCount,
    inContacts: person.inContacts,
    source: person.source ?? null,
  };
}

function touchpointOut(row, now) {
  return {
    id: row.id,
    kind: row.kind,
    detail: row.detail,
    channel: row.channel ?? null,
    occurredAt: Number(row.occurred_at) || 0,
    daysAgo: rhythm.daysSince(Number(row.occurred_at) || 0, now),
    source: row.source,
    location: row.location ?? null,
    title: row.title ?? null,
    description: row.description ?? null,
  };
}

/** All non-hidden people mapped to rhythm/display shape (one full scan, used by the derivations). */
function scanPeople(dbApi, now, cadenceDays) {
  const rows = allRows(dbApi, 'SELECT * FROM people WHERE hidden = 0');
  return rows.map((r) => buildPerson(r, now, cadenceDays));
}

// ── Public tool queries ──────────────────────────────────────────────────────────────────────────

/** Paginated people list (name-sorted). Excludes hidden by default. */
function listPeople(dbApi, { limit = 50, offset = 0, includeHidden = false } = {}, now = Date.now()) {
  const lim = Math.max(1, Math.min(500, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const where = includeHidden ? '' : 'WHERE hidden = 0';
  const defs = circleDefs(dbApi);
  const cadenceDays = cadenceDaysMap(defs);
  const total = Number(scalar(dbApi, `SELECT COUNT(*) AS v FROM people ${where}`)) || 0;
  const rows = allRows(
    dbApi,
    `SELECT * FROM people ${where} ORDER BY name COLLATE NOCASE ASC, id ASC LIMIT ? OFFSET ?`,
    [lim, off],
  );
  const people = rows.map((r) => toSummary(buildPerson(r, now, cadenceDays)));
  return { total, limit: lim, offset: off, count: people.length, people };
}

/** One person by id, with their most-recent touchpoints. Returns { found:false } when unknown. */
function getPerson(dbApi, { id, touchpointLimit = 20 } = {}, now = Date.now()) {
  if (!id || typeof id !== 'string') return { found: false, id: id ?? null };
  const rows = allRows(dbApi, 'SELECT * FROM people WHERE id = ?', [id]);
  if (rows.length === 0) return { found: false, id };
  const defs = circleDefs(dbApi);
  const person = buildPerson(rows[0], now, cadenceDaysMap(defs));
  const tpLimit = Math.max(1, Math.min(200, Number(touchpointLimit) || 20));
  const tps = allRows(
    dbApi,
    'SELECT * FROM touchpoints WHERE person_id = ? ORDER BY occurred_at DESC LIMIT ?',
    [id, tpLimit],
  );
  return { found: true, person: toDetail(person), recentTouchpoints: tps.map((t) => touchpointOut(t, now)) };
}

/** Substring search on name/email/phone/mailing-address (case-insensitive). Excludes hidden. */
function searchPeople(dbApi, { query, limit = 25 } = {}, now = Date.now()) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (q === '') return { query: '', count: 0, people: [] };
  const lim = Math.max(1, Math.min(200, Number(limit) || 25));
  const like = `%${q.toLowerCase()}%`;
  const defs = circleDefs(dbApi);
  const cadenceDays = cadenceDaysMap(defs);
  const rows = allRows(
    dbApi,
    `SELECT * FROM people
       WHERE hidden = 0
         AND ( lower(name) LIKE ?
            OR lower(COALESCE(email, '')) LIKE ?
            OR lower(COALESCE(phone, '')) LIKE ?
            OR lower(COALESCE(mailing_address, '')) LIKE ? )
       ORDER BY name COLLATE NOCASE ASC, id ASC
       LIMIT ?`,
    [like, like, like, like, lim],
  );
  const people = rows.map((r) => toSummary(buildPerson(r, now, cadenceDays)));
  return { query: q, count: people.length, people };
}

/**
 * Find people connected to a PLACE (a city / region / address substring), using Dunbar's home-location
 * signals so a "who lives in / who's in <place>" question stops falling back to email-domain matches:
 *   • `people.mailing_address`                      → `home_address` (strongest)
 *   • `person_tags` with a location source          → `home_city` ('location'/'linkedin'), or
 *                                                      `meeting_city_guess` ('meeting-guess', low-confidence)
 *   • `touchpoints.location` (calendar meet-ups)     → `met_here` (they were there, not necessarily home)
 * Each person carries the signal(s) that matched so the model can answer honestly. Case-insensitive,
 * excludes hidden, strongest signal first. NOTE: raw add-time coordinates (people.added_lat/lng) power
 * the visual Where radius map and are NOT text-searchable here.
 *
 * A place question ("who's in X") almost always wants the WHOLE list, so `limit` defaults to the 200-row
 * max rather than a small page. The result reports `total` (all matches) and `truncated` so the model
 * can tell a complete answer from a clipped one instead of guessing. args: { query: string, limit?: number }
 */
function findPeopleByLocation(dbApi, { query, limit = 200 } = {}, now = Date.now()) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (q === '') return { query: '', total: 0, count: 0, truncated: false, people: [] };
  const lim = Math.max(1, Math.min(200, Number(limit) || 200));
  const like = `%${q.toLowerCase()}%`;
  // A sub-query failing (e.g. a legacy DB without person_tags) must not sink the others.
  const safeRows = (sql, params) => {
    try { return allRows(dbApi, sql, params); } catch { return []; }
  };

  const matchesById = new Map(); // id → { address, homeTags:[{tag,source}], metAt:[place] }
  const slot = (id) => {
    if (!id) return null;
    let m = matchesById.get(id);
    if (!m) { m = { address: null, homeTags: [], metAt: [] }; matchesById.set(id, m); }
    return m;
  };

  for (const r of safeRows(
    "SELECT id, mailing_address FROM people WHERE hidden = 0 AND lower(COALESCE(mailing_address, '')) LIKE ?",
    [like],
  )) {
    const m = slot(r.id);
    if (m) m.address = r.mailing_address;
  }
  for (const r of safeRows(
    `SELECT person_id, tag, source FROM person_tags
       WHERE source IN ('location', 'linkedin', 'meeting-guess') AND lower(tag) LIKE ?`,
    [like],
  )) {
    const m = slot(r.person_id);
    if (m) m.homeTags.push({ tag: r.tag, source: r.source });
  }
  for (const r of safeRows(
    "SELECT DISTINCT person_id, location FROM touchpoints WHERE location IS NOT NULL AND lower(location) LIKE ?",
    [like],
  )) {
    const m = slot(r.person_id);
    if (m && !m.metAt.includes(r.location)) m.metAt.push(r.location);
  }

  if (matchesById.size === 0) return { query: q, total: 0, count: 0, truncated: false, people: [] };

  const ids = [...matchesById.keys()];
  const defs = circleDefs(dbApi);
  const cadenceDays = cadenceDaysMap(defs);
  const rows = allRows(
    dbApi,
    `SELECT * FROM people WHERE hidden = 0 AND id IN (${ids.map(() => '?').join(',')})`,
    ids,
  );

  // Strength: a real home (address or non-guess city tag) > a meeting-city guess > met-here only.
  const strengthOf = (m) => {
    if (m.address || m.homeTags.some((t) => t.source !== 'meeting-guess')) return 2;
    if (m.homeTags.length) return 1;
    return 0;
  };

  const people = rows.map((r) => {
    const m = matchesById.get(r.id);
    const locationMatches = [];
    if (m.address) locationMatches.push({ via: 'home_address', value: m.address });
    for (const t of m.homeTags) {
      locationMatches.push({
        via: t.source === 'meeting-guess' ? 'meeting_city_guess' : 'home_city',
        value: t.tag,
        source: t.source,
      });
    }
    for (const place of m.metAt) locationMatches.push({ via: 'met_here', value: place });
    return { summary: toSummary(buildPerson(r, now, cadenceDays)), locationMatches, strength: strengthOf(m) };
  });

  people.sort((a, b) => (b.strength - a.strength) || a.summary.name.localeCompare(b.summary.name));
  const trimmed = people
    .slice(0, lim)
    .map((p) => ({ ...p.summary, locationMatches: p.locationMatches }));
  return { query: q, total: people.length, count: trimmed.length, truncated: people.length > trimmed.length, people: trimmed };
}

/** Circles in registry order with per-circle non-hidden member counts. */
function listCircles(dbApi) {
  const defs = sortCircles(circleDefs(dbApi));
  return {
    count: defs.length,
    circles: defs.map((d) => ({
      key: d.key,
      label: d.label,
      shortLabel: d.shortLabel,
      position: d.position,
      cadenceDays: d.cadenceDays,
      softLimit: d.softLimit ?? null,
      isBuiltin: d.isBuiltin,
      isTerminal: d.isTerminal,
      count: Number(scalar(dbApi, 'SELECT COUNT(*) AS v FROM people WHERE circle = ? AND hidden = 0', [d.key])) || 0,
    })),
  };
}

/** Everyone with a stored birthday (month+day), sorted by upcoming month/day. Excludes hidden. */
function listBirthdays(dbApi) {
  const rows = allRows(
    dbApi,
    `SELECT id, name, circle, birthday_month AS month, birthday_day AS day, birthday_year AS year
       FROM people
      WHERE hidden = 0 AND birthday_month IS NOT NULL AND birthday_day IS NOT NULL
      ORDER BY birthday_month ASC, birthday_day ASC, name COLLATE NOCASE ASC`,
  );
  const birthdays = rows.map((r) => ({
    id: r.id,
    name: r.name,
    circle: r.circle,
    month: Number(r.month),
    day: Number(r.day),
    year: r.year == null ? null : Number(r.year),
  }));
  return { count: birthdays.length, birthdays };
}

/** Today's rhythm nudges + "also this week" + drifting count (mirror of deriveToday). */
function listDueToday(dbApi, _args = {}, now = Date.now()) {
  const defs = circleDefs(dbApi);
  const people = scanPeople(dbApi, now, cadenceDaysMap(defs));
  const circleOrder = orderedKeys(defs);
  const { due, fallback } = rhythm.selectDailyNudgeTargets(people, { circleOrder, now: new Date(now) });
  const alsoThisWeek = rhythm.selectAlsoThisWeek(people, due.map((p) => p.id), 4);
  return {
    generatedAt: now,
    nudges: due.map(toSummary),
    alsoThisWeek: alsoThisWeek.map(toSummary),
    fallbackPerson: fallback ? { id: fallback.id, name: fallback.name } : null,
    driftingCount: rhythm.driftingCount(people),
  };
}

/** The full drifting backlog (due or overdue), most-urgent first (mirror of listDrifting). */
function listDrifting(dbApi, { limit } = {}, now = Date.now()) {
  const defs = circleDefs(dbApi);
  const people = scanPeople(dbApi, now, cadenceDaysMap(defs));
  const ordered = rhythm.selectDrifting(people, orderedKeys(defs));
  const sliced = limit ? ordered.slice(0, Math.max(1, Math.min(1000, Number(limit)))) : ordered;
  return { count: ordered.length, returned: sliced.length, people: sliced.map(toSummary) };
}

/** Aggregate relationship insights (mirror of getInsights): totals, reach-outs, drifting, split. */
function getInsights(dbApi, _args = {}, now = Date.now()) {
  const defs = circleDefs(dbApi);
  const cadenceDays = cadenceDaysMap(defs);
  const people = scanPeople(dbApi, now, cadenceDays);
  const weekAgo = now - WEEK_MS;
  const yearStart = new Date(new Date(now).getFullYear(), 0, 1).getTime();

  const reachOutsThisWeek =
    Number(
      scalar(
        dbApi,
        `SELECT COUNT(*) AS v FROM touchpoints
          WHERE occurred_at >= ? AND source NOT IN ('${ENGAGEMENT_EXCLUDED_SOURCES.join("','")}')`,
        [weekAgo],
      ),
    ) || 0;
  const inPersonMeetings =
    Number(
      scalar(dbApi, "SELECT COUNT(*) AS v FROM touchpoints WHERE kind = 'Met up' AND occurred_at >= ?", [yearStart]),
    ) || 0;

  const newFriendsCurrent = people.filter((p) => p.circle === INTAKE_CIRCLE_KEY).length;
  const target = Number(getSetting(dbApi, 'new_friends_target') ?? '5') || 5;

  const orderedDefs = sortCircles(defs);
  const split = orderedDefs.map((d) => ({
    key: d.key,
    label: d.label,
    count: people.filter((p) => p.circle === d.key).length,
  }));

  return {
    total: people.length,
    reachOutsThisWeek,
    drifting: rhythm.driftingCount(people),
    newFriendsGoal: { current: newFriendsCurrent, target },
    inPersonMeetings,
    split,
  };
}

module.exports = {
  listPeople,
  getPerson,
  searchPeople,
  findPeopleByLocation,
  listCircles,
  listBirthdays,
  listDueToday,
  listDrifting,
  getInsights,
  // exported for tests / reuse
  sortCircles,
  orderedKeys,
  buildPerson,
  toSummary,
};
