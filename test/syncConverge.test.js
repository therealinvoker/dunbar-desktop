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

test('desktop converge hydrates the phone union so a phone-added contact appears (N grows)', async () => {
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
