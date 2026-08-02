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
 * Turn inbound `replies` + CONFIRMED-sent pending `requests` into confirm-then-apply proposals. Each
 * matched reply is run through the LLM `extractModel` for the fields its request asked for, and the
 * model's structured guess is passed to `extractInfoAnswers`, where the model is PRIMARY for the fuzzy
 * fields (address/birthday) but only accepted when GROUNDED in the reply text (so a hallucinated value
 * is dropped), with the deterministic parser as the no-LLM fallback and email/phone format-validated. A
 * reply that yields no accepted field produces no proposal. No side effects — the caller reviews, then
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
 * @param {(text:string, fields:string[])=>Promise<object|null>} [o.extractModel]  the LLM extractor;
 *   resolves a structured guess `{ email?, phone?, mailing_address?, birthday? }` (or null). REQUIRED
 *   for any proposal to be produced.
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
  const pairs = matchReplies(replies, requests, windowMs != null ? { windowMs } : {});
  diag({ event: 'matched', matched: pairs.length });
  const proposals = [];
  for (const { request, reply } of pairs) {
    let modelExtraction = null;
    let extractOk = false;
    let extractError = null;
    try {
      modelExtraction = await extractModel(reply.text, request.fields);
      extractOk = modelExtraction != null;
    } catch (err) {
      modelExtraction = null; // a model hiccup on one reply must not abort the whole sweep
      extractError = err && err.message ? err.message : String(err);
    }
    // The model is PRIMARY for the fuzzy fields (address/birthday), grounded in the reply text; the
    // deterministic parser is the no-LLM fallback, and email/phone stay format-validated. Nothing
    // ungrounded/invalid ever becomes a proposal.
    const { answers, fields, dropped } = extractInfoAnswers(reply.text, request.fields, modelExtraction);
    // NON-PII observability: which KEYS the model returned a value for, and — per requested field the
    // extractor DROPPED — the REASON why (names + reason codes only, never the values). `not-grounded`
    // = a model value that isn't substantiated by the reply; `invalid-format` = a value that failed a
    // format/range validator (email/phone/birthday); `no-value` = nothing was available to extract.
    diag({
      event: 'extracted',
      extractOk,
      extractError,
      fields,
      modelKeys: modelResultKeys(modelExtraction),
      dropped: Array.isArray(request.fields)
        ? request.fields.filter((f) => f in dropped).map((f) => ({ field: f, reason: dropped[f] }))
        : [],
    });
    if (!fields.length) continue; // nothing validated → skip (no empty proposals)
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
  modelResultKeys,
  appleDateToMs,
  buildReplyScanQuery,
  scanInfoReplies,
};
