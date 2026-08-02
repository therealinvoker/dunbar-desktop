'use strict';

// TEXT-BACK SWEEP orchestrator — glues the pure matcher + extractor into the
// confirm-then-apply proposal list the desktop surfaces. Flow:
//
//   pending requests (app view) ─┐
//                                ├─► matchReplies ─► extractInfoAnswers ─► proposals
//   inbound chat.db replies ─────┘
//
//   proposals = [{ token, personId, fields, answers, reply }]  (NOTHING is applied here)
//
// Per the locked D3 default the proposals are REVIEWED by the user (one-tap
// accept) before `window.__dunbarApplyInfoAnswer` lands them through the shared
// repository seam. `buildInfoAnswerProposals` is PURE (matcher + extractor only)
// so it unit-tests without the native SQLite driver; `scanInfoReplies` is the one
// impure entry point (lazy-requires the driver + chat.db, read-only).

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { matchReplies } = require('./infoReplyMatch');
const { extractInfoAnswers } = require('./infoAnswerExtract');
const { getText, APPLE_EPOCH } = require('./chatdbCandidates');

const DEFAULT_CHAT_DB = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');

/**
 * PURE: turn inbound `replies` + CONFIRMED-sent pending `requests` into
 * confirm-then-apply proposals. Each matched reply is parsed for exactly the
 * fields its request asked for; a reply that yields no validated field produces
 * no proposal. No side effects — the caller reviews, then applies.
 *
 * @param {{replies:Array, requests:Array, windowMs?:number}} o
 * @returns {Array<{token:string, personId:string, fields:string[], answers:object, reply:object}>}
 */
function buildInfoAnswerProposals({ replies, requests, windowMs } = {}) {
  const pairs = matchReplies(replies, requests, windowMs != null ? { windowMs } : {});
  const proposals = [];
  for (const { request, reply } of pairs) {
    const { answers, fields } = extractInfoAnswers(reply.text, request.fields);
    if (!fields.length) continue; // nothing parseable → skip (no empty proposals)
    proposals.push({ token: request.token, personId: request.personId, fields, answers, reply });
  }
  return proposals;
}

/** Apple-epoch (ns or s since 2001) → epoch MILLISECONDS. Mirrors chatdbCandidates' ns/s split. */
function appleDateToMs(d) {
  const n = Number(d);
  if (!Number.isFinite(n)) return null;
  const secs = n > 10_000_000_000 ? n / 1_000_000_000 + APPLE_EPOCH : n + APPLE_EPOCH;
  return Math.round(secs * 1000);
}

/**
 * The inbound-reply scan query: INBOUND (is_from_me = 0), non-reaction rows only,
 * optionally bounded by a Mac-seconds cutoff, most-recent first.
 */
function buildReplyScanQuery(cutoffMacSeconds) {
  const { macDateSecondsExpr } = require('dunbar-app/src/utils');
  const dateSecs = macDateSecondsExpr('m.date');
  const conds = ['COALESCE(m.associated_message_type, 0) = 0', 'm.is_from_me = 0'];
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

/**
 * Read chat.db READ-ONLY for INBOUND messages (never mutates it) and return
 * normalized replies for the matcher: {handle, text, timestampMs, isFromMe,
 * associatedMessageType}. Deliberately NO family/birthday keyword filter (a
 * direct reply — "123 Main St" — carries no keyword). Missing DB → [] (soft);
 * an EXISTING-but-unreadable DB throws (FDA revoked / driver ABI) so the caller
 * surfaces it rather than silently importing nothing.
 *
 * @param {{chatDb?:string, sinceMs?:number|null, cap?:number}} [o]
 * @returns {Array<{handle:string, text:string, timestampMs:number|null, isFromMe:number, associatedMessageType:number}>}
 */
function scanInfoReplies({ chatDb = DEFAULT_CHAT_DB, sinceMs = null, cap = 2000 } = {}) {
  if (!fs.existsSync(chatDb)) return [];

  const { openReadonly } = require('dunbar-app/src/sqlite');
  const { dateToMacSeconds } = require('dunbar-app/src/utils');
  const cutoff = Number.isFinite(sinceMs) ? dateToMacSeconds(new Date(sinceMs)) : null;

  let db;
  try {
    db = openReadonly(chatDb);
  } catch (err) {
    throw new Error(
      `Could not open the Messages database (chat.db): ${err && err.message ? err.message : String(err)}`,
    );
  }

  const replies = [];
  try {
    for (const row of db.prepare(buildReplyScanQuery(cutoff)).iterate()) {
      const text = getText(row.text, row.attributedBody);
      if (!text) continue;
      replies.push({
        handle: row.handle || '',
        text,
        timestampMs: appleDateToMs(row.date),
        isFromMe: Number(row.is_from_me || 0),
        associatedMessageType: Number(row.associated_message_type || 0),
      });
      if (replies.length >= cap) break;
    }
  } finally {
    db.close();
  }
  return replies;
}

module.exports = {
  DEFAULT_CHAT_DB,
  buildInfoAnswerProposals,
  appleDateToMs,
  buildReplyScanQuery,
  scanInfoReplies,
};
