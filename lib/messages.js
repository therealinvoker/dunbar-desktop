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
const { DEFAULT_CHAT_DB } = require('dunbar-app/src/sources/imessage');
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

module.exports = { search, DEFAULT_CHAT_DB };
