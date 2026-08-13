'use strict';

// TEXT-BACK SWEEP orchestrator — glues the pure matcher + extractor into the
// confirm-then-apply proposal list the desktop surfaces. Flow:
//
//   pending requests (app view) ─┐
//                                ├─► matchReplies (all replies/req, K-bounded) ─► dedupe ─►
//   inbound chat.db replies ─────┘        per-message extractInfoAnswers ─► MERGE ─► proposals
//
//   proposals = [{ token, personId, fields, answers, reply }]  (NOTHING is applied here)
//
// A proposal on the TOKEN path (a reply to a real Assistant Request) is AUTO-APPLIED by the caller —
// see main.js autoApplyInfoProposals — because everything in `answers` has already passed the grounding
// / plausibility / format gates below; anything that failed them was dropped here and never became a
// proposal. Token-LESS proposals (shared vCard, free text) still go to the user for a one-tap accept
// before `window.__dunbarApplyInfoAnswer` lands them. `buildInfoAnswerProposals` is PURE (matcher + extractor only)
// so it unit-tests without the native SQLite driver; `scanInfoReplies` is the one
// impure entry point (lazy-requires the driver + chat.db, read-only).

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { matchReplies } = require('./infoReplyMatch');
const { extractInfoAnswers, normalizeForGrounding } = require('./infoAnswerExtract');
const { getText, APPLE_EPOCH } = require('./chatdbCandidates');

/**
 * Collapse duplicate / near-duplicate replies so the address-sent-twice case is a SINGLE extraction.
 * Two replies are "the same" when their text normalizes equally (`normalizeForGrounding`: lowercased,
 * punctuation-stripped, whitespace-collapsed), so "123 Main St." and "123 main st" merge but a genuine
 * CORRECTION ("125 Main St") — different normalized text — is preserved and flows through the
 * latest-wins merge. We keep the LATEST-timestamp instance of each normalized text and return the kept
 * replies in ASCENDING timestamp order (so a later message overwrites an earlier one on merge).
 * @param {Array<{text?:string, timestampMs?:number}>} replies
 * @returns {Array}
 */
function dedupeRepliesByText(replies) {
  const byNorm = new Map();
  for (const reply of Array.isArray(replies) ? replies : []) {
    const key = normalizeForGrounding(reply && reply.text);
    const existing = byNorm.get(key);
    if (!existing || Number(reply.timestampMs) >= Number(existing.timestampMs)) byNorm.set(key, reply);
  }
  return [...byNorm.values()].sort((a, b) => Number(a.timestampMs) - Number(b.timestampMs));
}

const DEFAULT_CHAT_DB = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');

/**
 * Turn inbound `replies` + CONFIRMED-sent pending `requests` into confirm-then-apply proposals. Every
 * eligible reply for a request (bounded to the most-recent K per request by the matcher) is extracted
 * INDEPENDENTLY — each message is run through the LLM `extractModel` for the fields its request asked
 * for, and the model's structured guess is passed to `extractInfoAnswers`, where the model is PRIMARY
 * for the fuzzy fields (address/birthday) but only accepted when GROUNDED in that message's text (so a
 * hallucinated value is dropped), with the deterministic parser as the no-LLM fallback and email/phone
 * format-validated. The per-message results are then MERGED into ONE proposal per request: a UNION
 * across different fields (address from one message, birthday from another) with LATEST-WINS for the
 * same field (a later message is treated as a correction). Duplicate/near-duplicate messages are
 * collapsed before extraction so an identical answer sent twice is a single extraction. A request whose
 * messages yield no accepted field produces no proposal. No side effects — the caller reviews, then
 * applies per field.
 *
 * The LLM is the PRIMARY extractor here (freeform replies defeat regex), so `extractModel` is
 * REQUIRED to produce any proposals: with no extractor (no LLM configured/available) this returns
 * `[]` — the gate that keeps low-confidence, regex-only proposals off the review surface. The
 * extractor is injected (not imported) so unit tests can supply a fake provider and main.js can wire
 * the selected model provider.
 *
 * @param {object} o
 * @param {Array} o.replies   inbound normalized replies (from scanInfoReplies)
 * @param {Array} o.requests  CONFIRMED-sent pending requests (token + personId + fields + handles)
 * @param {number} [o.windowMs]  recency window for matching
 * @param {(text:string, fields:string[], meta?:{rowid?:number, timestampMs?:number, handle?:string})=>Promise<object|null>} [o.extractModel]
 *   the LLM extractor; resolves a structured guess `{ email?, phone?, mailing_address?, birthday? }`
 *   (or null). REQUIRED for any proposal to be produced. Called as `extractModel(text, fields, meta)`
 *   where `meta` carries the reply's message identity — passed ADDITIVELY so a caching wrapper (see
 *   `lib/infoExtractCache`) can memoize per `(message, fields, model-identity)`; extractors that take
 *   only `(text, fields)` ignore it and behave exactly as before.
 * @param {(event:object)=>void} [o.onDiag]  optional NON-PII diagnostics sink (counts + field NAMES
 *   only — never message bodies or values) for observability. Never affects behavior.
 * @returns {Promise<Array<{token:string, personId:string, fields:string[], answers:object, reply:object}>>}
 */
async function buildInfoAnswerProposals({ replies, requests, windowMs, extractModel, onDiag } = {}) {
  const diag = typeof onDiag === 'function' ? onDiag : () => {};
  // The LLM is the authority on freeform replies: no extractor → no review (never surface regex-only
  // proposals). This is the desktop-side half of the "path 2 requires an available LLM" gate.
  if (typeof extractModel !== 'function') {
    diag({ event: 'no-extractor' });
    return [];
  }
  const groups = matchReplies(replies, requests, windowMs != null ? { windowMs } : {});
  diag({ event: 'matched', matched: groups.length });
  const proposals = [];
  for (const { request, replies: matched } of groups) {
    // Collapse duplicate/near-duplicate texts (address sent twice → one extraction), keep ASCENDING
    // by time so a later message wins per field on merge. A genuine correction (different normalized
    // text) survives and overwrites the earlier value.
    const candidates = dedupeRepliesByText(matched);
    const answers = {}; // merged across messages: union of DIFFERENT fields, latest-wins for the SAME field
    let contributingReply = null; // the LATEST reply that produced ≥1 accepted field (for the excerpt)
    for (const reply of candidates) {
      let modelExtraction = null;
      let extractOk = false;
      let extractError = null;
      try {
        // Extract PER MESSAGE so grounding (isAddressGrounded / isBirthdayGrounded) stays tight against
        // that one message's text — we never concatenate messages into a single prompt. `meta` carries
        // the message identity ({ rowid, timestampMs, handle }) additively so an injected caching
        // extractor can memoize per message; extractors that ignore it (fakes, older callers) are
        // unaffected.
        modelExtraction = await extractModel(reply.text, request.fields, {
          rowid: reply.rowid,
          timestampMs: reply.timestampMs,
          handle: reply.handle,
        });
        extractOk = modelExtraction != null;
      } catch (err) {
        modelExtraction = null; // a model hiccup on one reply must not abort the whole sweep
        extractError = err && err.message ? err.message : String(err);
      }
      // The model is PRIMARY for the fuzzy fields (address/birthday), grounded in the reply text; the
      // deterministic parser is the no-LLM fallback, and email/phone stay format-validated. Nothing
      // ungrounded/invalid ever becomes a proposal.
      const { answers: msgAnswers, fields: msgFields, dropped } = extractInfoAnswers(
        reply.text,
        request.fields,
        modelExtraction,
      );
      // NON-PII observability: which KEYS the model returned a value for, and — per requested field the
      // extractor DROPPED — the REASON why (names + reason codes only, never the values). `not-grounded`
      // = a model value that isn't substantiated by the reply; `invalid-format` = a value that failed a
      // format/range validator (email/phone/birthday); `no-value` = nothing was available to extract.
      diag({
        event: 'extracted',
        extractOk,
        extractError,
        fields: msgFields,
        modelKeys: modelResultKeys(modelExtraction),
        dropped: Array.isArray(request.fields)
          ? request.fields.filter((f) => f in dropped).map((f) => ({ field: f, reason: dropped[f] }))
          : [],
      });
      // Merge: union across DIFFERENT fields; for the SAME field, the LATER message wins (we iterate
      // ascending by time, so a later accepted value overwrites an earlier one — a correction).
      if (msgFields.length) {
        for (const f of msgFields) answers[f] = msgAnswers[f];
        contributingReply = reply; // ascending order → ends on the latest contributing message
      }
    }
    const fields = Object.keys(answers);
    if (!fields.length) continue; // nothing validated across ANY message → skip (no empty proposals)
    // Keep the per-request result as ONE proposal (same shape the app + desktop chrome consume). The
    // `reply` is the latest message that contributed a field, so the review excerpt shows real context.
    const reply = contributingReply || candidates[candidates.length - 1] || null;
    proposals.push({ token: request.token, personId: request.personId, fields, answers, reply });
  }
  diag({ event: 'proposals', count: proposals.length });
  return proposals;
}

/**
 * The KEY NAMES a model extraction actually carried a value for (never the values themselves) — a
 * non-PII signal for the diag sink so we can tell "model returned nothing" from "model returned a
 * value the validator rejected". Returns [] for a null/empty guess.
 */
function modelResultKeys(model) {
  if (!model || typeof model !== 'object') return [];
  return Object.keys(model).filter((k) => model[k] != null && model[k] !== '');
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
 * restricted to ONE-TO-ONE chats, optionally bounded by a Mac-seconds cutoff,
 * most-recent first.
 *
 * STRICT 1:1 SCOPING — we only ever consider a friend's DIRECT reply, never a
 * message they happened to send in a GROUP thread. The `one_to_one` CTE mirrors
 * the pattern already used by `lib/selfUpdatePoll.js` and
 * `dunbar-helper/src/sources/imessage.js`: group `chat_handle_join` by `chat_id`
 * and keep only chats with exactly one participant handle (`HAVING COUNT(*) = 1`);
 * group chats join to multiple handles and are dropped. Messages are then reached
 * through `chat_message_join`, so a reply is scanned only if it lives in a 1:1
 * chat with the sender. The returned row shape is UNCHANGED (rowid, text,
 * attributedBody, date, is_from_me, associated_message_type, handle) so
 * downstream code (getText + normalization) is untouched.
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
WITH one_to_one AS (
    SELECT chat_id, MIN(handle_id) AS handle_id
    FROM chat_handle_join
    GROUP BY chat_id
    HAVING COUNT(*) = 1
)
SELECT m.ROWID                    AS rowid,
       m.text                     AS text,
       m.attributedBody           AS attributedBody,
       m.date                     AS date,
       m.is_from_me               AS is_from_me,
       m.associated_message_type  AS associated_message_type,
       h.id                       AS handle
FROM one_to_one o
JOIN handle h              ON h.ROWID = o.handle_id
JOIN chat_message_join cmj ON cmj.chat_id = o.chat_id
JOIN message m             ON m.ROWID = cmj.message_id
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
 * The returned `rowid` (stable chat.db message ROWID) is carried through UNCHANGED for the extraction
 * cache to key on (see `lib/infoExtractCache`); it never affects matching/extraction behavior.
 *
 * @param {{chatDb?:string, sinceMs?:number|null, cap?:number}} [o]
 * @returns {Array<{rowid:number|null, handle:string, text:string, timestampMs:number|null, isFromMe:number, associatedMessageType:number}>}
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
        rowid: row.rowid != null ? Number(row.rowid) : null,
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
  dedupeRepliesByText,
  modelResultKeys,
  appleDateToMs,
  buildReplyScanQuery,
  scanInfoReplies,
};
