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
const dbServe = require('../lib/dbServe');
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

/**
 * Start a server that advertises a large Content-Length, sends only a little, then abruptly destroys the
 * socket — mimicking the phone's ~128KB send-buffer truncation. The desktop must REJECT (not hang).
 */
function startTruncatingServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/db.sqlite') {
      res.writeHead(404).end('nope');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(4 * 1024 * 1024), // promise 4MB…
    });
    res.write(Buffer.concat([Buffer.from('SQLite format 3\u0000', 'latin1'), Buffer.alloc(2048)])); // …deliver a sliver
    setImmediate(() => {
      try {
        res.socket.destroy(); // premature close, exactly like the truncating phone socket
      } catch {
        /* already gone */
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('fetchFullDb REJECTS (never hangs) when the phone truncates the body / closes early', async () => {
  const { server, port } = await startTruncatingServer();
  try {
    // If the fix regressed, this promise would never settle and the test would hit node:test's timeout.
    // With the fix, a premature close (aborted/close before end, or received < Content-Length) rejects
    // with a clear message; the 2s inactivity timeout is a further backstop.
    await assert.rejects(
      dbSync.fetchFullDb({ host: '127.0.0.1', port, token: 'secret', timeoutMs: 2000 }),
      /aborted|closed|truncated|timed out|finished|reach your phone/i,
    );
  } finally {
    server.close();
  }
});

/**
 * A phone LAN server that STALLS (sends a sliver, then destroys the socket) for its first
 * `failFirst` requests, then serves the whole `bytes` cleanly — mimicking iOS suspending the phone's
 * server mid-transfer and recovering on a re-pull. Tracks how many times /db.sqlite was hit.
 */
function startFlakyPhoneServer(bytes, token, failFirst) {
  const state = { hits: 0 };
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
    state.hits += 1;
    if (state.hits <= failFirst) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) });
      res.write(bytes.subarray(0, 2048)); // a sliver…
      setImmediate(() => {
        try {
          res.socket.destroy(); // …then a premature close, exactly like the stalled phone socket
        } catch {
          /* already gone */
        }
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) });
    res.end(bytes);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state }));
  });
}

test('fetchFullDb RE-PULLS a stalled transfer and succeeds (converge stall is non-fatal, retryable)', async () => {
  const bytes = await makeSamplePhoneDb();
  // Stall the first two attempts, then serve cleanly on the third.
  const { server, port, state } = await startFlakyPhoneServer(bytes, 'secret', 2);
  try {
    const fetched = await dbSync.fetchFullDb({
      host: '127.0.0.1',
      port,
      token: 'secret',
      attempts: 3,
      retryDelayMs: 10, // keep the test fast
      timeoutMs: 2000,
    });

    assert.strictEqual(fetched.length, bytes.length);
    assert.ok(fetched.subarray(0, 16).equals(Buffer.from('SQLite format 3\u0000', 'latin1')));
    assert.strictEqual(state.hits, 3, 'pulled three times: two stalls then a clean re-pull');
  } finally {
    server.close();
  }
});

test('fetchFullDb gives up after exhausting attempts on a persistent stall (still rejects, never hangs)', async () => {
  const bytes = await makeSamplePhoneDb();
  const { server, port, state } = await startFlakyPhoneServer(bytes, 'secret', 99); // always stalls
  try {
    await assert.rejects(
      dbSync.fetchFullDb({ host: '127.0.0.1', port, token: 'secret', attempts: 2, retryDelayMs: 10, timeoutMs: 2000 }),
      /aborted|closed|truncated|timed out|finished|reach your phone/i,
    );
    assert.strictEqual(state.hits, 2, 'tried exactly `attempts` times');
  } finally {
    server.close();
  }
});

test('fetchFullDb does NOT retry a definitive 403 (a bad token is not a transient stall)', async () => {
  const bytes = await makeSamplePhoneDb();
  const { server, port, state } = await startFlakyPhoneServer(bytes, 'secret', 0);
  try {
    await assert.rejects(
      dbSync.fetchFullDb({ host: '127.0.0.1', port, token: 'WRONG', attempts: 3, retryDelayMs: 10 }),
      /expired|already used/i,
    );
    // A 403 never even reaches the /db.sqlite happy path counter, and must not be re-attempted.
    assert.strictEqual(state.hits, 0, 'a definitive 403 is not retried');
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

// ── B1: suppression-list sync (phone → desktop), the SMALL deleted-identity list ─────────────────

/** Start a throwaway LAN server that serves the suppressed-identity JSON at /suppressed.json. */
function startSuppressedServer(payload, token) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/suppressed.json') {
      res.writeHead(404).end('nope');
      return;
    }
    if (url.searchParams.get('token') !== token) {
      res.writeHead(403).end('forbidden');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('buildSuppressedUrl targets the /suppressed.json endpoint with the token', () => {
  const url = dbSync.buildSuppressedUrl({ host: '10.0.0.4', port: '8080', token: 't ok' });

  assert.strictEqual(url, 'http://10.0.0.4:8080/suppressed.json?token=t%20ok');
});

test('parseSuppressedPayload accepts the {v,suppressed} envelope and skips malformed rows', () => {
  const rows = dbSync.parseSuppressedPayload(
    JSON.stringify({
      v: 1,
      suppressed: [
        { key: 'phone:5551234567', kind: 'phone', createdAt: 10 },
        { key: 'namesrc:jane doe@instagram', kind: 'namesrc' },
        { key: '', kind: 'phone' },
        { kind: 'email' },
        'garbage',
      ],
    }),
  );

  assert.deepStrictEqual(rows, [
    { key: 'phone:5551234567', kind: 'phone', createdAt: 10 },
    { key: 'namesrc:jane doe@instagram', kind: 'namesrc', createdAt: 0 },
  ]);
});

test('parseSuppressedPayload tolerates a bare array root and bad JSON', () => {
  const fromArray = dbSync.parseSuppressedPayload('[{"key":"email:a@b.com","kind":"email"}]');
  const fromGarbage = dbSync.parseSuppressedPayload('not json at all');

  assert.deepStrictEqual(fromArray, [{ key: 'email:a@b.com', kind: 'email', createdAt: 0 }]);
  assert.deepStrictEqual(fromGarbage, []);
});

test('fetchSuppressedIdentities pulls + parses the phone list with a valid token', async () => {
  const payload = { v: 1, suppressed: [{ key: 'namesrc:jane doe@instagram', kind: 'namesrc', createdAt: 5 }] };
  const { server, port } = await startSuppressedServer(payload, 'secret');
  try {
    const rows = await dbSync.fetchSuppressedIdentities({ host: '127.0.0.1', port, token: 'secret' });

    assert.deepStrictEqual(rows, [{ key: 'namesrc:jane doe@instagram', kind: 'namesrc', createdAt: 5 }]);
  } finally {
    server.close();
  }
});

test('fetchSuppressedIdentities rejects a wrong/expired token (403)', async () => {
  const { server, port } = await startSuppressedServer({ v: 1, suppressed: [] }, 'secret');
  try {
    await assert.rejects(
      dbSync.fetchSuppressedIdentities({ host: '127.0.0.1', port, token: 'WRONG' }),
      /expired|already used/i,
    );
  } finally {
    server.close();
  }
});

// ── Sync devices: JSON snapshot pull (transport only — the union runs in the app-view) ───────────

/** Start a throwaway LAN server that serves `body` at /sync-snapshot.json when the token matches. */
function startSnapshotServer(body, token) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/sync-snapshot.json') {
      res.writeHead(404).end('nope');
      return;
    }
    if (url.searchParams.get('token') !== token) {
      res.writeHead(403).end('forbidden');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('buildSyncSnapshotUrl targets the /sync-snapshot.json endpoint with the token', () => {
  const url = dbSync.buildSyncSnapshotUrl({ host: '10.0.0.4', port: '8080', token: 't ok' });

  assert.strictEqual(url, 'http://10.0.0.4:8080/sync-snapshot.json?token=t%20ok');
});

test('fetchSyncSnapshot returns the raw JSON text for a valid token', async () => {
  const body = JSON.stringify({ v: 1, people: [{ id: 'p1', name: 'Ada' }] });
  const { server, port } = await startSnapshotServer(body, 'secret');
  try {
    const text = await dbSync.fetchSyncSnapshot({ host: '127.0.0.1', port, token: 'secret' });

    assert.strictEqual(text, body);
    assert.deepStrictEqual(JSON.parse(text).people[0].id, 'p1');
  } finally {
    server.close();
  }
});

test('fetchSyncSnapshot rejects a wrong/expired token (403)', async () => {
  const { server, port } = await startSnapshotServer({ v: 1, people: [] }, 'secret');
  try {
    await assert.rejects(
      dbSync.fetchSyncSnapshot({ host: '127.0.0.1', port, token: 'WRONG' }),
      /expired|already used/i,
    );
  } finally {
    server.close();
  }
});

test('fetchSyncSnapshot rejects a non-JSON body (not a Dunbar snapshot)', async () => {
  const { server, port } = await startSnapshotServer('<html>error</html>', 'secret');
  try {
    await assert.rejects(
      dbSync.fetchSyncSnapshot({ host: '127.0.0.1', port, token: 'secret' }),
      /wasn't a Dunbar sync snapshot/i,
    );
  } finally {
    server.close();
  }
});

test('buildConvergeUrl is authed by the peer token and carries the merger coords', () => {
  const url = dbSync.buildConvergeUrl(
    { host: '10.0.0.9', port: 7000, token: 'peerTok' },
    { host: '10.0.0.2', port: 5051, token: 'mergerTok' },
  );
  const q = new URLSearchParams(url.split('?')[1]);

  assert.ok(url.startsWith('http://10.0.0.9:7000/sync-converge?'));
  assert.equal(q.get('token'), 'peerTok');
  assert.equal(q.get('host'), '10.0.0.2');
  assert.equal(q.get('port'), '5051');
  assert.equal(q.get('ctoken'), 'mergerTok');
});

test('requestPeerConverge resolves false (never throws) when the peer is unreachable', async () => {
  // Nothing listening on this port → connection refused → false.
  const ok = await dbSync.requestPeerConverge(
    { host: '127.0.0.1', port: 1, token: 'p' },
    { host: '127.0.0.1', port: 2, token: 'm' },
    500,
  );

  assert.equal(ok, false);
});

test('bidirectional convergence round-trip: merger asks peer to converge; peer receives its coords', async (t) => {
  // The PEER (e.g. the phone / the QR-shower) runs a sync-devices server with the closed-loop callback.
  let received = null;
  const peer = await dbServe.startFullDbServer({
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    onConverge: (m) => {
      received = m;
    },
    token: 'peerTok',
    host: '127.0.0.1',
  });
  // This server tears ITSELF down on converge, but only if the converge actually happens — which is the
  // very thing under test. Registered here so the failure path closes it too, rather than hanging.
  t.after(() => peer.stop());

  // The MERGER (having applied the union) asks the peer to converge, handing back its own coords.
  const ok = await dbSync.requestPeerConverge(
    { host: '127.0.0.1', port: peer.port, token: 'peerTok' },
    { host: '10.0.0.2', port: 5051, token: 'mergerTok' },
  );

  assert.equal(ok, true);
  assert.deepEqual(received, { host: '10.0.0.2', port: '5051', token: 'mergerTok' });
  assert.equal(await peer.done, 'converged');
});

test('buildConvergeContributionsUrl points at the phone we just pulled from, authed by ITS token', () => {
  const url = dbSync.buildConvergeContributionsUrl({ host: '192.168.1.102', port: 65027, token: 'phoneTok' });

  assert.strictEqual(url, 'http://192.168.1.102:65027/sync-converge-contributions?token=phoneTok');
});

/**
 * Start a throwaway "phone" server that accepts `POST /sync-converge-contributions?token=…`, capturing
 * the parsed JSON body — mirroring `full-db-server.native.ts`'s handling of the same route closely enough
 * to exercise `pushConvergeContributions`'s request shape without pulling in React Native.
 */
function startContributionsServer(token, statusCode = 200) {
  let received = null;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method !== 'POST' || url.pathname !== '/sync-converge-contributions') {
      res.writeHead(404).end('nope');
      return;
    }
    if (url.searchParams.get('token') !== token) {
      res.writeHead(403).end('{"ok":false}');
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      received = JSON.parse(raw);
      res.writeHead(statusCode, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, getReceived: () => received }));
  });
}

test('pushConvergeContributions is a no-op (resolves true, no request made) for an empty row list', async () => {
  // Bare `merger` coords deliberately missing host/port/token — if this made a request it would throw.
  const ok = await dbSync.pushConvergeContributions({}, []);

  assert.equal(ok, true);
});

test('pushConvergeContributions POSTs the merged rows as {contributions:[...]} to the phone we pulled from', async () => {
  const { server, port, getReceived } = await startContributionsServer('phoneTok');
  const rows = [
    { id: 'vcs:peer:friendA', shared_circle_id: 'vcs', contributor_id: 'peer', name: 'Friend A', updated_at: 300 },
    { id: 'vcs:peer:friendB', shared_circle_id: 'vcs', contributor_id: 'peer', name: 'Friend B', updated_at: 301 },
  ];
  try {
    const ok = await dbSync.pushConvergeContributions({ host: '127.0.0.1', port, token: 'phoneTok' }, rows);

    assert.equal(ok, true);
    assert.deepEqual(getReceived(), { contributions: rows });
  } finally {
    server.close();
  }
});

test('pushConvergeContributions resolves false (never throws) on a wrong/expired token', async () => {
  const { server, port } = await startContributionsServer('phoneTok');
  try {
    const ok = await dbSync.pushConvergeContributions(
      { host: '127.0.0.1', port, token: 'WRONG' },
      [{ id: 'vcs:peer:friendA', updated_at: 300 }],
    );

    assert.equal(ok, false);
  } finally {
    server.close();
  }
});

test('pushConvergeContributions resolves false (never throws) when the phone is unreachable', async () => {
  // Nothing listening on this port → connection refused → false, not a thrown/rejected promise.
  const ok = await dbSync.pushConvergeContributions(
    { host: '127.0.0.1', port: 1, token: 'p' },
    [{ id: 'vcs:peer:friendA', updated_at: 300 }],
    500,
  );

  assert.equal(ok, false);
});

test('applySuppressedIdentities inserts the phone list idempotently (no whole-DB overwrite)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-supp-')), 'dunbar.db');
  await appdb.initAppDb(file);

  const rows = [
    { key: 'phone:5551234567', kind: 'phone', createdAt: 1 },
    { key: 'namesrc:jane doe@instagram', kind: 'namesrc', createdAt: 2 },
  ];
  const first = appdb.applySuppressedIdentities(rows);
  const second = appdb.applySuppressedIdentities(rows); // re-apply is a no-op

  assert.deepStrictEqual(first, { applied: 2, total: 2 });
  assert.deepStrictEqual(second, { applied: 0, total: 2 });

  const stored = appdb
    .handle({ op: 'all', sql: 'SELECT key, kind FROM suppressed_identities ORDER BY key' })
    .rows;
  assert.deepStrictEqual(stored, [
    { key: 'namesrc:jane doe@instagram', kind: 'namesrc' },
    { key: 'phone:5551234567', kind: 'phone' },
  ]);
});
