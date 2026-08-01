'use strict';

// Unit tests for the desktop self-update poll (lib/selfUpdatePoll):
//   * the incremental SQL builders (cursor filter, 1:1 scope, ordering, cap),
//   * handle→person resolution (phone last-10 / email lowercase, the app's keys),
//   * derivation into DETERMINISTIC touchpoints (skips non-friends, computes the cursor high-water),
//   * the runner: first-run SEEDS the cursor (no backfill), later passes read ONLY rows since the
//     cursor and advance it, and a no-new-rows pass is a cheap no-op.
// The runner tests inject fakes (fake appdb + immediate runExclusive + injected readers) so they run
// under plain `node --test` with no Electron / native driver. One end-to-end test builds a SYNTHETIC
// chat.db with better-sqlite3 and skips gracefully if the driver can't load under this ABI (same
// posture as whatsappCandidates.test.js).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildImessageIncrementalQuery,
  buildWhatsappIncrementalQuery,
  buildHandleIndex,
  resolvePersonId,
  handleKey,
  deriveTouchpoints,
  macSecondsToMs,
  makeReaders,
  createPollRunner,
  SOURCE_BUILDERS,
  ACTIVE_SOURCES,
} = require('../lib/selfUpdatePoll');
const { touchpointIdFor } = require('../lib/touchpointId');
const { CALLHISTORY_ID_NAMESPACE, CALLHISTORY_SOURCE } = require('../lib/callHistory');

// ── SQL builders ──────────────────────────────────────────────────────────────────────────────────

test('buildImessageIncrementalQuery: filters by ROWID cursor, 1:1 only, excludes reactions, ordered + capped', () => {
  const sql = buildImessageIncrementalQuery(42, 500);

  assert.match(sql, /m\.ROWID > 42/);
  assert.match(sql, /HAVING COUNT\(\*\) = 1/); // 1:1 chats only
  assert.match(sql, /COALESCE\(m\.associated_message_type, 0\) = 0/); // no tapbacks
  assert.match(sql, /ORDER BY m\.ROWID ASC/); // oldest-new first so the cursor advances monotonically
  assert.match(sql, /LIMIT 500/);
  assert.match(sql, /m\.guid\s+AS guid/);
});

test('buildWhatsappIncrementalQuery: filters by Z_PK cursor, 1:1 JID only, ordered + capped', () => {
  const sql = buildWhatsappIncrementalQuery(7, 250);

  assert.match(sql, /m\.Z_PK > 7/);
  assert.match(sql, /LIKE '%@s\.whatsapp\.net'/);
  assert.match(sql, /ORDER BY m\.Z_PK ASC/);
  assert.match(sql, /LIMIT 250/);
  assert.match(sql, /m\.ZSTANZAID\s+AS guid/);
});

// ── handle resolution ───────────────────────────────────────────────────────────────────────────

test('handleKey: phones collapse to a last-10-digit key, emails to a lowercased key', () => {
  assert.strictEqual(handleKey('+1 (555) 123-4567'), 'p:5551234567');
  assert.strictEqual(handleKey('5551234567'), 'p:5551234567');
  assert.strictEqual(handleKey('  Ada@Example.COM '), 'e:ada@example.com');
  assert.strictEqual(handleKey(''), '');
  assert.strictEqual(handleKey(null), '');
});

test('buildHandleIndex + resolvePersonId: match a chat handle to a friend across phone formats', () => {
  const index = buildHandleIndex([
    { personId: 'p1', values: ['+16045551234', 'ada@example.com'] },
    { personId: 'p2', values: ['+15559999999'] },
  ]);

  assert.strictEqual(resolvePersonId('(604) 555-1234', index), 'p1');
  assert.strictEqual(resolvePersonId('ADA@example.com', index), 'p1');
  assert.strictEqual(resolvePersonId('15559999999', index), 'p2');
  assert.strictEqual(resolvePersonId('+15550000000', index), null); // unknown → not a friend
});

// ── derivation ────────────────────────────────────────────────────────────────────────────────────

test('deriveTouchpoints: maps friend rows to deterministic touchpoints + reports the max ROWID', () => {
  const handleIndex = buildHandleIndex([{ personId: 'p1', values: ['+15551234567'] }]);
  const rows = [
    { rowid: 11, guid: 'g-11', handle: '+15551234567', macSeconds: 631_152_000, isFromMe: 0 },
    { rowid: 12, guid: 'g-12', handle: '+15559999999', macSeconds: 631_152_001, isFromMe: 1 }, // stranger
  ];

  const { touchpoints, maxRowId, processed } = deriveTouchpoints({ source: 'imessage', rows, handleIndex });

  assert.strictEqual(processed, 2);
  assert.strictEqual(maxRowId, 12, 'cursor high-water counts EVERY processed row, friend or not');
  assert.strictEqual(touchpoints.length, 1, 'only the known friend yields a touchpoint');
  assert.strictEqual(touchpoints[0].personId, 'p1');
  assert.strictEqual(touchpoints[0].id, touchpointIdFor('imessage', 'g-11'));
  assert.strictEqual(touchpoints[0].channel, 'imessage');
  assert.strictEqual(touchpoints[0].source, 'self-update');
});

test('deriveTouchpoints: falls back to ROWID when a row has no guid', () => {
  const handleIndex = buildHandleIndex([{ personId: 'p1', values: ['+15551234567'] }]);
  const rows = [{ rowid: 20, guid: '', handle: '+15551234567', macSeconds: 631_152_000, isFromMe: 0 }];

  const { touchpoints } = deriveTouchpoints({ source: 'whatsapp', rows, handleIndex });

  assert.strictEqual(touchpoints[0].id, touchpointIdFor('whatsapp', '20'));
});

test('callhistory is an actively-mined, rowid-cursored source that emits Called/phone touchpoints', () => {
  assert.ok(ACTIVE_SOURCES.includes('callhistory'), 'phone calls are mined incrementally like messages');
  const cfg = SOURCE_BUILDERS.callhistory;
  assert.strictEqual(cfg.kind, 'Called');
  assert.strictEqual(cfg.channel, 'phone');

  // Its incremental query cursors on Z_PK, oldest-first, and skips null addresses.
  const sql = cfg.incremental(15, 200);
  assert.match(sql, /Z_PK > 15/);
  assert.match(sql, /ORDER BY Z_PK ASC/);
  assert.match(sql, /LIMIT 200/);

  // A raw ZCALLRECORD row normalizes into the poll's uniform shape (address→handle, unique_id→guid).
  const row = cfg.normalizeRow({ rowid: 15, unique_id: 'uuid-15', address: '+15551234567', mac_seconds: 631_152_000, originated: 1 });
  assert.deepStrictEqual(row, { rowid: 15, guid: 'uuid-15', handle: '+15551234567', macSeconds: 631_152_000, isFromMe: 1 });

  // deriveTouchpoints applies the source's kind/channel/stored-source + the callhistory id namespace,
  // so a poll-mined call collapses to the SAME id as the standalone backfill import.
  const handleIndex = buildHandleIndex([{ personId: 'p1', values: ['+15551234567'] }]);
  const { touchpoints } = deriveTouchpoints({ source: 'callhistory', rows: [row], handleIndex });
  assert.strictEqual(touchpoints.length, 1);
  assert.strictEqual(touchpoints[0].kind, 'Called');
  assert.strictEqual(touchpoints[0].channel, 'phone');
  assert.strictEqual(touchpoints[0].source, CALLHISTORY_SOURCE);
  assert.strictEqual(touchpoints[0].id, touchpointIdFor(CALLHISTORY_ID_NAMESPACE, 'uuid-15'));
});

test('macSecondsToMs: converts Mac seconds-since-2001 to epoch ms; rejects junk', () => {
  assert.strictEqual(macSecondsToMs(631_152_000), Date.UTC(2021, 0, 1));
  assert.strictEqual(macSecondsToMs(0), null);
  assert.strictEqual(macSecondsToMs(null), null);
});

// ── runner ────────────────────────────────────────────────────────────────────────────────────────

/** A minimal in-memory fake of the appdb surface the runner touches. */
function makeFakeAppdb({ cursors = {}, contacts = [] } = {}) {
  const cur = new Map(Object.entries(cursors));
  const touchpoints = [];
  return {
    getSourceCursor: (s) => (cur.has(s) ? cur.get(s) : undefined),
    setSourceCursor: (s, c) => cur.set(s, String(c)),
    listContactsForSearch: () => contacts,
    recordDerivedTouchpoint: (tp) => {
      if (touchpoints.some((t) => t.id === tp.id)) return { inserted: false, anchored: false };
      touchpoints.push(tp);
      return { inserted: true, anchored: true };
    },
    _cursors: cur,
    _touchpoints: touchpoints,
  };
}

// Runs the callback immediately (a stand-in for the real writeQueue mutex) and forwards its result.
const runExclusive = (fn) => Promise.resolve().then(() => fn());

test('runner: first run SEEDS the cursor to the current high-water and derives nothing', async () => {
  const appdb = makeFakeAppdb();
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readNewRows: () => {
      throw new Error('readNewRows must not run on the seeding pass');
    },
    readMaxRowId: () => 55,
    sources: ['imessage'],
  });

  const res = await runner.runPass('imessage');

  assert.strictEqual(res.seeded, true);
  assert.strictEqual(res.cursor, 55);
  assert.strictEqual(appdb._cursors.get('imessage'), '55');
  assert.strictEqual(appdb._touchpoints.length, 0, 'no historical backfill on first run');
});

test('runner: a later pass reads ONLY rows since the cursor, applies friends, and advances the cursor', async () => {
  const appdb = makeFakeAppdb({
    cursors: { imessage: '10' },
    contacts: [{ personId: 'p1', values: ['+15551234567'] }],
  });
  let sinceSeen;
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readNewRows: (source, since) => {
      sinceSeen = since;
      return [
        { rowid: 11, guid: 'g-11', handle: '+15551234567', macSeconds: 631_152_000, isFromMe: 0 },
        { rowid: 12, guid: 'g-12', handle: '+15559999999', macSeconds: 631_152_001, isFromMe: 1 },
      ];
    },
    readMaxRowId: () => {
      throw new Error('readMaxRowId must not run once a cursor exists');
    },
    sources: ['imessage'],
  });

  const res = await runner.runPass('imessage');

  assert.strictEqual(sinceSeen, 10, 'reads strictly since the stored cursor');
  assert.strictEqual(res.newRows, 2);
  assert.strictEqual(res.applied, 1, 'only the known friend produced a touchpoint');
  assert.strictEqual(appdb._touchpoints[0].id, touchpointIdFor('imessage', 'g-11'));
  assert.strictEqual(appdb._cursors.get('imessage'), '12', 'cursor advances to the max ROWID processed');
});

test('runner: a pass with no new rows is a cheap no-op and leaves the cursor untouched', async () => {
  const appdb = makeFakeAppdb({ cursors: { imessage: '30' } });
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readNewRows: () => [],
    readMaxRowId: () => 999,
    sources: ['imessage'],
  });

  const res = await runner.runPass('imessage');

  assert.strictEqual(res.newRows, 0);
  assert.strictEqual(res.applied, 0);
  assert.strictEqual(appdb._cursors.get('imessage'), '30', 'cursor unchanged when nothing is new');
});

test('runner: runAll coalesces overlapping triggers behind a single in-flight guard', async () => {
  const appdb = makeFakeAppdb({ cursors: { imessage: '10', whatsapp: '5' } });
  const runner = createPollRunner({
    appdb,
    runExclusive,
    readNewRows: () => [],
    readMaxRowId: () => 0,
    sources: ['imessage', 'whatsapp'],
  });

  const first = runner.runAll('launch');
  // A second trigger fired before the first settles must NOT start a concurrent run — it shares the
  // one in-flight promise and is remembered as a single coalesced re-run.
  const second = runner.runAll('focus');

  assert.strictEqual(first, second, 'overlapping triggers share the one in-flight run');
  assert.strictEqual(runner.isRunning(), true);

  // Drain the in-flight run AND its one coalesced sweep (the 'focus' trigger) to quiescence.
  await first;
  while (runner.isRunning()) await new Promise((r) => setTimeout(r, 0));

  assert.strictEqual(runner.isRunning(), false);
  // Both sources were swept with no new rows, so their cursors are untouched (a clean no-op run).
  assert.strictEqual(appdb._cursors.get('imessage'), '10');
  assert.strictEqual(appdb._cursors.get('whatsapp'), '5');
});

// ── end-to-end read over a synthetic chat.db (skips if better-sqlite3 can't load under this ABI) ──

function isNativeAbiError(err) {
  const msg = err && err.message ? err.message : String(err || '');
  const code = err && err.code ? String(err.code) : '';
  return code === 'ERR_DLOPEN_FAILED' || /NODE_MODULE_VERSION/i.test(msg) || /dlopen/i.test(msg);
}

test('makeReaders.readNewRows: reads only chat.db rows with ROWID > cursor (synthetic fixture)', (t) => {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-selfupdate-')), 'chat.db');
  try {
    // eslint-disable-next-line global-require
    const Database = require('better-sqlite3');
    const db = new Database(dbPath); // native dlopen happens here, not at require()
    db.exec(`
      CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
      CREATE TABLE message (
        ROWID INTEGER PRIMARY KEY, guid TEXT, handle_id INTEGER, date INTEGER,
        is_from_me INTEGER, associated_message_type INTEGER
      );
      INSERT INTO handle (ROWID, id) VALUES (1, '+15551234567');
      INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (100, 1);
      INSERT INTO message (ROWID, guid, handle_id, date, is_from_me, associated_message_type) VALUES
        (10, 'g-10', 1, 631152000, 0, 0),
        (11, 'g-11', 1, 631152001, 1, 0),
        (12, 'g-12', 1, 631152002, 0, 0);
      INSERT INTO chat_message_join (chat_id, message_id) VALUES (100, 10), (100, 11), (100, 12);
    `);
    db.close();
  } catch (err) {
    if (isNativeAbiError(err)) {
      t.skip('better-sqlite3 not loadable under this ABI (same as the known helper.test.js failures)');
      return;
    }
    throw err;
  }

  const readers = makeReaders({ chatDbPath: dbPath, whatsappDbPath: path.join(path.dirname(dbPath), 'nope.sqlite') });

  const rows = readers.readNewRows('imessage', 10);
  const maxRowId = readers.readMaxRowId('imessage');

  assert.deepStrictEqual(rows.map((r) => r.rowid), [11, 12], 'only rows newer than the cursor are read');
  assert.deepStrictEqual(rows.map((r) => r.guid), ['g-11', 'g-12']);
  assert.strictEqual(rows[0].handle, '+15551234567');
  assert.strictEqual(maxRowId, 12);
});
