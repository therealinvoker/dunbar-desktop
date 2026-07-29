'use strict';

// Tests for the desktop message-search wrapper (lib/messages.js). Uses an injected fake DB handle so
// it exercises the reused helper reader WITHOUT the Electron-ABI better-sqlite3 binary (which won't
// load under `node --test`). Verifies the graceful result envelope and driver-error surfacing.

const test = require('node:test');
const assert = require('node:assert/strict');

const messages = require('../lib/messages');

function classNameBytes(name) {
  const b = Buffer.from(name, 'latin1');
  return Buffer.concat([Buffer.from([b.length]), b]);
}
function buildBlob(text) {
  const body = Buffer.from(text, 'utf8');
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from('streamtyped', 'latin1'),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84]),
    classNameBytes('NSAttributedString'),
    Buffer.from([0x00, 0x84, 0x84]),
    classNameBytes('NSObject'),
    Buffer.from([0x00, 0x85, 0x84, 0x01, 0x2b, body.length]),
    body,
    Buffer.from([0x86]),
  ]);
}

const CONTACTS = [{ personId: 'p1', name: 'Alice', values: ['+16045551234'] }];

const MESSAGE_ROWS = [
  { chat_id: 100, rowid: 1, text: 'lunch tomorrow?', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 500 },
  { chat_id: 100, rowid: 2, text: null, attributed_body: buildBlob('lunch sounds good'), handle_id: 0, is_from_me: 1, mac_seconds: 600 },
];

function makeFakeDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            // Honor the reader's exclusive recency cursor (`... < N`), newest-first order, and per-page
            // LIMIT so the desktop wrapper's cursor threading is exercised, not bypassed.
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = MESSAGE_ROWS.slice();
            if (before) rows = rows.filter((row) => row.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return [{ chat_id: 100, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          if (sql.includes('FROM chat')) return [{ rowid: 100, display_name: null }];
          return [];
        },
      };
    },
  };
}

test('search returns an available envelope with ranked hits + pagination fields from the injected DB', () => {
  const result = messages.search({ query: 'lunch', contacts: CONTACTS, db: makeFakeDb() });

  assert.equal(result.available, true);
  assert.equal(result.hits.length, 2);
  assert.deepEqual(result.hits.map((h) => h.messageRowId), [2, 1]); // recency-ranked
  assert.equal(result.hits[0].personId, 'p1');
  // The full window is scanned and both hits fit → the page is exhausted.
  assert.equal(result.hasMore, false);
  assert.equal(result.nextCursor, null);
});

test('search threads the beforeMacSeconds cursor + returns nextCursor/hasMore for paging', () => {
  // limit:1 → first page is the newest hit (msg2@600), with a second hit older → hasMore, cursor@600.
  const page1 = messages.search({ query: 'lunch', contacts: CONTACTS, db: makeFakeDb(), limit: 1 });

  assert.deepEqual(page1.hits.map((h) => h.messageRowId), [2]);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextCursor, 600);

  // Feeding the cursor back returns only the strictly-older hit (msg1@500) and exhausts the results.
  const page2 = messages.search({
    query: 'lunch',
    contacts: CONTACTS,
    db: makeFakeDb(),
    limit: 1,
    beforeMacSeconds: page1.nextCursor,
  });

  assert.deepEqual(page2.hits.map((h) => h.messageRowId), [1]);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);
});

test('search short-circuits (available, no DB touch) for empty query or no contacts', () => {
  const neverCalled = {
    prepare() {
      throw new Error('DB should not be queried');
    },
  };

  assert.deepEqual(messages.search({ query: '  ', contacts: CONTACTS, db: neverCalled }), {
    available: true,
    hits: [],
    nextCursor: null,
    hasMore: false,
  });
  assert.deepEqual(messages.search({ query: 'lunch', contacts: [], db: neverCalled }), {
    available: true,
    hits: [],
    nextCursor: null,
    hasMore: false,
  });
});

test('search surfaces a driver (wrong-ABI) error as available:false with driverError', () => {
  const abiError = {
    prepare() {
      const err = new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 148');
      err.code = 'ERR_DLOPEN_FAILED';
      throw err;
    },
  };

  const result = messages.search({ query: 'lunch', contacts: CONTACTS, db: abiError });

  assert.equal(result.available, false);
  assert.equal(result.hits.length, 0);
  assert.ok(result.driverError && result.driverError.includes('NODE_MODULE_VERSION'));
});
