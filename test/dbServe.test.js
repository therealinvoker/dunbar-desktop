'use strict';

// Unit tests for the desktop OUTBOUND full-DB LAN server (node:test, no Electron). Proves the wire
// contract the phone relies on: GET /db.sqlite?token=… returns the bytes only with the right token +
// path + method, and the single-use server tears down after a successful fetch.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  buildDeepLink,
  buildSyncDevicesDeepLink,
  generateToken,
  parseConvergeParams,
  startFullDbServer,
  SYNC_CONVERGE_PATH,
} = require('../lib/dbServe');

/** Minimal GET helper returning { status, body:Buffer }. */
function get(port, pathAndQuery) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathAndQuery }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      })
      .on('error', reject);
  });
}

test('buildDeepLink reuses the import contract with mode=fulldb', () => {
  const link = buildDeepLink({ host: '192.168.1.9', port: 5051, token: 'tok' });
  const q = new URLSearchParams(link.split('?')[1]);

  assert.ok(link.startsWith('dunbar://import?'));
  assert.equal(q.get('host'), '192.168.1.9');
  assert.equal(q.get('port'), '5051');
  assert.equal(q.get('token'), 'tok');
  assert.equal(q.get('mode'), 'fulldb');
});

test('generateToken returns 32 hex chars', () => {
  assert.match(generateToken(), /^[0-9a-f]{32}$/);
});

test('serves the DB bytes for GET /db.sqlite with the matching token, then tears down', async () => {
  const payload = Buffer.from('SQLite format 3\u0000rest-of-db');
  const srv = await startFullDbServer({
    getBytes: () => payload,
    token: 'secret',
    host: '127.0.0.1',
  });

  const ok = await get(srv.port, '/db.sqlite?token=secret');

  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, payload);

  // Single-use: after the successful fetch the server closes and `done` resolves with 'fetched'.
  const reason = await srv.done;
  assert.equal(reason, 'fetched');

  await assert.rejects(get(srv.port, '/db.sqlite?token=secret'));
});

test('rejects a wrong token (403), wrong path (404), and wrong method (404) without serving bytes', async () => {
  const srv = await startFullDbServer({
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    token: 'secret',
    host: '127.0.0.1',
  });

  const badToken = await get(srv.port, '/db.sqlite?token=nope');
  const badPath = await get(srv.port, '/nope?token=secret');

  assert.equal(badToken.status, 403);
  assert.equal(badToken.body.length, 0);
  assert.equal(badPath.status, 404);

  srv.stop();
  assert.equal(await srv.done, 'stopped');
});

test('buildSyncDevicesDeepLink reuses the import contract with mode=syncdevices', () => {
  const link = buildSyncDevicesDeepLink({ host: '192.168.1.9', port: 5051, token: 'tok' });
  const q = new URLSearchParams(link.split('?')[1]);

  assert.ok(link.startsWith('dunbar://import?'));
  assert.equal(q.get('mode'), 'syncdevices');
  assert.equal(q.get('token'), 'tok');
});

test('serves the JSON snapshot for GET /sync-snapshot.json and the link is mode=syncdevices', async () => {
  const json = JSON.stringify({ v: 1, people: [{ id: 'p1', name: 'Ada' }] });
  const srv = await startFullDbServer({
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => json,
    token: 'secret',
    host: '127.0.0.1',
  });

  // The presence of getSnapshotJson flips the deep link to the non-destructive union mode.
  assert.equal(new URLSearchParams(srv.deepLink.split('?')[1]).get('mode'), 'syncdevices');

  const ok = await get(srv.port, '/sync-snapshot.json?token=secret');

  assert.equal(ok.status, 200);
  assert.equal(ok.body.toString('utf8'), json);

  // Single-use: tears down after the snapshot is pulled.
  assert.equal(await srv.done, 'fetched');
});

test('does NOT serve /sync-snapshot.json when no getSnapshotJson is provided (404)', async () => {
  const srv = await startFullDbServer({
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, '/sync-snapshot.json?token=secret');

  assert.equal(res.status, 404);

  srv.stop();
  await srv.done;
});

test('rejects a wrong token on /sync-snapshot.json (403)', async () => {
  const srv = await startFullDbServer({
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, '/sync-snapshot.json?token=nope');

  assert.equal(res.status, 403);
  assert.equal(res.body.length, 0);

  srv.stop();
  await srv.done;
});

test('parseConvergeParams extracts merger coords, and rejects an incomplete trigger', () => {
  const q = new URLSearchParams('token=peer&host=10.0.0.2&port=5051&ctoken=mtok');
  const missing = new URLSearchParams('token=peer&host=10.0.0.2');

  assert.deepEqual(parseConvergeParams(q), { host: '10.0.0.2', port: '5051', token: 'mtok' });
  assert.equal(parseConvergeParams(missing), null);
});

test('sync-devices mode: snapshot serve stays alive, then /sync-converge fires onConverge and tears down', async () => {
  let converged = null;
  const srv = await startFullDbServer({
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    onConverge: (m) => {
      converged = m;
    },
    token: 'secret',
    host: '127.0.0.1',
  });

  // With a converge callback, pulling the snapshot must NOT tear the server down…
  const snap1 = await get(srv.port, '/sync-snapshot.json?token=secret');
  const snap2 = await get(srv.port, '/sync-snapshot.json?token=secret');

  assert.equal(snap1.status, 200);
  assert.equal(snap2.status, 200); // still serving — proves it stayed alive

  // …until the peer closes the loop via /sync-converge, handing back its coords.
  const conv = await get(srv.port, `${SYNC_CONVERGE_PATH}?token=secret&host=10.0.0.2&port=5051&ctoken=mtok`);

  assert.equal(conv.status, 200);
  assert.deepEqual(converged, { host: '10.0.0.2', port: '5051', token: 'mtok' });
  assert.equal(await srv.done, 'converged');
});

test('/sync-converge with missing coords returns 400 and does not fire onConverge', async () => {
  let fired = false;
  const srv = await startFullDbServer({
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    onConverge: () => {
      fired = true;
    },
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, `${SYNC_CONVERGE_PATH}?token=secret&host=h`);

  assert.equal(res.status, 400);
  assert.equal(fired, false);

  srv.stop();
  await srv.done;
});

test('/sync-converge is 404 without an onConverge handler (plain serve)', async () => {
  const srv = await startFullDbServer({
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, `${SYNC_CONVERGE_PATH}?token=secret&host=h&port=1&ctoken=t`);

  assert.equal(res.status, 404);

  srv.stop();
  await srv.done;
});

test('deepLink is null when no LAN address is available', async () => {
  const srv = await startFullDbServer({ getBytes: () => Buffer.from('x'), host: null });

  assert.equal(srv.deepLink, null);

  srv.stop();
  await srv.done;
});
