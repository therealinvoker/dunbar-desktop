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

// --- getThread (combined Messages + WhatsApp conversation) ---

// A fake chat.db honoring the thread reader's bounded scan (chat IN(...), `< cursor`, newest-first,
// LIMIT) plus the handle / membership lookups used to resolve the person's 1:1 chat.
const THREAD_MESSAGE_ROWS = [
  { chat_id: 100, rowid: 10, text: 'coffee?', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1050 },
  { chat_id: 100, rowid: 11, text: null, attributed_body: buildBlob('sure!'), handle_id: 0, is_from_me: 1, mac_seconds: 1250 },
];

function makeThreadChatDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const inList = sql.match(/chat_id IN \(([^)]*)\)/);
            const ids = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = THREAD_MESSAGE_ROWS.filter((r) => ids.includes(r.chat_id)).map((r) => ({ ...r }));
            if (before) rows = rows.filter((r) => r.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return [{ chat_id: 100, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          return [];
        },
      };
    },
  };
}

function makeThreadWaDb() {
  const SESSIONS = [{ pk: 1, jid: '16045551234@s.whatsapp.net' }];
  const MSGS = [{ rowid: 20, session: 1, text: 'wa: running late', message_type: 0, is_from_me: 0, mac_seconds: 1150 }];
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('FROM ZWACHATSESSION')) return SESSIONS.map((r) => ({ ...r }));
          if (sql.includes('FROM ZWAMESSAGE')) {
            const inList = sql.match(/ZCHATSESSION IN \(([^)]*)\)/);
            const pks = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            let rows = MSGS.filter((r) => pks.includes(r.session)).map((r) => ({
              rowid: r.rowid, text: r.text, message_type: r.message_type, is_from_me: r.is_from_me, mac_seconds: r.mac_seconds,
            }));
            if (before) rows = rows.filter((r) => r.mac_seconds < Number(before[1]));
            return rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
          }
          return [];
        },
      };
    },
  };
}

test('getThread merges Messages + WhatsApp into one ascending timeline from injected DBs', () => {
  const result = messages.getThread({
    contacts: CONTACTS,
    personId: 'p1',
    db: makeThreadChatDb(),
    waDb: makeThreadWaDb(),
    whatsappAvailable: true,
  });

  assert.equal(result.available, true);
  assert.equal(result.whatsappAvailable, true);
  // msg@1050, wa@1150, msg@1250 → interleaved by time, newest last.
  assert.deepEqual(result.items.map((i) => i.id), ['messages:10', 'whatsapp:20', 'messages:11']);
  assert.equal(result.items[0].text, 'coffee?');
});

test('getThread shows Messages only (available, whatsappAvailable:false) when WhatsApp is unavailable', () => {
  const result = messages.getThread({
    contacts: CONTACTS,
    personId: 'p1',
    db: makeThreadChatDb(),
    whatsappAvailable: false, // no WhatsApp store / handle
  });

  assert.equal(result.available, true);
  assert.equal(result.whatsappAvailable, false);
  assert.deepEqual(result.items.map((i) => i.source), ['messages', 'messages']);
});

test('getThread zeroes in on a deep-linked message and returns its focusId', () => {
  const result = messages.getThread({
    contacts: CONTACTS,
    personId: 'p1',
    db: makeThreadChatDb(),
    waDb: makeThreadWaDb(),
    whatsappAvailable: true,
    chatId: 100,
    aroundMessageRowId: 11,
    aroundMacSeconds: 1250,
  });

  assert.equal(result.focusId, 'messages:11');
  assert.ok(result.items.some((i) => i.id === 'messages:11'));
});

// --- group threads ---

// A chat.db with Alice's 1:1 chat (100) AND a group chat (200, "Weekend Trip") she shares with Bob
// (a contact) and a non-contact. Bodies come straight from `text` (attributed_body null).
const GROUP_CONTACTS = [
  { personId: 'p1', name: 'Alice', values: ['+16045551234'] },
  { personId: 'p-bob', name: 'Bob', values: ['+16045559999'] },
];
const GROUP_HANDLE_ROWS = [
  { rowid: 1, handle: '+16045551234' }, // Alice
  { rowid: 2, handle: '+16045559999' }, // Bob
  { rowid: 3, handle: '+15558887777' }, // non-contact
];
const GROUP_MEMBERSHIP_ROWS = [
  { chat_id: 100, handle_id: 1 },
  { chat_id: 200, handle_id: 1 },
  { chat_id: 200, handle_id: 2 },
  { chat_id: 200, handle_id: 3 },
];
const GROUP_CHAT_ROWS = [
  { rowid: 100, display_name: null },
  { rowid: 200, display_name: 'Weekend Trip' },
];
const GROUP_MESSAGE_ROWS = [
  { chat_id: 100, rowid: 10, text: 'coffee?', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 1050 },
  { chat_id: 200, rowid: 12, text: 'who is driving?', attributed_body: null, handle_id: 2, is_from_me: 0, mac_seconds: 1350 }, // Bob
  { chat_id: 200, rowid: 13, text: 'I can drive', attributed_body: null, handle_id: 3, is_from_me: 0, mac_seconds: 1450 }, // non-contact
];

function makeGroupChatDb() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const inList = sql.match(/chat_id IN \(([^)]*)\)/);
            const ids = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            const before = sql.match(/<\s*(\d+)/);
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = GROUP_MESSAGE_ROWS.filter((r) => ids.includes(r.chat_id)).map((r) => ({ ...r }));
            if (before) rows = rows.filter((r) => r.mac_seconds < Number(before[1]));
            rows = rows.sort((a, b) => b.mac_seconds - a.mac_seconds);
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return GROUP_MEMBERSHIP_ROWS.map((r) => ({ ...r }));
          if (sql.includes('FROM handle')) return GROUP_HANDLE_ROWS.map((r) => ({ ...r }));
          if (sql.includes('FROM chat')) return GROUP_CHAT_ROWS.map((r) => ({ ...r }));
          return [];
        },
      };
    },
  };
}

test('getThread includes Messages group chats, labeling each row with its group name + sender', () => {
  const result = messages.getThread({
    contacts: GROUP_CONTACTS,
    personId: 'p1',
    db: makeGroupChatDb(),
    whatsappAvailable: false,
  });

  assert.equal(result.available, true);
  // 1:1 (100) + the group (200), merged ascending by time.
  assert.deepEqual(result.items.map((i) => i.id), ['messages:10', 'messages:12', 'messages:13']);

  const byId = new Map(result.items.map((i) => [i.id, i]));
  assert.equal(byId.get('messages:10').isGroup, false);
  assert.equal(byId.get('messages:12').isGroup, true);
  assert.equal(byId.get('messages:12').chatName, 'Weekend Trip');
  assert.equal(byId.get('messages:12').senderName, 'Bob'); // known contact
  assert.equal(byId.get('messages:13').senderName, '+15558887777'); // non-contact → raw handle
});

test('getThread keeps WhatsApp 1:1 (whatsappGroupsAvailable:false) when the WA group scan is unreadable', () => {
  // A WhatsApp store whose group-member table is missing, but 1:1 sessions + messages read fine.
  const waNoGroups = {
    prepare(sql) {
      const SESSIONS = [{ pk: 1, jid: '16045551234@s.whatsapp.net', name: 'Alice' }];
      const MSGS = [{ rowid: 20, session: 1, text: 'wa hi', message_type: 0, is_from_me: 0, group_member: null, from_jid: null, mac_seconds: 1150 }];
      return {
        all() {
          if (sql.includes('FROM ZWAGROUPMEMBER')) throw new Error('no such table: ZWAGROUPMEMBER');
          if (sql.includes('FROM ZWACHATSESSION')) {
            if (sql.includes('ZPARTNERNAME')) return SESSIONS.map((r) => ({ ...r }));
            return SESSIONS.map((r) => ({ pk: r.pk, jid: r.jid }));
          }
          if (sql.includes('FROM ZWAMESSAGE')) {
            const inList = sql.match(/ZCHATSESSION IN \(([^)]*)\)/);
            const pks = inList ? inList[1].split(',').map((s) => Number(s.trim())) : [];
            return MSGS.filter((r) => pks.includes(r.session)).map((r) => ({ ...r }));
          }
          return [];
        },
      };
    },
  };

  const result = messages.getThread({
    contacts: GROUP_CONTACTS,
    personId: 'p1',
    db: makeGroupChatDb(),
    waDb: waNoGroups,
    whatsappAvailable: true,
  });

  assert.equal(result.available, true);
  assert.equal(result.whatsappAvailable, true); // 1:1 WhatsApp still read
  assert.equal(result.whatsappGroupsAvailable, false); // but the group scan was unavailable
  assert.ok(result.items.some((i) => i.id === 'whatsapp:20'), 'WhatsApp 1:1 message present');
});

test('getThread surfaces a driver (wrong-ABI) error as available:false with driverError', () => {
  const abiError = {
    prepare() {
      const err = new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 148');
      err.code = 'ERR_DLOPEN_FAILED';
      throw err;
    },
  };

  const result = messages.getThread({ contacts: CONTACTS, personId: 'p1', db: abiError, whatsappAvailable: false });

  assert.equal(result.available, false);
  assert.ok(result.driverError && result.driverError.includes('NODE_MODULE_VERSION'));
});

// --- getRecentDirections (bounded latest-message direction for the Today unified inbox) ---

test('getRecentDirections returns each person latest-message direction from injected DBs', () => {
  const result = messages.getRecentDirections({
    personIds: ['p1'],
    contacts: CONTACTS,
    db: makeThreadChatDb(),
    waDb: makeThreadWaDb(),
    whatsappAvailable: true,
  });

  assert.equal(result.available, true);
  assert.equal(result.directions.length, 1);
  const [dir] = result.directions;
  assert.equal(dir.personId, 'p1');
  // Newest across the merged timeline is the user's own "sure!" (messages@1250) → isFromMe true.
  assert.equal(dir.isFromMe, true);
  assert.ok(Number.isFinite(dir.lastMessageAt) && dir.lastMessageAt > 0);
});

test('getRecentDirections marks a person unread when their newest message is inbound', () => {
  // A chat.db whose only message for the person is inbound (is_from_me 0).
  const inboundDb = {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('chat_message_join')) {
            const limit = sql.match(/LIMIT\s+(\d+)/);
            let rows = [
              { chat_id: 100, rowid: 30, text: 'you around?', attributed_body: null, handle_id: 1, is_from_me: 0, mac_seconds: 2000 },
            ];
            if (limit) rows = rows.slice(0, Number(limit[1]));
            return rows;
          }
          if (sql.includes('chat_handle_join')) return [{ chat_id: 100, handle_id: 1 }];
          if (sql.includes('FROM handle')) return [{ rowid: 1, handle: '+16045551234' }];
          return [];
        },
      };
    },
  };

  const result = messages.getRecentDirections({
    personIds: ['p1'],
    contacts: CONTACTS,
    db: inboundDb,
    whatsappAvailable: false,
  });

  assert.equal(result.available, true);
  assert.deepEqual(
    result.directions.map((d) => [d.personId, d.isFromMe]),
    [['p1', false]],
  );
});

test('getRecentDirections omits people with no readable thread', () => {
  const result = messages.getRecentDirections({
    personIds: ['p1', 'ghost'],
    contacts: CONTACTS, // 'ghost' isn't a contact → no handles → no thread → omitted
    db: makeThreadChatDb(),
    whatsappAvailable: false,
  });

  assert.deepEqual(result.directions.map((d) => d.personId), ['p1']);
});

test('getRecentDirections short-circuits (available, no DB touch) for empty personIds', () => {
  const neverCalled = {
    prepare() {
      throw new Error('DB should not be queried');
    },
  };

  assert.deepEqual(messages.getRecentDirections({ personIds: [], contacts: CONTACTS, db: neverCalled }), {
    available: true,
    directions: [],
  });
});

test('getRecentDirections surfaces a driver (wrong-ABI) error as available:false with driverError', () => {
  const abiError = {
    prepare() {
      const err = new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 148');
      err.code = 'ERR_DLOPEN_FAILED';
      throw err;
    },
  };

  const result = messages.getRecentDirections({
    personIds: ['p1'],
    contacts: CONTACTS,
    db: abiError,
    whatsappAvailable: false,
  });

  assert.equal(result.available, false);
  assert.ok(result.driverError && result.driverError.includes('NODE_MODULE_VERSION'));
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
