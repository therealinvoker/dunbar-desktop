'use strict';

// PURE: count the inbox's UNREAD 1:1 rows the way the app's Today stream does, so the "Inbox" nav
// badge (and the Dock badge) equals the "Unread" filter the user actually sees.
//
// The store (chat.db / WhatsApp) records `is_read`, but NOT three local intents the app keeps in
// synced settings — so a raw `is_read = 0` tally drifts from the inbox, which is exactly the
// "Inbox 1 while Unread is 0" bug this fixes:
//   • reads        (today_group_reads_v1)   — a row opened in-app clears its unread dot even though
//                                             Dunbar never marks the store read.
//   • manualUnread (today_manual_unread_v1) — "Mark as unread" forces the dot back on.
//   • archived     (today_hidden_convos_v1) — an archived row leaves the inbox entirely.
//
// Each map is `conversationId → the lastMessageAt watermark it was set at`; an override only holds
// until a NEWER message than that watermark arrives. Keys mirror the app (TodayStream.tsx +
// build-stream.ts): a SAVED row is keyed by its person id, an UNSAVED handle by `unsaved:<handle>`.
// This module reads no DB and no clock (both are injected), so it unit-tests against synthetic rows.
//
// Groups are intentionally out of scope here, exactly as `refreshUnreadBadge` has always been: the
// badge mirrors the 1:1 `directions` + `unmatched` tiers only.

/** Prefix the app stamps on an unsaved handle's synthetic conversationId (build-stream.ts). */
const UNSAVED_ID_PREFIX = 'unsaved:';

/** The synthetic conversationId for an unsaved handle — must match the app's `unsavedConversationId`. */
function unsavedKeyFor(handle) {
  return `${UNSAVED_ID_PREFIX}${handle}`;
}

/** PURE: does an overlay watermark for `key` hold at/after this row's newest message? */
function overlayHolds(map, key, lastMessageAt) {
  const at = map && map[key];
  return at != null && Number(at) >= lastMessageAt;
}

/** PURE: is this row archived (dropped from the inbox) right now? */
function isRowArchived(archived, key, lastMessageAt) {
  return overlayHolds(archived, key, lastMessageAt);
}

/**
 * PURE: a row's FINAL unread state after the local overlays, mirroring TodayStream `decorated`:
 * start from the store's `is_read` (`baseUnread`), let a local read clear it, then let a manual
 * "mark unread" force it back on (manual beats read, exactly as the app orders them).
 */
function rowUnread(baseUnread, key, lastMessageAt, { reads = {}, manualUnread = {} } = {}) {
  let unread = baseUnread === true;
  if (unread && overlayHolds(reads, key, lastMessageAt)) unread = false;
  if (overlayHolds(manualUnread, key, lastMessageAt)) unread = true;
  return unread;
}

/**
 * PURE: the inbox unread COUNT — the number of 1:1 rows the app's Unread filter would show.
 *
 * Iterates ALL recent rows (not just store-unread ones) so a manual-unread row whose store copy is
 * read still counts, matching the app. A row outside `windowMs` or currently archived never counts.
 *
 * @param {{
 *   directions?: Array<{personId?:string, lastMessageAt?:number, unread?:boolean}>,
 *   unmatched?: Array<{handle?:string, lastMessageAt?:number, unread?:boolean}>,
 *   now?: number, windowMs: number,
 *   reads?: Record<string, number>, manualUnread?: Record<string, number>,
 *   archived?: Record<string, number>,
 * }} o
 * @returns {number}
 */
function countInboxUnread({
  directions = [],
  unmatched = [],
  now = Date.now(),
  windowMs,
  reads = {},
  manualUnread = {},
  archived = {},
} = {}) {
  const cutoff = now - Number(windowMs);
  const overlays = { reads, manualUnread };
  let n = 0;
  const consider = (key, lastMessageAt, baseUnread) => {
    const at = Number(lastMessageAt);
    if (!Number.isFinite(at) || at < cutoff) return;
    if (isRowArchived(archived, key, at)) return;
    if (rowUnread(baseUnread, key, at, overlays)) n += 1;
  };
  for (const d of directions) if (d && d.personId != null) consider(String(d.personId), d.lastMessageAt, d.unread);
  for (const t of unmatched) if (t && t.handle != null) consider(unsavedKeyFor(t.handle), t.lastMessageAt, t.unread);
  return n;
}

module.exports = {
  UNSAVED_ID_PREFIX,
  unsavedKeyFor,
  overlayHolds,
  isRowArchived,
  rowUnread,
  countInboxUnread,
};
