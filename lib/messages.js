'use strict';

// Thin integration layer over the dunbar-helper package's message CONTENT search, mirroring
// lib/helper.js: it REUSES the helper's tested `searchMessages` reader (installed via the
// `dunbar-app` package name → file:../dunbar-helper) and adds only desktop concerns — the default
// chat.db path and a graceful, typed result envelope. Electron-free so it's unit-testable with an
// injected fake DB (the real better-sqlite3 binary is Electron-ABI-built and won't load under
// `node --test`).
//
// FDA gating and the contact list come from main.js (it probes Full Disk Access and pulls the app
// DB's contacts before calling here), keeping this module free of Electron and the app database.

const { searchMessages } = require('dunbar-app/src/sources/messagesSearch');
const { getCombinedThread } = require('dunbar-app/src/sources/messagesThread');
const { DEFAULT_CHAT_DB } = require('dunbar-app/src/sources/imessage');
const { WhatsAppSource, DEFAULT_WHATSAPP_DB } = require('dunbar-app/src/sources/whatsapp');
const { isNativeModuleError } = require('./helper');

/**
 * Search message content for `query`, scoped to the user's own `contacts`.
 *
 * @param {object}   [o]
 * @param {string}   [o.query]        the search term
 * @param {Array}    [o.contacts]     `[{ personId, name, values: string[] }]` from appdb
 * @param {string}   [o.chatDb]       chat.db path (default the live Messages DB)
 * @param {object}   [o.db]           injected read handle (tests) — bypasses opening chatDb
 * @param {number}   [o.lookbackDays]     scan window override
 * @param {number}   [o.scanLimit]        max messages examined override
 * @param {number}   [o.limit]            max snippets returned override
 * @param {number}   [o.beforeMacSeconds] recency cursor — only return hits strictly older than this
 *                                        (pass the previous page's `nextCursor` to fetch older pages)
 * @returns {{ available: boolean, hits: object[], nextCursor?: number|null, hasMore?: boolean,
 *            driverError?: string|null, error?: string }}
 */
function search({
  query,
  contacts,
  chatDb = DEFAULT_CHAT_DB,
  db,
  lookbackDays,
  scanLimit,
  limit,
  beforeMacSeconds,
} = {}) {
  const trimmed = typeof query === 'string' ? query.trim() : '';
  if (!trimmed || !Array.isArray(contacts) || contacts.length === 0) {
    return { available: true, hits: [], nextCursor: null, hasMore: false };
  }
  try {
    const { hits, nextCursor, hasMore } = searchMessages({
      dbPath: chatDb,
      db,
      query: trimmed,
      contacts,
      lookbackDays,
      scanLimit,
      limit,
      beforeMacSeconds,
    });
    return { available: true, hits, nextCursor, hasMore };
  } catch (err) {
    // A wrong-ABI better-sqlite3 load is an environment problem, not "no results"; surface it so the
    // UI can point at the fix (rebuild the driver) rather than silently showing zero message hits.
    const message = err && err.message ? err.message : String(err);
    return {
      available: false,
      hits: [],
      nextCursor: null,
      hasMore: false,
      driverError: isNativeModuleError(err) ? message : null,
      error: message,
    };
  }
}

/**
 * Fetch ONE bounded, merged page of a person's combined Messages + WhatsApp CONVERSATION for the
 * friend card's "Conversation" section. Thin wrapper over the helper's `getCombinedThread`, adding
 * only desktop concerns: the default chat.db / WhatsApp store paths, resolving the person's contact
 * out of the app-DB contact list, probing WhatsApp availability, and the graceful typed envelope.
 *
 * WhatsApp is best-effort: when its store is missing / unreadable (no Full Disk Access, not
 * installed), the section shows Messages only — `whatsappAvailable:false`, never an error.
 *
 * @param {object}   [o]
 * @param {string}   [o.personId]           the person whose thread to read (used to find the contact)
 * @param {string}   [o.handle]             a fallback handle when the person isn't in `contacts`
 * @param {Array}    [o.contacts]           `[{ personId, name, values: string[] }]` from appdb
 * @param {object}   [o.contact]            a pre-resolved single contact (bypasses `contacts` lookup)
 * @param {number}   [o.chatId]             exact clicked chat ROWID (zero in on this thread)
 * @param {number}   [o.aroundMessageRowId] clicked message ROWID to highlight + scroll to
 * @param {number}   [o.aroundMacSeconds]   clicked message time (seeds the deep-link scan)
 * @param {number}   [o.beforeMacSeconds]   recency cursor for older-page (scroll-up) paging
 * @param {number}   [o.limit]              timeline items per page
 * @param {string}   [o.chatDb]             chat.db path (default the live Messages DB)
 * @param {string}   [o.whatsappDb]         WhatsApp store path (default the live store)
 * @param {object}   [o.db]                 injected chat.db read handle (tests)
 * @param {object}   [o.waDb]               injected WhatsApp read handle (tests)
 * @param {boolean}  [o.whatsappAvailable]  override the WhatsApp availability probe (tests)
 * @returns {{ available: boolean, items: object[], nextCursor: number|null, hasMore: boolean,
 *            whatsappAvailable: boolean, focusId?: string|null, driverError?: string|null,
 *            error?: string }}
 */
function getThread({
  personId,
  handle,
  contacts,
  contact,
  chatId,
  aroundMessageRowId,
  aroundMacSeconds,
  beforeMacSeconds,
  limit,
  chatDb = DEFAULT_CHAT_DB,
  whatsappDb = DEFAULT_WHATSAPP_DB,
  db,
  waDb,
  whatsappAvailable,
} = {}) {
  // Resolve the person's contact (name + all phone/email values) so both readers can scope to them.
  const resolved =
    contact ||
    (Array.isArray(contacts) ? contacts.find((c) => c && c.personId === personId) : null) ||
    (personId != null ? { personId, name: '', values: handle ? [handle] : [] } : null);
  if (!resolved) {
    return { available: true, items: [], nextCursor: null, hasMore: false, whatsappAvailable: false, focusId: null };
  }

  // Probe WhatsApp availability once (unless the caller told us or injected a handle). A missing /
  // unreadable store simply means Messages-only — never an error.
  let waAvail = whatsappAvailable;
  if (waAvail === undefined) {
    if (waDb != null) waAvail = true;
    else {
      try {
        waAvail = new WhatsAppSource(whatsappDb).isAvailable();
      } catch {
        waAvail = false;
      }
    }
  }

  try {
    const res = getCombinedThread({
      dbPath: chatDb,
      db,
      whatsappDbPath: waAvail ? whatsappDb : undefined,
      waDb,
      whatsappAvailable: waAvail,
      contact: resolved,
      // Full contact list lets GROUP message senders resolve to a known contact name (else handle).
      contacts: Array.isArray(contacts) ? contacts : undefined,
      chatId,
      aroundMessageRowId,
      aroundMacSeconds,
      beforeMacSeconds,
      limit,
    });
    return { available: true, ...res };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return {
      available: false,
      items: [],
      nextCursor: null,
      hasMore: false,
      whatsappAvailable: false,
      focusId: null,
      driverError: isNativeModuleError(err) ? message : null,
      error: message,
    };
  }
}

/**
 * For a BOUNDED set of people, return each person's LATEST-message direction — the input the Today
 * unified inbox needs to lead with "unread" (they messaged last) conversations. Reuses the tested
 * combined-thread reader (`getCombinedThread`) with a 1-item window per person, sharing ONE chat.db
 * (and one WhatsApp) read handle across the whole set so the bounded scan opens each store at most
 * once. Deliberately NOT a bulk scan of all threads — the caller passes only the recency-windowed,
 * capped candidate person set.
 *
 * Best-effort per person: a person whose latest message can't be read (no thread, unresolved contact)
 * is simply omitted from `directions` — the app treats an absent entry as "direction unknown" (i.e.
 * not unread). A wrong-ABI driver load is surfaced as `available:false` with `driverError`, exactly
 * like `search` / `getThread`, so the UI can point at the fix rather than silently show no unreads.
 *
 * @param {object}    [o]
 * @param {string[]}  [o.personIds]         the bounded candidate person ids (recency-windowed + capped)
 * @param {Array}     [o.contacts]          `[{ personId, name, values: string[] }]` from appdb
 * @param {string}    [o.chatDb]            chat.db path (default the live Messages DB)
 * @param {string}    [o.whatsappDb]        WhatsApp store path (default the live store)
 * @param {object}    [o.db]                injected chat.db read handle (tests) — bypasses opening chatDb
 * @param {object}    [o.waDb]              injected WhatsApp read handle (tests)
 * @param {boolean}   [o.whatsappAvailable] override the WhatsApp availability probe (tests)
 * @param {number}    [o.cap]               hard ceiling on people probed (default 80)
 * @returns {{ available: boolean, directions: Array<{personId: string, lastMessageAt: number,
 *            isFromMe: boolean}>, driverError?: string|null, error?: string }}
 */
function getRecentDirections({
  personIds,
  contacts,
  chatDb = DEFAULT_CHAT_DB,
  whatsappDb = DEFAULT_WHATSAPP_DB,
  db,
  waDb,
  whatsappAvailable,
  cap = 80,
} = {}) {
  const ids = Array.isArray(personIds)
    ? [...new Set(personIds.filter((id) => typeof id === 'string' && id))].slice(0, cap)
    : [];
  if (ids.length === 0) return { available: true, directions: [] };

  const byId = new Map(
    (Array.isArray(contacts) ? contacts : []).map((c) => [c && c.personId, c]),
  );

  const { openReadonly } = require('dunbar-app/src/sqlite');

  let ownDb = null;
  let ownWaDb = null;
  try {
    const chatDbHandle = db || (ownDb = openReadonly(chatDb));

    // Probe WhatsApp availability once for the whole batch (unless told / injected). A missing or
    // unreadable store simply means Messages-only — never an error.
    let waAvail = whatsappAvailable;
    if (waAvail === undefined) {
      if (waDb != null) waAvail = true;
      else {
        try {
          waAvail = new WhatsAppSource(whatsappDb).isAvailable();
        } catch {
          waAvail = false;
        }
      }
    }
    let waHandle = waDb || null;
    if (!waHandle && waAvail && whatsappDb) {
      try {
        waHandle = ownWaDb = openReadonly(whatsappDb);
      } catch {
        waAvail = false;
      }
    }

    const directions = [];
    for (const personId of ids) {
      const contact = byId.get(personId) || { personId, name: '', values: [] };
      // One item is all we need: the tail (newest) message and its direction.
      const res = getCombinedThread({
        db: chatDbHandle,
        waDb: waHandle,
        whatsappAvailable: waAvail && !!waHandle,
        contact,
        contacts: Array.isArray(contacts) ? contacts : undefined,
        limit: 1,
      });
      const items = Array.isArray(res.items) ? res.items : [];
      if (items.length === 0) continue;
      const last = items[items.length - 1]; // ascending timeline → newest is last
      const lastMessageAt = last.date ? Date.parse(last.date) : NaN;
      if (!Number.isFinite(lastMessageAt)) continue;
      directions.push({ personId, lastMessageAt, isFromMe: !!last.isFromMe });
    }
    return { available: true, directions };
  } catch (err) {
    // A wrong-ABI better-sqlite3 load is an environment problem, not "no directions"; surface it so
    // the UI can point at the fix (rebuild the driver) rather than silently showing zero unreads.
    const message = err && err.message ? err.message : String(err);
    return {
      available: false,
      directions: [],
      driverError: isNativeModuleError(err) ? message : null,
      error: message,
    };
  } finally {
    if (ownDb && typeof ownDb.close === 'function') ownDb.close();
    if (ownWaDb && typeof ownWaDb.close === 'function') ownWaDb.close();
  }
}

module.exports = { search, getThread, getRecentDirections, DEFAULT_CHAT_DB };
