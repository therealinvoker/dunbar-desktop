'use strict';

// Integration regression for the phone→desktop "Sync devices" RETURN HOP (the leg that was dropping a
// contact added on the phone). Faithfully drives the desktop's real converge machinery — the
// `sync-devices-serve` onConverge wiring (dbSync.fetchFullDb → appdb.hydrateFromBytes) — against a
// simulated phone that serves its POST-MERGE union at GET /db.sqlite, and asserts the desktop's people
// count GROWS (the new phone contact arrives). Uses the real appdb (sql.js), dbServe, and dbSync — no
// mocks of the sync path — so it guards the whole converge→hydrate chain end to end.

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
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-conv-')), 'dunbar.db');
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

// Both tests here bind two real servers (a phone stub and a converge server) and drive an async chain
// between them. Their releases are registered as they are acquired: `t.after` runs on the failure path
// too, so a converge that never fires — or an assertion that trips first — fails red instead of leaving
// the sockets bound and `node --test` unable to exit. `listening` is checked because these are also
// closed inline on the happy path, and closing a closed server emits an unhandled 'error'.

/** Register a raw http server's close so it happens whether the test passes or fails. */
function closeAfter(t, server) {
  t.after(() => {
    if (server.listening) server.close();
  });
}

test('desktop converge hydrates the phone union so a phone-added contact appears (N grows)', async (t) => {
  const file = tmpFile();
  await appdb.initAppDb(file);

  // Desktop starts with 2 people (its pre-sync state).
  insertPerson('d1', 'Desk One');
  insertPerson('d2', 'Desk Two');
  const desktopBytes = appdb.exportBytes();

  // The phone's POST-merge union = the desktop's 2 + a NEW contact the user added on the phone.
  insertPerson('manual_new', 'Phone Newbie');
  const unionBytes = appdb.exportBytes();
  assert.equal(appdb.summarize().people, 3, 'union fixture has 3 people');

  // Reset the desktop back to its pre-sync 2-person state.
  fs.writeFileSync(file, desktopBytes);
  await appdb.initAppDb(file);
  assert.equal(appdb.summarize().people, 2, 'desktop reset to its 2 pre-sync people');

  // Simulate the phone's closed-loop LAN server serving the union at /db.sqlite?token=PTOKEN.
  const PTOKEN = 'phone-token';
  const phone = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/db.sqlite' && url.searchParams.get('token') === PTOKEN) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': unionBytes.length });
      res.end(unionBytes);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => phone.listen(0, '127.0.0.1', r));
  closeAfter(t, phone);
  const phonePort = phone.address().port;

  // Desktop converge server: a faithful copy of main.js `sync-devices-serve` onConverge.
  let convergedCounts = null;
  let convergeError = null;
  const started = await dbServe.startFullDbServer({
    getBytes: () => appdb.exportBytes(),
    getSnapshotJson: () => appdb.readSnapshotJson(),
    onConverge: (merger) => {
      Promise.resolve()
        .then(() => dbSync.fetchFullDb({ host: merger.host, port: merger.port, token: merger.token }))
        .then((bytes) => appdb.hydrateFromBytes(bytes))
        .then((counts) => {
          convergedCounts = counts;
        })
        .catch((err) => {
          convergeError = err;
        });
    },
    token: 'desktop-token',
    host: '127.0.0.1',
  });
  t.after(() => started.stop());

  // The phone (merger) calls the desktop's /sync-converge, handing back its own coords.
  await new Promise((resolve, reject) => {
    http
      .get(
        `http://127.0.0.1:${started.port}/sync-converge?token=desktop-token&host=127.0.0.1&port=${phonePort}&ctoken=${PTOKEN}`,
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      )
      .on('error', reject);
  });

  await started.done;
  // The pull+hydrate runs async off the ack; give the microtask/IO chain a beat to settle.
  await new Promise((r) => setTimeout(r, 50));

  phone.close();

  assert.equal(convergeError, null, `converge should not error: ${convergeError && convergeError.message}`);
  assert.ok(convergedCounts, 'converged counts were reported to the renderer');
  assert.equal(convergedCounts.people, 3, 'desktop now holds 3 people — the phone-added contact arrived');
  assert.equal(appdb.summarize().people, 3, 'the live desktop DB reflects the union');
});

test('desktop converge (pull-based) POSTs its merged shared_circle_contributions back to the phone it pulled from', async (t) => {
  // Regression for the SECOND, previously-unfixed transport: a pull (fetchFullDb → hydrate) merges
  // shared_circle_contributions row-level LWW on the desktop, but — unlike the durable /sync-push ack —
  // a GET has no response body to piggyback the merged rows on. main.js's runDesktopConverge closes this
  // gap with a separate outbound POST (dbSync.pushConvergeContributions) to the SAME phone it just
  // pulled from, once its own hydrate is done. This drives that whole chain with real appdb/dbServe/
  // dbSync — no mocks of the sync path — against a phone stub that captures what it received.
  const file = tmpFile();
  await appdb.initAppDb(file);

  // Desktop already holds a pooled contribution the phone has never seen.
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO shared_circle_contributions (id, shared_circle_id, contributor_id, name, updated_at, deleted) ' +
      "VALUES ('vcs:desk:friendA', 'vcs', 'desk', 'Friend A', 100, 0)",
    params: [],
  });
  const desktopBytes = appdb.exportBytes();

  // The phone's PRE-merge union (what it serves at /db.sqlite) — it only knows about its OWN row, older
  // desktop's isn't in it (mirrors the log evidence: phone served a stale, smaller contribution set).
  fs.writeFileSync(file, desktopBytes);
  await appdb.initAppDb(file);
  appdb.handle({
    op: 'run',
    sql: 'DELETE FROM shared_circle_contributions',
    params: [],
  });
  appdb.handle({
    op: 'run',
    sql:
      'INSERT INTO shared_circle_contributions (id, shared_circle_id, contributor_id, name, updated_at, deleted) ' +
      "VALUES ('vcs:peer:friendB', 'vcs', 'peer', 'Friend B', 200, 0)",
    params: [],
  });
  const phoneBytes = appdb.exportBytes();

  // Reset the desktop back to its OWN pre-sync state (with its own contribution row) before converging.
  fs.writeFileSync(file, desktopBytes);
  await appdb.initAppDb(file);

  // Simulate the phone's TWO roles: (1) closed-loop LAN server serving its union at GET /db.sqlite, and
  // (2) the new return-leg endpoint, POST /sync-converge-contributions, capturing what it receives.
  const PTOKEN = 'phone-token';
  let receivedContributions = null;
  const phone = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/db.sqlite' && url.searchParams.get('token') === PTOKEN) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': phoneBytes.length });
      res.end(phoneBytes);
      return;
    }
    if (
      req.method === 'POST' &&
      url.pathname === '/sync-converge-contributions' &&
      url.searchParams.get('token') === PTOKEN
    ) {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        receivedContributions = JSON.parse(raw).contributions;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => phone.listen(0, '127.0.0.1', r));
  closeAfter(t, phone);
  const phonePort = phone.address().port;

  // Desktop converge server: main.js's `sync-devices-serve` onConverge, EXTENDED with the return-leg
  // this fix adds (POST the post-hydrate merged contributions back to the merger/phone coords).
  let convergedCounts = null;
  let convergeError = null;
  let returnLegDelivered = null;
  const started = await dbServe.startFullDbServer({
    getBytes: () => appdb.exportBytes(),
    getSnapshotJson: () => appdb.readSnapshotJson(),
    onConverge: (merger) => {
      Promise.resolve()
        .then(() => dbSync.fetchFullDb({ host: merger.host, port: merger.port, token: merger.token }))
        .then((bytes) => appdb.hydrateFromBytes(bytes))
        .then((counts) => {
          convergedCounts = counts;
          const contributions = appdb.readSharedCircleContributionsWire();
          return dbSync.pushConvergeContributions(merger, contributions);
        })
        .then((delivered) => {
          returnLegDelivered = delivered;
        })
        .catch((err) => {
          convergeError = err;
        });
    },
    token: 'desktop-token',
    host: '127.0.0.1',
  });
  t.after(() => started.stop());

  // The phone (merger) calls the desktop's /sync-converge, handing back its own coords.
  await new Promise((resolve, reject) => {
    http
      .get(
        `http://127.0.0.1:${started.port}/sync-converge?token=desktop-token&host=127.0.0.1&port=${phonePort}&ctoken=${PTOKEN}`,
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      )
      .on('error', reject);
  });

  await started.done;
  // The pull+hydrate+return-leg runs async off the ack; give the microtask/IO chain a beat to settle.
  await new Promise((r) => setTimeout(r, 50));

  phone.close();

  assert.equal(convergeError, null, `converge should not error: ${convergeError && convergeError.message}`);
  assert.ok(convergedCounts, 'converged counts were reported to the renderer');
  assert.equal(returnLegDelivered, true, 'the return-leg POST should have been acked by the phone stub');
  const byId = (rows) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(
    byId(receivedContributions),
    byId([
      { id: 'vcs:desk:friendA', shared_circle_id: 'vcs', contributor_id: 'desk', name: 'Friend A', phone: null, email: null, note: null, photo_thumb: null, updated_at: 100, deleted: 0, contributor_local_person_id: null, re_added_at: null },
      { id: 'vcs:peer:friendB', shared_circle_id: 'vcs', contributor_id: 'peer', name: 'Friend B', phone: null, email: null, note: null, photo_thumb: null, updated_at: 200, deleted: 0, contributor_local_person_id: null, re_added_at: null },
    ]),
    'the phone receives the FULL post-merge union — both its own row AND the desktop-only row it never had',
  );
});
