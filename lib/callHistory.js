'use strict';

// macOS CALL HISTORY reader: turns the Mac's Call History DB into normalized 1:1 call rows so the
// desktop can anchor each contact's last-connected / reach-out cadence off phone calls, EXACTLY like
// iMessage/WhatsApp interaction mining does (a call counts the same as a text — user-confirmed).
//
// SOURCE: ~/Library/Application Support/CallHistoryDB/CallHistory.storedata — a Core-Data-backed
// SQLite DB (with -wal/-shm sidecars). It is FULL-DISK-ACCESS gated: it needs the SAME macOS TCC
// permission already used to read Messages' chat.db, so it rides the desktop's single FDA grant. We
// open it READ-ONLY via the same helper (`dunbar-app/src/sqlite` openReadonly) the message sources use
// — readonly:true + query_only lets us read a live WAL DB the user owns without locking or mutating it,
// so no temp copy is needed (the same posture chatdbCandidates/selfUpdatePoll use for chat.db).
//
// Continuity/iPhone-relayed cellular calls land in THIS DB (service provider `com.apple.Telephony`)
// right alongside FaceTime, so mining it captures phone calls made/received on the paired iPhone too.
//
// PRIVACY: there is no call CONTENT to store, and we store none — only date/number/direction/duration
// become touchpoint metadata, consistent with the no-message-bodies posture of the other miners.
//
// VERIFIED schema (`.schema ZCALLRECORD` on a real Mac, macOS 15/Sequoia):
//   Z_PK              INTEGER PRIMARY KEY  — per-DB monotonic rowid (our incremental cursor)
//   ZDATE             TIMESTAMP            — Core Data / CFAbsoluteTime = SECONDS since 2001-01-01 UTC
//                                            (Unix = ZDATE + 978307200); modern rows are seconds, not ns
//   ZDURATION         FLOAT                — call length in seconds (0 ⇒ missed / declined / not answered)
//   ZADDRESS          VARCHAR              — the raw dialable number / handle (may be NULL for unknown)
//   ZORIGINATED       INTEGER              — 1 = outgoing, 0 = incoming
//   ZANSWERED         INTEGER              — 1 = answered, 0 = not
//   ZSERVICE_PROVIDER VARCHAR              — e.g. com.apple.Telephony (cellular via Continuity) / FaceTime
//   ZUNIQUE_ID        VARCHAR              — globally-stable UUID (UNIQUE index) → deterministic tp id
//
// Electron-free + injectable: the query builders / row normalizer / derivation are pure so they
// unit-test under `node --test`; only `scanCalls` / `probeAvailability` lazily require better-sqlite3
// (via the helper), so importing this module never loads the native addon.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const {
  macDateSecondsExpr,
  macAbsoluteToDate,
  dateToMacSeconds,
  phoneMatchKey,
} = require('dunbar-app/src/utils');
const { touchpointIdFor } = require('./touchpointId');

// The touchpoint SOURCE tag. Used BOTH as the hash namespace for the deterministic touchpoint id AND
// as the stored `source` field, so a call mined by the incremental poll and one backfilled by the
// import collapse to the SAME id (INSERT OR IGNORE ⇒ never double-counted).
const CALLHISTORY_SOURCE = 'callhistory-import';
// The id-hash namespace (kept distinct from the stored source so the scheme is explicit + stable).
const CALLHISTORY_ID_NAMESPACE = 'callhistory';

const DEFAULT_CALL_HISTORY_DB = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'CallHistoryDB',
  'CallHistory.storedata',
);

// Per-pass row cap for the incremental poll — one indexed range read on Z_PK, so this stays cheap and
// a large backlog drains across successive passes (mirrors selfUpdatePoll's INCREMENTAL_CAP).
const INCREMENTAL_CAP = 1000;

// ── SQL builders (pure; `since`/`cap` are numbers we compute → safe to inline, no untrusted input) ──

/**
 * Incremental scan: call records with Z_PK > `since`, oldest-new first, capped — so the cursor
 * advances monotonically and a backlog drains across passes. Skips rows with no usable number
 * (ZADDRESS NULL/empty) since a call with no handle can never map to a person.
 */
function buildIncrementalQuery(since, cap = INCREMENTAL_CAP) {
  const dateSecs = macDateSecondsExpr('ZDATE');
  return `
SELECT Z_PK              AS rowid,
       ZUNIQUE_ID        AS unique_id,
       ZADDRESS          AS address,
       ${dateSecs}       AS mac_seconds,
       ZORIGINATED       AS originated,
       ZANSWERED         AS answered,
       ZDURATION         AS duration
FROM ZCALLRECORD
WHERE Z_PK > ${Number(since)}
  AND ZADDRESS IS NOT NULL AND ZADDRESS != ''
ORDER BY Z_PK ASC
LIMIT ${Number(cap)}
`;
}

/** High-water Z_PK — used to SEED the poll cursor on first run so we only mine calls arriving after. */
function buildMaxQuery() {
  return 'SELECT MAX(Z_PK) AS max_rowid FROM ZCALLRECORD';
}

/**
 * Full backfill scan (the "Import from this Mac" path): every call within the lookback window, most-
 * recent first, capped. `cutoffMacSeconds === null` scans without a time bound.
 */
function buildBackfillQuery(cutoffMacSeconds, cap = 100000) {
  const dateSecs = macDateSecondsExpr('ZDATE');
  const conds = ['ZADDRESS IS NOT NULL', "ZADDRESS != ''"];
  if (cutoffMacSeconds !== null && cutoffMacSeconds !== undefined) {
    conds.push(`${dateSecs} >= ${Number(cutoffMacSeconds)}`);
  }
  return `
SELECT Z_PK              AS rowid,
       ZUNIQUE_ID        AS unique_id,
       ZADDRESS          AS address,
       ${dateSecs}       AS mac_seconds,
       ZORIGINATED       AS originated,
       ZANSWERED         AS answered,
       ZDURATION         AS duration
FROM ZCALLRECORD
WHERE ${conds.join('\n  AND ')}
ORDER BY ZDATE DESC
LIMIT ${Number(cap)}
`;
}

// ── row → normalized call ─────────────────────────────────────────────────────────────────────────

/**
 * Normalize one raw ZCALLRECORD row into the uniform call shape. Returns null when the row has no
 * usable number or an unusable date (so callers can filter with a single guard).
 *
 * @param {{ rowid, unique_id, address, mac_seconds, originated, answered, duration }} row
 * @returns {{ number:string, at:number, direction:'outgoing'|'incoming', duration:number,
 *            answered:boolean, id:string, rowid:number }|null}
 */
function normalizeCallRow(row) {
  if (!row) return null;
  const number = row.address == null ? '' : String(row.address).trim();
  if (number === '') return null;
  const at = macSecondsToMs(row.mac_seconds);
  if (at === null) return null;
  const rowid = Number(row.rowid);
  // Prefer the globally-stable UUID; fall back to the per-DB rowid so a hand-built row still gets a
  // stable, anchored id.
  const id =
    row.unique_id != null && String(row.unique_id) !== ''
      ? String(row.unique_id)
      : String(rowid);
  const durationNum = Number(row.duration);
  return {
    number,
    at,
    direction: Number(row.originated) === 1 ? 'outgoing' : 'incoming',
    duration: Number.isFinite(durationNum) && durationNum > 0 ? durationNum : 0,
    answered: Number(row.answered) === 1,
    id,
    rowid: Number.isFinite(rowid) ? rowid : null,
  };
}

/** Normalized Mac seconds-since-2001 → epoch ms, or null when unusable. Mirrors selfUpdatePoll. */
function macSecondsToMs(macSeconds) {
  const n = Number(macSeconds);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = macAbsoluteToDate(n).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// ── calls → deterministic touchpoints (never creates a person) ─────────────────────────────────────

/**
 * Map normalized call rows to deterministic 'Called' touchpoints for the friends they resolve to.
 * Calls ONLY enrich/anchor EXISTING people — a call whose number matches no known friend yields no
 * touchpoint and NEVER creates a person (mirrors the Messages policy on unmatched handles).
 *
 * Idempotent by id (`touchpointIdFor('callhistory', uniqueId)`): the same real call always collapses
 * to one touchpoint, whether it arrives via the incremental poll or the historical backfill, so
 * re-import / cross-device sync never double-counts.
 *
 * @param {object} o
 * @param {Array} o.calls  normalized call rows (from normalizeCallRow / scanCalls)
 * @param {(handle:string)=>(string|null)} o.resolvePersonId  maps a number to a friend's personId or null
 * @returns {{ touchpoints: Array<{id,personId,occurredAt,kind:'Called',channel:'phone',source:string}>,
 *            matchedHandles: number }}  matchedHandles = distinct numbers that resolved to a friend
 */
function callTouchpoints({ calls, resolvePersonId }) {
  const list = Array.isArray(calls) ? calls : [];
  const touchpoints = [];
  const matched = new Set();
  for (const call of list) {
    if (!call || !call.number) continue;
    const personId = typeof resolvePersonId === 'function' ? resolvePersonId(call.number) : null;
    if (!personId) continue;
    matched.add(phoneMatchKey(call.number));
    touchpoints.push({
      id: touchpointIdFor(CALLHISTORY_ID_NAMESPACE, call.id),
      personId,
      occurredAt: call.at,
      kind: 'Called',
      channel: 'phone',
      source: CALLHISTORY_SOURCE,
    });
  }
  return { touchpoints, matchedHandles: matched.size };
}

/**
 * Apply a batch of normalized calls to appdb as deterministic 'Called' touchpoints, serialized under
 * the shared writeQueue mutex so the apply can never interleave with a hydrateFromBytes / full sync.
 * Injectable (no Electron / native driver) so it unit-tests with a fake appdb + immediate runExclusive.
 * Idempotent: a re-run of the same calls re-inserts nothing (INSERT OR IGNORE on the deterministic id).
 *
 * @param {object} o
 * @param {{ recordDerivedTouchpoint:Function }} o.appdb
 * @param {(fn:Function)=>Promise} o.runExclusive  writeQueue.runExclusive
 * @param {(handle:string)=>(string|null)} o.resolvePersonId  number → friend personId (or null)
 * @param {Array} o.calls  normalized call rows
 * @returns {Promise<{ calls:number, matchedHandles:number, interactionsAdded:number }>}
 */
async function importCalls({ appdb, runExclusive, resolvePersonId, calls }) {
  const list = Array.isArray(calls) ? calls : [];
  const { touchpoints, matchedHandles } = callTouchpoints({ calls: list, resolvePersonId });
  const interactionsAdded = await runExclusive(() => {
    let n = 0;
    for (const tp of touchpoints) {
      const res = appdb.recordDerivedTouchpoint(tp);
      if (res && res.inserted) n += 1;
    }
    return n;
  });
  return { calls: list.length, matchedHandles, interactionsAdded };
}

// ── real read path (lazy — opens the DB read-only via better-sqlite3 through the helper) ──────────

/**
 * Read the Call History DB read-only and return normalized call rows, most-recent first, bounded by a
 * lookback window + a hard cap. A MISSING DB → [] (never throws). A genuine open/read failure (FDA
 * revoked, locked/corrupt DB, wrong-ABI driver) THROWS so the caller can surface it, mirroring
 * chatdbCandidates.scanCandidates.
 *
 * @param {object} [o]
 * @param {string} [o.callHistoryDb]  path override (tests never pass the real DB)
 * @param {Date|null} [o.since]  lower time bound (default null → no bound)
 * @param {number} [o.cap]  max rows
 * @param {object} [o.db]  injected read handle (tests) — bypasses opening the file
 */
function scanCalls({ callHistoryDb = DEFAULT_CALL_HISTORY_DB, since = null, cap = 100000, db } = {}) {
  const cutoff = since instanceof Date ? dateToMacSeconds(since) : null;
  const sql = buildBackfillQuery(cutoff, cap);

  const runOn = (handle) =>
    handle
      .prepare(sql)
      .all()
      .map(normalizeCallRow)
      .filter(Boolean);

  if (db) return runOn(db);
  if (!fs.existsSync(callHistoryDb)) return [];

  // eslint-disable-next-line global-require
  const { openReadonly } = require('dunbar-app/src/sqlite');
  let handle;
  try {
    handle = openReadonly(callHistoryDb);
  } catch (err) {
    throw new Error(
      `Could not open the Call History database: ${err && err.message ? err.message : String(err)}`,
    );
  }
  try {
    return runOn(handle);
  } finally {
    handle.close();
  }
}

/**
 * Availability probe for the source picker (the Call History equivalent of a DB source's checkSources
 * row): does the DB exist, and can we read it read-only? A wrong-ABI better-sqlite3 load surfaces as a
 * driverError (rebuild), not a phantom FDA hint. Never throws.
 *
 * @returns {{ available:boolean, exists:boolean, dbPath:string, driverError:string|null }}
 */
function probeAvailability({ callHistoryDb = DEFAULT_CALL_HISTORY_DB } = {}) {
  let exists = false;
  try {
    exists = fs.existsSync(callHistoryDb);
  } catch {
    exists = false;
  }
  let available = false;
  let driverError = null;
  if (exists) {
    try {
      // eslint-disable-next-line global-require
      const { queryDb } = require('dunbar-app/src/sqlite');
      queryDb(callHistoryDb, 'SELECT 1');
      available = true;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err || '');
      const code = err && err.code ? String(err.code) : '';
      if (code === 'ERR_DLOPEN_FAILED' || /NODE_MODULE_VERSION/i.test(msg) || /dlopen/i.test(msg)) {
        driverError = msg;
      }
    }
  }
  return { available, exists, dbPath: callHistoryDb, driverError };
}

module.exports = {
  // constants
  DEFAULT_CALL_HISTORY_DB,
  CALLHISTORY_SOURCE,
  CALLHISTORY_ID_NAMESPACE,
  INCREMENTAL_CAP,
  // pure builders / helpers
  buildIncrementalQuery,
  buildMaxQuery,
  buildBackfillQuery,
  normalizeCallRow,
  macSecondsToMs,
  callTouchpoints,
  importCalls,
  // real read path
  scanCalls,
  probeAvailability,
};
