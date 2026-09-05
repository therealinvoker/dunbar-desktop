'use strict';

// Resolve WHICH handle + service an outbound Messages send should use for a friend, from the live
// macOS Messages history (chat.db).
//
// WHY THIS EXISTS — the "wrong number, force-iMessage" bug:
//   The inbox composer used to address the friend's STORED PRIMARY number and messagesSend forced the
//   iMessage account. When a friend has TWO numbers and the real conversation lives on the SECONDARY
//   one, that primary number could be a handle whose iMessage isn't deliverable — Messages accepts the
//   AppleEvent (so Dunbar reports success), then the blue bubble silently goes "Not Delivered". (Daniel
//   Dubois: real iMessage thread on +1 647…, but the send went to the primary +1 437… over iMessage and
//   bounced with error 22.)
//
//   The dependable fix is to send to the handle the conversation is ACTUALLY happening on, over the
//   service that conversation uses. This module reads chat.db for a person's candidate handles and
//   returns the { handle, service } of their most-recent DELIVERED/RECEIVED message — the number that
//   demonstrably reaches them, on iMessage or SMS as history shows.
//
// A failed outbound (is_from_me = 1 AND is_sent = 0, e.g. that very bounce) is EXCLUDED from "good"
// history, so the offending send can never nominate its own dead handle as the target next time.
//
// Electron-free + dependency-injected (`queryImpl`) so the SELECT builder + ranking unit-test without
// opening a real database (the real better-sqlite3 binary is Electron-ABI-built and won't load under
// `node --test`). FDA gating + candidate-handle gathering live in main.js.

const { queryDb } = require('dunbar-app/src/sqlite');
const { DEFAULT_CHAT_DB } = require('dunbar-app/src/sources/imessage');
const { macDateSecondsExpr } = require('dunbar-app/src/utils');

/**
 * Is `value` a plausible message handle (a phone number or an email)? Filters out the non-messaging
 * `contact_points` rows appdb unions into a person's `values` (e.g. a `contacts-id` like
 * `1B12…:ABPerson`), which would never match a chat.db handle and only bloat the `IN (…)` list.
 */
function isLikelyHandle(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) return false;
  if (v.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); // email
  const digits = v.replace(/[^0-9]/g, '');
  // A phone handle: mostly phone punctuation, at least 7 digits, and no letters/colons (drops UUIDs).
  return digits.length >= 7 && /^[+()\-.\s0-9]+$/.test(v);
}

/** SQL string literal for a handle: single-quote-escaped (values are already handle-shaped). */
function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Normalize a chat.db `message.service` to one of two ROUTING tokens: 'imessage' or 'sms'.
 *
 * iMessage is the ONLY blue path. Every other service chat.db reports — SMS, RCS, MMS — is a green
 * "text" message that macOS routes through the SMS account, and AppleScript exposes no separate
 * RCS/MMS service type: `1st account whose service type = SMS` IS the text account for all of them
 * (see lib/messagesSend.js). So we collapse everything that is NOT iMessage to 'sms' (the text path).
 *
 * This is the "Harry" fix: his live thread is RCS (green). The old rule matched only 'sms' and let RCS
 * fall through to 'imessage', so the ack was forced onto iMessage and silently bounced "Not Delivered"
 * (error 22). Only an EXACT iMessage stays blue; anything else (incl. empty/unknown) routes as text,
 * which never queues an undeliverable blue bubble.
 */
function normalizeService(service) {
  return String(service || '').trim().toLowerCase() === 'imessage' ? 'imessage' : 'sms';
}

/**
 * PURE: the per-(handle, service) recency query. For each candidate handle it takes the newest "good"
 * message time — good = inbound OR a successfully-sent outbound (`is_from_me = 0 OR is_sent = 1`) that
 * did NOT error (`error = 0 OR error IS NULL`). Grouped by handle AND service so a number that has both
 * an SMS and an iMessage handle row reports each separately and the ranker can pick the live one.
 *
 * Values are inlined (queryDb takes no bound params); every value is single-quote-escaped and the
 * caller only ever passes handle-shaped strings (see isLikelyHandle), so there is no injection surface.
 */
function buildTargetQuery(handles) {
  const list = handles.map(sqlLiteral).join(', ');
  const dateSecs = macDateSecondsExpr('m.date');
  return `
SELECT h.id AS handle,
       m.service AS service,
       MAX(CASE WHEN (m.is_from_me = 0 OR m.is_sent = 1)
                 AND (m.error = 0 OR m.error IS NULL)
                THEN ${dateSecs} END) AS last_good
FROM handle h
JOIN message m ON m.handle_id = h.ROWID
WHERE h.id IN (${list})
GROUP BY h.id, m.service
HAVING last_good IS NOT NULL
ORDER BY last_good DESC
`;
}

/**
 * PURE: pick the { handle, service } with the newest "good" message across the query rows. Returns null
 * when there's no usable history. Ties (same last_good) keep the first row, which the query already
 * ordered newest-first.
 *
 * @param {Array<{ handle?: string, service?: string, last_good?: number }>} rows
 * @returns {{ handle: string, service: 'imessage'|'sms' } | null}
 */
function pickBestTarget(rows) {
  let best = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const handle = row && typeof row.handle === 'string' ? row.handle.trim() : '';
    const at = Number(row && row.last_good);
    if (!handle || !Number.isFinite(at)) continue;
    if (!best || at > best.at) best = { handle, service: normalizeService(row.service), at };
  }
  return best ? { handle: best.handle, service: best.service } : null;
}

/**
 * Resolve the best outbound { handle, service } for a friend from their live Messages history.
 *
 * @param {object}   [o]
 * @param {string[]} [o.handles]   candidate handles (the friend's phones/emails); filtered + deduped
 * @param {string}   [o.chatDb]    chat.db path (default the live Messages DB)
 * @param {(sql: string) => Array} [o.queryImpl] injected reader (tests); defaults to queryDb(chatDb)
 * @returns {{ handle: string, service: 'imessage'|'sms' } | null} null when nothing resolves (caller
 *          then keeps its original handle + the default iMessage→SMS behaviour)
 */
function resolveOutboundTarget({ handles, chatDb = DEFAULT_CHAT_DB, queryImpl } = {}) {
  const clean = [];
  const seen = new Set();
  for (const h of Array.isArray(handles) ? handles : []) {
    const v = typeof h === 'string' ? h.trim() : '';
    if (!v || seen.has(v) || !isLikelyHandle(v)) continue;
    seen.add(v);
    clean.push(v);
  }
  if (clean.length === 0) return null;

  const run = typeof queryImpl === 'function' ? queryImpl : (sql) => queryDb(chatDb, sql);
  let rows;
  try {
    rows = run(buildTargetQuery(clean));
  } catch {
    return null; // FDA missing / driver ABI / unreadable → caller falls back to the given handle
  }
  return pickBestTarget(rows);
}

module.exports = {
  isLikelyHandle,
  sqlLiteral,
  normalizeService,
  buildTargetQuery,
  pickBestTarget,
  resolveOutboundTarget,
};
