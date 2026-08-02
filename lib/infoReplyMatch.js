'use strict';

// TEXT-BACK REPLY MATCHER (pure) — the desktop half of the "Request updated
// information · text-back" path. Given a friend's inbound Messages reply and the
// set of CONFIRMED-sent, still-pending info requests (from the app view over
// `window.__dunbarListPendingInfoRequests`), decide which request the reply
// answers — or none.
//
// LOCKED DEFAULTS (D1/D2): match by SENDER HANDLE → person + RECENCY only (no
// token/marker is embedded in the outgoing message). A reply matches a request
// when the sender's handle equals one of the person's handles AND the reply
// arrives AFTER the request was sent, within a 30-day window (and before expiry).
// Among several eligible requests the MOST-RECENTLY-SENT one wins (it's the ask
// the friend is most plausibly answering).
//
// This module is side-effect-free and independent (it never reads chat.db or the
// app DB) so it unit-tests against synthetic rows. Noise filtering
// (Dunbar's own outreach, tapbacks/reactions, outbound messages) is applied here
// too, reusing the shared `dunbarOutreach` predicates so our own text-back
// invitation is never mistaken for the friend's answer.

const { isDunbarOutreach, isTapbackText, isReactionMessageType } = require('./dunbarOutreach');

const DAY_MS = 24 * 60 * 60 * 1000;
/** D2: the reply must land within 30 days of the request being sent. */
const DEFAULT_WINDOW_MS = 30 * DAY_MS;

/**
 * Normalize a messaging handle for equality comparison. Emails → trimmed
 * lowercase; phone numbers → their national-significant tail (last 10 digits)
 * so `+1 415-555-0100`, `1 (415) 555 0100`, and `415-555-0100` all compare
 * equal. Returns '' when the input is empty/unusable.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeHandle(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s.includes('@')) return s.toLowerCase();
  const digits = s.replace(/[^\d]/g, '');
  if (!digits) return s.toLowerCase();
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** The set of normalized handles a pending request can be matched on (its person's phone/email). */
function handleSetFor(request) {
  const set = new Set();
  const list = request && Array.isArray(request.handles) ? request.handles : [];
  for (const h of list) {
    const n = normalizeHandle(h);
    if (n) set.add(n);
  }
  return set;
}

/**
 * Is this inbound row eligible to be considered a friend's answer at all? Drops
 * outbound (`isFromMe`) messages, tapbacks/reactions (by type OR text shape),
 * empty bodies, and — crucially — Dunbar's OWN outreach/text-back invitation, so
 * the message we just sent is never parsed back in as the friend's reply.
 * @param {{text?:string,isFromMe?:number|boolean,associatedMessageType?:number|string}} reply
 * @returns {boolean}
 */
function isEligibleReply(reply) {
  if (!reply) return false;
  if (reply.isFromMe === 1 || reply.isFromMe === true) return false;
  if (isReactionMessageType(reply.associatedMessageType)) return false;
  const text = String(reply.text || '').trim();
  if (!text) return false;
  if (isTapbackText(text)) return false;
  if (isDunbarOutreach(text)) return false;
  return true;
}

/**
 * Match one inbound reply to the best pending info request, or null.
 *
 * @param {{handle?:string, text?:string, timestampMs?:number,
 *          isFromMe?:number|boolean, associatedMessageType?:number|string}} reply
 * @param {Array<{token:string, personId:string, sentAt:number, expiresAt?:number,
 *          status?:string, handles?:string[]}>} requests  pending, confirmed-sent requests
 * @param {{windowMs?:number}} [opts]
 * @returns {object|null} the matched request row (from `requests`) or null
 */
function matchReplyToRequest(reply, requests, opts = {}) {
  if (!isEligibleReply(reply)) return null;
  const windowMs = Number.isFinite(opts.windowMs) ? opts.windowMs : DEFAULT_WINDOW_MS;
  const sender = normalizeHandle(reply.handle);
  if (!sender) return null;
  const replyAt = Number(reply.timestampMs);
  if (!Number.isFinite(replyAt)) return null;

  let best = null;
  for (const req of Array.isArray(requests) ? requests : []) {
    if (!req) continue;
    if (req.status && req.status !== 'pending') continue; // already answered/closed
    if (!handleSetFor(req).has(sender)) continue; // sender isn't this request's person
    const sentAt = Number(req.sentAt);
    if (!Number.isFinite(sentAt)) continue;
    if (replyAt < sentAt) continue; // a reply can't precede the ask
    if (replyAt - sentAt > windowMs) continue; // …and must be within the window
    const expiresAt = Number(req.expiresAt);
    if (Number.isFinite(expiresAt) && replyAt > expiresAt) continue; // past the link's life
    if (!best || sentAt > Number(best.sentAt)) best = req; // most-recent ask wins
  }
  return best;
}

/**
 * Match a BATCH of inbound replies against the pending requests, returning the
 * best (request, reply) pairing per request token — at most one reply per
 * request (the earliest eligible reply after the ask, so we import the friend's
 * first answer rather than a later correction we might double-apply). Replies
 * that match nothing are ignored.
 *
 * @returns {Array<{request:object, reply:object}>}
 */
function matchReplies(replies, requests, opts = {}) {
  const byToken = new Map();
  for (const reply of Array.isArray(replies) ? replies : []) {
    const req = matchReplyToRequest(reply, requests, opts);
    if (!req) continue;
    const existing = byToken.get(req.token);
    if (!existing || Number(reply.timestampMs) < Number(existing.reply.timestampMs)) {
      byToken.set(req.token, { request: req, reply });
    }
  }
  return [...byToken.values()];
}

module.exports = {
  DAY_MS,
  DEFAULT_WINDOW_MS,
  normalizeHandle,
  handleSetFor,
  isEligibleReply,
  matchReplyToRequest,
  matchReplies,
};
