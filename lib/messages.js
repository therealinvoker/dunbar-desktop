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
const {
  getCombinedThread,
  getCombinedThreadAsync,
  getRecentDirections,
  configureAttachmentCache,
} = require('dunbar-app/src/sources/messagesThread');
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
function getThread(params = {}) {
  const prepared = prepareThreadRead(params);
  if (prepared.envelope) return prepared.envelope;
  try {
    return { available: true, ...getCombinedThread(prepared.args) };
  } catch (err) {
    return threadReadFailure(err);
  }
}

/**
 * {@link getThread} for callers that can await. Identical arguments and result; the only difference
 * is that the page's not-yet-converted HEIC photos are transcoded in parallel instead of one at a
 * time, which keeps the main process responsive while they run (see the helper's
 * `getCombinedThreadAsync`). Preferred from the `messages-thread` IPC handler.
 */
async function getThreadAsync(params = {}) {
  const prepared = prepareThreadRead(params);
  if (prepared.envelope) return prepared.envelope;
  try {
    return { available: true, ...(await getCombinedThreadAsync(prepared.args)) };
  } catch (err) {
    return threadReadFailure(err);
  }
}

/** The typed, never-throwing envelope for a thread read that couldn't run at all. */
function threadReadFailure(err) {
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

/**
 * The desktop-side prep both thread entry points share: resolve the person's contact, probe WhatsApp
 * once, and assemble the helper reader's arguments. Returns either a finished `envelope` (nothing to
 * read) or the `args` to hand the reader.
 */
function prepareThreadRead({
  personId,
  handle,
  contacts,
  contact,
  chatId,
  whatsappGroupJid,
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
    return {
      envelope: { available: true, items: [], nextCursor: null, hasMore: false, whatsappAvailable: false, focusId: null },
    };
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

  return {
    args: {
      dbPath: chatDb,
      db,
      whatsappDbPath: waAvail ? whatsappDb : undefined,
      waDb,
      whatsappAvailable: waAvail,
      contact: resolved,
      // Full contact list lets GROUP message senders resolve to a known contact name (else handle).
      contacts: Array.isArray(contacts) ? contacts : undefined,
      chatId,
      whatsappGroupJid,
      aroundMessageRowId,
      aroundMacSeconds,
      beforeMacSeconds,
      limit,
    },
  };
}

/**
 * Latest-message DIRECTION for a batch of contacts from macOS Messages AND WhatsApp, for the Today
 * unified inbox's recency ordering + "they messaged last" hint. Thin wrapper over the helper reader
 * (adds the default DB paths + a typed, never-throwing envelope). Bounded and read-only; any read
 * error degrades to `available:false` so the app keeps its existing recency anchor.
 *
 * WhatsApp is merged by the helper and is best-effort inside it: an absent or unreadable store yields
 * Messages-only results rather than failing the read, so passing its default path is always safe.
 *
 * @param {object}   [o]
 * @param {Array}    [o.contacts]    `[{ personId, name, values: string[] }]` from appdb
 * @param {string}   [o.chatDb]      chat.db path (default the live Messages DB)
 * @param {string}   [o.whatsappDb]  ChatStorage.sqlite path (default the live WhatsApp store)
 * @param {object}   [o.db]          injected chat.db read handle (tests)
 * @param {object}   [o.waDb]        injected WhatsApp read handle (tests)
 * @returns {{ available: boolean, directions: object[], unmatched: object[], driverError?: string|null, error?: string }}
 */
function recentDirections({
  contacts,
  chatDb = DEFAULT_CHAT_DB,
  whatsappDb = DEFAULT_WHATSAPP_DB,
  db,
  waDb,
  ownerName,
} = {}) {
  if (!Array.isArray(contacts) || contacts.length === 0) {
    return { available: true, directions: [], unmatched: [] };
  }
  try {
    const res = getRecentDirections({
      dbPath: chatDb,
      db,
      whatsappDbPath: whatsappDb,
      waDb,
      contacts,
      // Optional: when the caller knows the account owner's own display name, a self-introduction that
      // merely echoes it is rejected so an unknown number can't be suggested under the user's identity.
      ownerName,
    });
    return { available: true, unmatched: [], ...res };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return {
      available: false,
      directions: [],
      unmatched: [],
      driverError: isNativeModuleError(err) ? message : null,
      error: message,
    };
  }
}

module.exports = { search, getThread, getThreadAsync, recentDirections, configureAttachmentCache, DEFAULT_CHAT_DB };
