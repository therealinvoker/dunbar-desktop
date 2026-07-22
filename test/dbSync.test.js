'use strict';

// Phase 2 — full-DB sync (phone → desktop). Covers the desktop CLIENT side end to end:
//   - parseHandoffLink: pull host/port/token/mode out of the QR deep link.
//   - fetchFullDb: pull the DB bytes off a (simulated) phone LAN server, with auth + validation.
//   - appdb.hydrateFromBytes: adopt synced bytes, run migrations idempotently (upgrade an OLDER phone
//     schema), persist to disk, and report counts — and confirm it survives a reopen ("restart").

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const initSqlJs = require('sql.js');

const dbSync = require('../lib/dbSync');
const appdb = require('../lib/appdb');

/** Build a sample "phone" dunbar.db with an OLDER schema: `people` is missing `mailing_address`
 *  (the one migration-only column), so hydrate must add it. Returns the exported bytes. */
async function makeSamplePhoneDb() {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(`
    CREATE TABLE people (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, initials TEXT NOT NULL, circle TEXT NOT NULL,
      cadence TEXT NOT NULL, last_contact_at INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE circles (
      key TEXT PRIMARY KEY NOT NULL, label TEXT NOT NULL, short_label TEXT NOT NULL,
      position INTEGER NOT NULL, cadence_days INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE touchpoints (
      id TEXT PRIMARY KEY NOT NULL, person_id TEXT NOT NULL, kind TEXT NOT NULL, occurred_at INTEGER NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    INSERT INTO people VALUES ('p1','Ada Lovelace','AL','inner','weekly',0,0),
                              ('p2','Alan Turing','AT','close','monthly',0,0),
                              ('p3','Grace Hopper','GH','inner','weekly',0,0);
    INSERT INTO circles VALUES ('inner','Inner','In',0,7,0), ('close','Close','Cl',1,30,0);
    INSERT INTO touchpoints VALUES ('t1','p1','call',0), ('t2','p1','text',0),
                                   ('t3','p2','call',0), ('t4','p3','text',0);
    INSERT INTO settings VALUES ('onboarding_complete','1');
  `);
  const bytes = Buffer.from(db.export());
  db.close();
  return bytes;
}

/** Start a throwaway LAN server that serves `bytes` at /db.sqlite when the token matches. */
function startPhoneServer(bytes, token) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/db.sqlite') {
      res.writeHead(404).end('nope');
      return;
    }
    if (url.searchParams.get('token') !== token) {
      res.writeHead(403).end('forbidden');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(bytes);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('parseHandoffLink extracts host/port/token/mode from the QR deep link', () => {
  const parsed = dbSync.parseHandoffLink('dunbar://import?host=192.168.1.9&port=5555&token=abc123&mode=fulldb');

  assert.strictEqual(parsed.host, '192.168.1.9');
  assert.strictEqual(parsed.port, '5555');
  assert.strictEqual(parsed.token, 'abc123');
  assert.strictEqual(parsed.mode, 'fulldb');
});

test('parseHandoffLink rejects a link missing the token', () => {
  assert.throws(() => dbSync.parseHandoffLink('dunbar://import?host=10.0.0.2&port=9'), /token/i);
});

test('fetchFullDb pulls the DB bytes off the phone LAN server with a valid token', async () => {
  const bytes = await makeSamplePhoneDb();
  const { server, port } = await startPhoneServer(bytes, 'secret');
  try {
    const fetched = await dbSync.fetchFullDb({ host: '127.0.0.1', port, token: 'secret' });

    assert.ok(fetched.subarray(0, 16).equals(Buffer.from('SQLite format 3\u0000', 'latin1')));
    assert.strictEqual(fetched.length, bytes.length);
  } finally {
    server.close();
  }
});

test('fetchFullDb rejects a wrong/expired token (403)', async () => {
  const bytes = await makeSamplePhoneDb();
  const { server, port } = await startPhoneServer(bytes, 'secret');
  try {
    await assert.rejects(
      dbSync.fetchFullDb({ host: '127.0.0.1', port, token: 'WRONG' }),
      /expired|already used/i,
    );
  } finally {
    server.close();
  }
});

test('hydrateFromBytes adopts synced bytes, migrates an older schema, persists, and reports counts', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-sync-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const bytes = await makeSamplePhoneDb();
  const counts = appdb.hydrateFromBytes(bytes);

  // Counts mirror the phone's data.
  assert.deepStrictEqual(counts, { people: 3, circles: 2, touchpoints: 4, settings: 1 });

  // Migration ran: the older phone `people` table (no mailing_address) was upgraded in place.
  const cols = appdb.handle({ op: 'all', sql: 'PRAGMA table_info(people)' }).rows.map((r) => r.name);
  assert.ok(cols.includes('mailing_address'), 'mailing_address column added by hydrate migration');

  // The synced+migrated DB was flushed to disk and survives a reopen (== restart).
  const SQL = await initSqlJs();
  const reopened = new SQL.Database(fs.readFileSync(file));
  const n = reopened.exec('SELECT COUNT(*) FROM people')[0].values[0][0];
  reopened.close();
  assert.strictEqual(Number(n), 3);
});

test('hydrateFromBytes refuses non-SQLite bytes (never clobbers the canonical DB)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-sync-')), 'dunbar.db');
  await appdb.initAppDb(file);

  assert.throws(() => appdb.hydrateFromBytes(Buffer.from('<html>error</html>')), /not a valid SQLite/i);
});
