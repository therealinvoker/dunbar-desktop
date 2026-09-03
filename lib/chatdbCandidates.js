'use strict';

// iMessage/SMS CANDIDATE PRODUCER: turns the local Messages DB (chat.db) into bounded,
// source-tagged extraction candidates for the Assistant feature.
//
// Faithful behavioral port of the validated spike's `extract_candidates.py`
// (~/dunbar-chatdb-poc/extract_candidates.py):
//   * opens ~/Library/Messages/chat.db READ-ONLY (never the live DB is mutated),
//   * decodes message text from `text` OR the `attributedBody` typedstream blob (modern Messages
//     stores ~99.9% of body text in attributedBody),
//   * applies a case-insensitive family/birthday keyword pre-filter (both directions),
//   * emits bounded, most-recent-first candidates: {id, source:'imessage', text, handle, date, is_from_me}.
//
// This module is side-effect-free and independent: it never writes the app DB or spawns a model.
// The only impure entry point is `scanCandidates()`, which lazily requires better-sqlite3 (the
// same driver the helper uses) so that importing this module (e.g. from tests) never loads the
// native addon or the real chat.db. All decode/filter/date logic is exported for unit testing
// against synthetic rows.
//
// SOFT-FAIL contract: a malformed attributedBody blob must be SKIPPED, never thrown.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { isDunbarOutreach, isTapbackText, isReactionMessageType } = require('./dunbarOutreach');

const DEFAULT_CHAT_DB = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');

// ------------------------------------------------ attributedBody decoding
// Messages stores an NSArchiver "streamtyped" archive. The human-readable body is a
// length-prefixed string that follows the "NSString"/"NSMutableString" class marker. This is the
// widely-used heuristic and handles 1-byte and multi-byte (0x81 -> u16 LE, 0x82 -> u32 LE) length
// prefixes. Ported from extract_candidates.py `decode_attributed_body`. Never throws.
function decodeAttributedBody(blob) {
  if (!blob || blob.length === 0) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);

  // Prefer the NSString marker; fall back to NSMutableString.
  let idx = buf.indexOf('NSString');
  if (idx === -1) idx = buf.indexOf('NSMutableString');
  if (idx === -1) return null;

  // After the class name there are a few framing bytes before the length prefix. Scan forward for
  // the "+" (0x2b) framing byte; if it isn't close by, fall back to a fixed offset.
  let p;
  const plus = buf.indexOf(0x2b, idx);
  if (plus === -1 || plus - idx > 40) {
    p = idx + 'NSString'.length + 5;
  } else {
    p = plus + 1;
  }
  if (p >= buf.length) return null;

  try {
    const lengthByte = buf[p];
    let length;
    let start;
    if (lengthByte === 0x81) {
      length = buf.readUInt16LE(p + 1);
      start = p + 3;
    } else if (lengthByte === 0x82) {
      length = buf.readUInt32LE(p + 1);
      start = p + 5;
    } else {
      length = lengthByte;
      start = p + 1;
    }
    const raw = buf.subarray(start, start + length);
    const text = raw.toString('utf8');
    // Strip trailing/leading NUL then whitespace (Python: .strip("\x00").strip()).
    const cleaned = text.replace(/^\u0000+/, '').replace(/\u0000+$/, '').trim();
    return cleaned || null;
  } catch {
    // Malformed blob (bad length prefix, truncated buffer, etc.) — fail SOFT.
    return null;
  }
}

/** Prefer a non-empty `text` column; otherwise decode the attributedBody blob. */
function getText(text, blob) {
  if (text && String(text).trim()) return String(text).trim();
  return decodeAttributedBody(blob);
}

// ------------------------------------------------ keyword filter
// Family/birthday cues, case-insensitive, covering both a contact's messages and the user's own
// ("my wife Sarah", "my birthday is ..."). Ported verbatim from extract_candidates.py KEYWORD_RE.
const KEYWORD_RE = new RegExp(
  '(birthday|\\bborn\\b|turns\\s+\\d|turning\\s+\\d|anniversary|'
    + 'my\\s+(wife|husband|partner|fianc[e\u00e9]e?|spouse|son|daughter|kid|child|'
    + 'mom|mother|dad|father|sister|brother|boyfriend|girlfriend))',
  'i',
);

/** True when the text carries a family/birthday cue. (No /g flag → stateless .test().) */
function matchesKeywords(text) {
  return KEYWORD_RE.test(String(text || ''));
}

// ------------------------------------------------ Apple-epoch conversion
// Apple epoch: seconds/nanoseconds since 2001-01-01. Ported from extract_candidates.py
// `apple_date_to_iso` (note the spike's 1e10 ns/seconds split, not utils.js's 1e12).
const APPLE_EPOCH = 978307200; // seconds between 1970 and 2001

function appleDateToIso(d) {
  if (!d) return null;
  try {
    const n = Number(d);
    if (!Number.isFinite(n)) return null;
    const secs = n > 10_000_000_000 ? n / 1_000_000_000 + APPLE_EPOCH : n + APPLE_EPOCH;
    const dt = new Date(secs * 1000);
    if (Number.isNaN(dt.getTime())) return null;
    return dt.toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

// ------------------------------------------------ row → candidate
/**
 * Map a raw `message JOIN handle` row to a candidate, or null when it has no decodable text or no
 * family/birthday keyword. Row fields: {rowid, text, attributedBody, date, is_from_me, handle}.
 * @returns {{id, source:'imessage', text, handle, date, is_from_me}|null}
 */
function rowToCandidate(row) {
  // Tapback/reaction rows carry a QUOTE of someone else's message, not the reactor's own words —
  // authoritative signal is `associated_message_type` (non-zero → reaction). The SQL already excludes
  // these; this guard defends the decode/synthetic path. Checked first so we never even decode text.
  if (isReactionMessageType(row.associated_message_type)) return null;
  const text = getText(row.text, row.attributedBody);
  if (!text) return null;
  // Defensive text-prefix fallback for any decode-only path that lacks associated_message_type.
  if (isTapbackText(text)) return null;
  // Drop Dunbar's OWN automated outreach/request-info messages before anything else — they carry
  // family/birthday keywords ("birthday", "mailing address") but are not real relationship signal.
  if (isDunbarOutreach(text)) return null;
  if (!matchesKeywords(text)) return null;
  // is_from_me messages have no counterparty handle in this simple join (handle_id 0 → LEFT JOIN
  // null); the spike labels those "me/unknown". WS-E refines contact resolution downstream.
  const handle = row.handle || 'me/unknown';
  return {
    id: String(row.rowid),
    source: 'imessage',
    text,
    handle,
    date: appleDateToIso(row.date),
    is_from_me: Number(row.is_from_me || 0),
  };
}

// ------------------------------------------------ SQL
/**
 * The scan query: message joined to handle, most-recent first, optionally bounded by a Mac-seconds
 * cutoff. `cutoffMacSeconds === null` scans without a time bound (caller relies on `cap`).
 */
function buildScanQuery(cutoffMacSeconds) {
  const { macDateSecondsExpr } = require('dunbar-app/src/utils');
  const dateSecs = macDateSecondsExpr('m.date');
  // Always exclude tapbacks/reactions: only keep rows whose associated_message_type is 0 (NULL→0).
  // Reactions are 2000–2005 (add) / 3000–3005 (remove); their body is a quote of another message.
  const conds = ['COALESCE(m.associated_message_type, 0) = 0'];
  if (cutoffMacSeconds !== null && cutoffMacSeconds !== undefined) {
    conds.push(`${dateSecs} >= ${cutoffMacSeconds}`);
  }
  const where = `WHERE ${conds.join('\n  AND ')}\n`;
  return `
SELECT m.ROWID                    AS rowid,
       m.text                     AS text,
       m.attributedBody           AS attributedBody,
       m.date                     AS date,
       m.is_from_me               AS is_from_me,
       m.associated_message_type  AS associated_message_type,
       h.id                       AS handle
FROM message m
LEFT JOIN handle h ON m.handle_id = h.ROWID
${where}ORDER BY m.date DESC
`;
}

// ------------------------------------------------ producer entry point
/**
 * Read chat.db read-only and return source-tagged candidates, most-recent first. Bounded by a time
 * window (`since`: a Date lower bound, or null for none); `cap` defaults to Infinity (no count cap).
 * Missing DB → empty (never throws); malformed rows are skipped by `rowToCandidate`.
 *
 * @param {object} [o]
 * @param {string} [o.chatDb]  path override (tests never pass the real chat.db)
 * @param {Date|null} [o.since]  lower time bound (default null → no time bound)
 * @param {number} [o.cap]  max candidates to emit (default Infinity → no cap; bound via `since`)
 * @returns {Array<{id, source:'imessage', text, handle, date, is_from_me}>}
 */
function scanCandidates({ chatDb = DEFAULT_CHAT_DB, since = null, cap = Infinity } = {}) {
  if (!fs.existsSync(chatDb)) return [];

  const { openReadonly } = require('dunbar-app/src/sqlite');
  const { dateToMacSeconds } = require('dunbar-app/src/utils');
  const cutoff = since instanceof Date ? dateToMacSeconds(since) : null;

  let db;
  try {
    db = openReadonly(chatDb);
  } catch (err) {
    // The file EXISTS (checked above) but couldn't be opened read-only — a GENUINE failure (Full Disk
    // Access revoked mid-session, a locked/corrupt DB, or a native-driver ABI mismatch). Surfacing it
    // (rather than returning "no candidates") is what fixes the "Discover did nothing" bug: the job
    // turns this into a visible error instead of a silent, misleading empty result. A truly MISSING DB
    // is still the soft `[]` above.
    throw new Error(`Could not open the Messages database (chat.db): ${err && err.message ? err.message : String(err)}`);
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
  DEFAULT_CHAT_DB,
  APPLE_EPOCH,
  KEYWORD_RE,
  decodeAttributedBody,
  getText,
  matchesKeywords,
  appleDateToIso,
  rowToCandidate,
  buildScanQuery,
  scanCandidates,
};
