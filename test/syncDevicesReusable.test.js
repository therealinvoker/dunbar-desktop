'use strict';

// Integration regression for the REUSABLE "Sync devices" overlay QR (multi-sync). It proves the core
// guarantee of the reusable-QR change: ONE still-live server + stable token converges MULTIPLE phone
// scans in a row — the desktop hydrates each phone's union without the server tearing down between
// scans — and the QR/deep-link is a stable `mode=syncdevices` link. It faithfully drives the real
// converge machinery main wires in `ensureReusableSyncServer` (dbServe reusable server →
// dbSync.fetchFullDb → appdb.hydrateFromBytes) against two simulated phones. Uses the real appdb
// (sql.js), dbServe, and dbSync — no mocks of the sync path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const appdb = require('../lib/appdb');
const dbServe = require('../lib/dbServe');
const dbSync = require('../lib/dbSync');

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-reuse-')), 'dunbar.db');
}

function insertPerson(id, name) {
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO people (id,name,initials,circle,cadence,channel_label,last_contact_at,created_at) ' +
      "VALUES (?,?,?,'network','weekly','',0,0)",
    params: [id, name, name.slice(0, 2).toUpperCase()],
  });
}

// A tiny phone stand-in that serves the given union bytes at /db.sqlite?token=PTOKEN (what the desktop
// pulls during converge), bound to loopback. Returns { port, token, close }.
async function startPhone(unionBytes, token) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/db.sqlite' && url.searchParams.get('token') === token) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': unionBytes.length });
      res.end(unionBytes);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // `close` is idempotent because it is called inline on the happy path AND from the t.after registered
  // at the call site; closing an already-closed server otherwise emits an unhandled 'error'.
  return {
    port: server.address().port,
    token,
    close: () => {
      if (server.listening) server.close();
    },
  };
}

// Fire the phone's /sync-converge call at the desktop reusable server, handing back the phone's coords.
function requestConverge(desktopPort, phone) {
  return new Promise((resolve, reject) => {
    http
      .get(
        `http://127.0.0.1:${desktopPort}${dbServe.SYNC_CONVERGE_PATH}?token=stable-token&host=127.0.0.1&port=${phone.port}&ctoken=${phone.token}`,
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      )
      .on('error', reject);
  });
}

// Resolve true if `promise` settles within `ms`, false otherwise — used to assert the reusable server
// has NOT torn itself down between converges (a single-use server would have settled 'converged').
function settledWithin(promise, ms) {
  return Promise.race([promise.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);
}

// This test binds three real servers (the reusable desktop one plus a stub per phone scan) and asserts
// between them. Each release is registered as it is acquired, so a failed assertion mid-way fails red
// instead of stranding a listening socket and leaving `node --test` unable to exit.

test('reusable sync-devices server converges MANY phone scans against one live token (multi-sync)', async (t) => {
  const file = tmpFile();
  await appdb.initAppDb(file);

  // Desktop starts with 2 people (its pre-sync state).
  insertPerson('d1', 'Desk One');
  insertPerson('d2', 'Desk Two');
  const desktopBytes = appdb.exportBytes();

  // Phone 1's POST-merge union = the desktop's 2 + a contact the user added on phone 1.
  insertPerson('p1_new', 'Phone One New');
  const union1 = appdb.exportBytes();
  assert.equal(appdb.summarize().people, 3, 'union-1 fixture has 3 people');

  // Phone 2's union (a LATER, separate scan of the SAME code) = union-1 + a contact added on phone 2.
  insertPerson('p2_new', 'Phone Two New');
  const union2 = appdb.exportBytes();
  assert.equal(appdb.summarize().people, 4, 'union-2 fixture has 4 people');

  // Reset the desktop back to its pre-sync 2-person state.
  fs.writeFileSync(file, desktopBytes);
  await appdb.initAppDb(file);
  assert.equal(appdb.summarize().people, 2, 'desktop reset to its 2 pre-sync people');

  // Desktop reusable server: a faithful copy of main.js `ensureReusableSyncServer` onConverge wiring
  // (dbSync.fetchFullDb → appdb.hydrateFromBytes), with a stable token + `reusable: true`. `convergeDone`
  // is re-pointed at each converge's async pull+hydrate so the test can await it deterministically.
  const convergeErrors = [];
  let convergeDone = Promise.resolve();
  const started = await dbServe.startFullDbServer({
    getBytes: () => appdb.exportBytes(),
    getSnapshotJson: () => appdb.readSnapshotJson(),
    onConverge: (merger) => {
      convergeDone = Promise.resolve()
        .then(() => dbSync.fetchFullDb({ host: merger.host, port: merger.port, token: merger.token }))
        .then((bytes) => appdb.hydrateFromBytes(bytes))
        .catch((err) => {
          convergeErrors.push(err);
        });
    },
    token: 'stable-token',
    host: '127.0.0.1',
    reusable: true,
  });
  t.after(() => started.stop());

  // The QR is a stable, non-destructive-union link baked with the persisted token.
  assert.match(started.deepLink, /mode=syncdevices/);
  assert.match(started.deepLink, /token=stable-token/);

  // ── First phone scan ────────────────────────────────────────────────────────────────
  const phone1 = await startPhone(union1, 'ptok1');
  t.after(() => phone1.close());
  await requestConverge(started.port, phone1);
  await convergeDone;
  phone1.close();
  assert.equal(appdb.summarize().people, 3, 'first scan: the phone-1 contact arrived on the desktop');

  // The server MUST still be live (reusable) — a single-use server would have settled 'converged' here.
  assert.equal(await settledWithin(started.done, 50), false, 'server stays live after the first converge');

  // ── Second phone scan against the SAME still-live token/QR ────────────────────────────
  const phone2 = await startPhone(union2, 'ptok2');
  t.after(() => phone2.close());
  await requestConverge(started.port, phone2);
  await convergeDone;
  phone2.close();
  assert.equal(appdb.summarize().people, 4, 'second scan on the same code: the phone-2 contact arrived too');

  assert.deepEqual(convergeErrors, [], 'no converge errored');
  assert.equal(await settledWithin(started.done, 50), false, 'server still live after the second converge');

  // Only an explicit stop() (app quit) ends the reusable session.
  started.stop();
  assert.equal(await started.done, 'stopped');
});
