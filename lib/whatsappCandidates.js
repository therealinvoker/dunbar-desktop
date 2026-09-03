'use strict';

// WhatsApp CANDIDATE PRODUCER: turns the native macOS WhatsApp Core Data DB into bounded,
// source-tagged extraction candidates for the Assistant feature — the same output shape as the
// iMessage producer, but `source:'whatsapp'`.
//
// Read path grounded in dunbar-helper/src/sources/whatsapp.js:
//   ~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite
//   ZWAMESSAGE (ZTEXT plaintext, ZISFROMME, ZMESSAGEDATE, ZCHATSESSION) JOIN ZWACHATSESSION
//   (ZCONTACTJID). 1:1 chats only (JID ends in "@s.whatsapp.net"); groups ("@g.us") excluded.
//
// KEY DIFFERENCE from iMessage: `ZTEXT` is PLAINTEXT — there is NO attributedBody typedstream to
// decode. Contact handle is phone-based via `jidToPhone()` so it merges with the app's phone
// normalization downstream.
//
// Side-effect-free and independent: never writes the app DB or spawns a model. `scanCandidates()`
// lazily requires better-sqlite3 (same driver the helper uses) so importing this module never
// loads the native addon or touches WhatsApp's DB. If the DB doesn't exist (WhatsApp not
// installed) it returns an empty list and never throws.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { matchesKeywords, appleDateToIso } = require('./chatdbCandidates');
const { isDunbarOutreach } = require('./dunbarOutreach');

const DEFAULT_WHATSAPP_DB = path.join(
  os.homedir(),
  'Library',
  'Group Containers',
  'group.net.whatsapp.WhatsApp.shared',
  'ChatStorage.sqlite',
);

// The JID suffix that marks a 1:1 (person) chat. Group chats end in "@g.us" and are excluded.
const PERSONAL_JID_SUFFIX = '@s.whatsapp.net';

/**
 * Extract the E.164 phone digits (no leading "+") from a WhatsApp 1:1 JID.
 * "15551234567@s.whatsapp.net" -> "15551234567". Returns '' when there's nothing usable.
 * Ported from dunbar-helper/src/sources/whatsapp.js `jidToPhone` (re-implemented locally to keep
 * this module free of the helper's native-addon require at import time).
 */
function jidToPhone(jid) {
  if (!jid) return '';
  const local = String(jid).split('@')[0];
  return local.replace(/\D/g, '');
}

/**
 * Map a raw ZWAMESSAGE JOIN ZWACHATSESSION row to a candidate, or null when it has no text, no
 * usable phone handle, or no family/birthday keyword. Row fields: {id, text, is_from_me, jid,
 * date_seconds} where `date_seconds` is already normalized to seconds-since-2001 by the query.
 * @returns {{id, source:'whatsapp', text, handle, date, is_from_me}|null}
 */
function rowToCandidate(row) {
  const text = row.text != null ? String(row.text).trim() : '';
  if (!text) return null;
  // Drop Dunbar's OWN automated outreach/request-info messages (same gate as the iMessage producer).
  if (isDunbarOutreach(text)) return null;
  if (!matchesKeywords(text)) return null;
  const handle = jidToPhone(row.jid);
  if (!handle) return null;
  return {
    id: String(row.id),
    source: 'whatsapp',
    text,
    handle,
    date: appleDateToIso(row.date_seconds),
    is_from_me: Number(row.is_from_me || 0),
  };
}

// ------------------------------------------------ SQL
/**
 * The scan query: 1:1 messages with non-empty plaintext, most-recent first, optionally bounded by
 * a Mac-seconds cutoff. `cutoffMacSeconds === null` scans without a time bound (relies on `cap`).
 * `ZMESSAGEDATE` is normalized (ns vs seconds) both for the cutoff filter and the returned value.
 */
function buildScanQuery(cutoffMacSeconds) {
  const { macDateSecondsExpr } = require('dunbar-app/src/utils');
  const dateSecs = macDateSecondsExpr('m.ZMESSAGEDATE');
  const dateFilter = cutoffMacSeconds === null || cutoffMacSeconds === undefined
    ? ''
    : `  AND ${dateSecs} >= ${cutoffMacSeconds}\n`;
  return `
SELECT m.Z_PK          AS id,
       m.ZTEXT         AS text,
       m.ZISFROMME     AS is_from_me,
       ${dateSecs}     AS date_seconds,
       s.ZCONTACTJID   AS jid
FROM ZWAMESSAGE m
JOIN ZWACHATSESSION s ON m.ZCHATSESSION = s.Z_PK
WHERE s.ZCONTACTJID LIKE '%${PERSONAL_JID_SUFFIX}'
  AND m.ZTEXT IS NOT NULL AND trim(m.ZTEXT) <> ''
${dateFilter}ORDER BY ${dateSecs} DESC
`;
}

// ------------------------------------------------ producer entry point
/**
 * Read ChatStorage.sqlite read-only and return source-tagged candidates, most-recent first. Bounded
 * by a time window (`since`: a Date lower bound, or null); `cap` defaults to Infinity (no count cap).
 * Missing DB (WhatsApp not installed) or an unreadable DB → empty list (never throws).
 *
 * @param {object} [o]
 * @param {string} [o.whatsappDb]  path override (tests point at a synthetic fixture)
 * @param {Date|null} [o.since]  lower time bound (default null → no time bound)
 * @param {number} [o.cap]  max candidates to emit (default Infinity → no cap; bound via `since`)
 * @returns {Array<{id, source:'whatsapp', text, handle, date, is_from_me}>}
 */
function scanCandidates({ whatsappDb = DEFAULT_WHATSAPP_DB, since = null, cap = Infinity } = {}) {
  if (!fs.existsSync(whatsappDb)) return []; // WhatsApp not installed — no throw.

  const { openReadonly } = require('dunbar-app/src/sqlite');
  const { dateToMacSeconds } = require('dunbar-app/src/utils');
  const cutoff = since instanceof Date ? dateToMacSeconds(since) : null;

  let db;
  try {
    db = openReadonly(whatsappDb);
  } catch {
    return [];
  }

  const candidates = [];
  try {
    for (const row of db.prepare(buildScanQuery(cutoff)).iterate()) {
      const candidate = rowToCandidate(row);
      if (!candidate) continue;
      candidates.push(candidate);
      if (candidates.length >= cap) break;
    }
  } finally {
    db.close();
  }
  return candidates;
}

module.exports = {
  DEFAULT_WHATSAPP_DB,
  PERSONAL_JID_SUFFIX,
  jidToPhone,
  rowToCandidate,
  buildScanQuery,
  scanCandidates,
};
