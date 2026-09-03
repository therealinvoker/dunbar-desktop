'use strict';

// Unit tests for lib/inboxUnread.js — the badge must count the SAME unread set the app's "Unread"
// filter shows. The bug these guard against is "Inbox 1 while Unread is 0": the store still has
// is_read = 0 for a thread the user already opened in-app, so without the local overlays the badge
// over-counts. Each overlay (read / manual-unread / archive) is asserted on its own.

const test = require('node:test');
const assert = require('node:assert/strict');

const { countInboxUnread, rowUnread, isRowArchived, unsavedKeyFor } = require('../lib/inboxUnread');

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const WINDOW = 180 * DAY;
const base = { now: NOW, windowMs: WINDOW };

test('a plain unread inbound 1:1 counts (saved + unsaved)', () => {
  const n = countInboxUnread({
    ...base,
    directions: [{ personId: 'p1', lastMessageAt: NOW - DAY, unread: true }],
    unmatched: [{ handle: '+15551234567', lastMessageAt: NOW - DAY, unread: true }],
  });
  assert.strictEqual(n, 2);
});

test('a local READ (today_group_reads_v1) clears an unread row — the "Inbox 1 / Unread 0" case', () => {
  const at = NOW - DAY;
  const n = countInboxUnread({
    ...base,
    directions: [{ personId: 'p1', lastMessageAt: at, unread: true }],
    reads: { p1: at }, // opened in-app at/after the newest message
  });
  assert.strictEqual(n, 0);
});

test('a read override is defeated by a NEWER message (row is unread again)', () => {
  const n = countInboxUnread({
    ...base,
    directions: [{ personId: 'p1', lastMessageAt: NOW - DAY, unread: true }],
    reads: { p1: NOW - 2 * DAY }, // read watermark is older than the latest message
  });
  assert.strictEqual(n, 1);
});

test('MANUAL unread forces a store-read row on, and beats a stale read override', () => {
  const at = NOW - DAY;
  assert.strictEqual(
    countInboxUnread({ ...base, directions: [{ personId: 'p1', lastMessageAt: at, unread: false }], manualUnread: { p1: at } }),
    1,
  );
  assert.strictEqual(
    countInboxUnread({
      ...base,
      directions: [{ personId: 'p1', lastMessageAt: at, unread: true }],
      reads: { p1: at },
      manualUnread: { p1: at },
    }),
    1,
  );
});

test('an ARCHIVED row never counts, even when unread', () => {
  const at = NOW - DAY;
  const n = countInboxUnread({
    ...base,
    directions: [{ personId: 'p1', lastMessageAt: at, unread: true }],
    archived: { p1: at },
  });
  assert.strictEqual(n, 0);
});

test('unsaved overlays are keyed by the app\'s `unsaved:<handle>` id, not the raw handle', () => {
  const at = NOW - DAY;
  const handle = '+15551234567';
  // A read keyed by the raw handle must NOT clear it (wrong key); the namespaced key must.
  assert.strictEqual(
    countInboxUnread({ ...base, unmatched: [{ handle, lastMessageAt: at, unread: true }], reads: { [handle]: at } }),
    1,
  );
  assert.strictEqual(
    countInboxUnread({ ...base, unmatched: [{ handle, lastMessageAt: at, unread: true }], reads: { [unsavedKeyFor(handle)]: at } }),
    0,
  );
});

test('rows outside the recency window are ignored', () => {
  const n = countInboxUnread({
    ...base,
    directions: [{ personId: 'old', lastMessageAt: NOW - WINDOW - DAY, unread: true }],
  });
  assert.strictEqual(n, 0);
});

test('malformed rows can never count', () => {
  assert.strictEqual(countInboxUnread({ ...base, directions: [null, {}, { personId: 'p', lastMessageAt: NaN, unread: true }] }), 0);
  assert.strictEqual(countInboxUnread({ ...base, unmatched: [null, {}, { lastMessageAt: NOW, unread: true }] }), 0);
});

test('rowUnread / isRowArchived building blocks behave', () => {
  assert.strictEqual(rowUnread(true, 'k', 100, { reads: { k: 100 } }), false);
  assert.strictEqual(rowUnread(false, 'k', 100, { manualUnread: { k: 100 } }), true);
  assert.strictEqual(rowUnread(true, 'k', 100, { reads: { k: 99 } }), true);
  assert.strictEqual(isRowArchived({ k: 100 }, 'k', 100), true);
  assert.strictEqual(isRowArchived({ k: 99 }, 'k', 100), false);
});
