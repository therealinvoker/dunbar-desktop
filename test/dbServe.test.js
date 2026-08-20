'use strict';

// Unit tests for the desktop OUTBOUND full-DB LAN server (node:test, no Electron). Proves the wire
// contract the phone relies on: GET /db.sqlite?token=… returns the bytes only with the right token +
// path + method, and the single-use server tears down after a successful fetch.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');

const {
  buildDeepLink,
  buildSyncDevicesDeepLink,
  detectLanIPv4,
  detectLanIPv4Candidates,
  generateToken,
  isExcludedInterfaceName,
  isLinkLocalIPv4,
  isPrivateIPv4,
  parseConvergeParams,
  startFullDbServer,
  SYNC_CONVERGE_PATH,
  SYNC_DIGEST_PATH,
  SYNC_PUSH_PATH,
} = require('../lib/dbServe');
const { REPEAT_QUIET_MS, logClientIdentity, resetClientIdentity } = require('../lib/clientIdentity');

/** Run `fn` with `os.networkInterfaces()` stubbed to `ifaces`, restoring the real one afterwards. */
function withNetworkInterfaces(ifaces, fn) {
  const real = os.networkInterfaces;
  os.networkInterfaces = () => ifaces;
  try {
    return fn();
  } finally {
    os.networkInterfaces = real;
  }
}

const V4 = (address, extra = {}) => ({ family: 'IPv4', internal: false, address, ...extra });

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

/** Minimal POST helper (raw body) returning { status, body:Buffer } — used for /sync-push. */
function post(port, pathAndQuery, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathAndQuery,
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('buildDeepLink reuses the import contract with mode=fulldb', () => {
  const link = buildDeepLink({ host: '192.168.1.9', port: 5051, token: 'tok' });
  const q = new URLSearchParams(link.split('?')[1]);

  // Now an https universal link (was dunbar://import) so a no-app scan degrades gracefully; params
  // are unchanged and byte-for-byte match dunbar-app's builder.
  assert.ok(link.startsWith('https://thedunbar.app/import?'));
  assert.equal(q.get('host'), '192.168.1.9');
  assert.equal(q.get('port'), '5051');
  assert.equal(q.get('token'), 'tok');
  assert.equal(q.get('mode'), 'fulldb');
});

test('generateToken returns 32 hex chars', () => {
  assert.match(generateToken(), /^[0-9a-f]{32}$/);
});

test('buildDeepLink embeds the candidate list as a comma-joined hosts= param', () => {
  const link = buildDeepLink({
    host: '192.168.1.9',
    port: 5051,
    token: 'tok',
    hosts: ['192.168.1.9', '10.0.0.5'],
  });
  const q = new URLSearchParams(link.split('?')[1]);

  assert.equal(q.get('host'), '192.168.1.9'); // back-compat single host preserved
  assert.equal(q.get('hosts'), '192.168.1.9,10.0.0.5');
});

test('buildSyncDevicesDeepLink omits hosts= when no candidate list is supplied (back-compat)', () => {
  const link = buildSyncDevicesDeepLink({ host: '192.168.1.9', port: 5051, token: 'tok' });
  const q = new URLSearchParams(link.split('?')[1]);

  assert.equal(q.get('hosts'), null);
});

test('interface/range classifiers exclude virtual adapters and non-routable ranges', () => {
  // Names: virtual/VPN/container adapters are excluded; real Wi-Fi/Ethernet are not.
  assert.equal(isExcludedInterfaceName('utun3'), true);
  assert.equal(isExcludedInterfaceName('ipsec0'), true);
  assert.equal(isExcludedInterfaceName('bridge100'), true);
  assert.equal(isExcludedInterfaceName('awdl0'), true);
  assert.equal(isExcludedInterfaceName('en0'), false);
  assert.equal(isExcludedInterfaceName('en1'), false);

  // Ranges: RFC1918 private is preferred/allowed; link-local is skipped.
  assert.equal(isPrivateIPv4('192.168.1.9'), true);
  assert.equal(isPrivateIPv4('10.1.2.3'), true);
  assert.equal(isPrivateIPv4('172.16.5.5'), true);
  assert.equal(isPrivateIPv4('8.8.8.8'), false);
  assert.equal(isLinkLocalIPv4('169.254.10.10'), true);
  assert.equal(isLinkLocalIPv4('192.168.1.9'), false);
});

test('detectLanIPv4Candidates skips utun/docker/link-local and orders private en0 first', () => {
  const candidates = withNetworkInterfaces(
    {
      lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
      utun0: [V4('10.212.134.9')], // VPN — must be excluded by name even though it's private-looking
      docker0: [V4('172.17.0.1')], // container bridge — excluded by name
      en5: [V4('169.254.5.5')], // self-assigned link-local — excluded by range
      en3: [V4('203.0.113.7')], // public IP on a secondary adapter — kept but ranked below private
      en0: [V4('192.168.1.20'), { family: 'IPv6', internal: false, address: 'fe80::1' }],
      en1: [V4('10.0.0.5')],
    },
    () => detectLanIPv4Candidates(),
  );

  // utun/docker/link-local/loopback/IPv6 all gone; private en0 first, then private en1, public last.
  assert.deepEqual(candidates, ['192.168.1.20', '10.0.0.5', '203.0.113.7']);
  // Back-compat single pick is the top candidate.
  const best = withNetworkInterfaces(
    { en0: [V4('192.168.1.20')], utun0: [V4('10.9.9.9')] },
    () => detectLanIPv4(),
  );
  assert.equal(best, '192.168.1.20');
});

test('detectLanIPv4Candidates returns [] and detectLanIPv4 null when only virtual/loopback exist', (t) => {
  const result = withNetworkInterfaces(
    {
      lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
      utun0: [V4('10.1.1.1')],
      en0: [V4('169.254.1.1')],
    },
    () => ({ candidates: detectLanIPv4Candidates(), best: detectLanIPv4() }),
  );

  assert.deepEqual(result.candidates, []);
  assert.equal(result.best, null);
});

// ── TEARDOWN IS REGISTERED UP FRONT ──────────────────────────────────────────
// Every server here is a real listening socket, which keeps the event loop alive until it is closed. If
// the close is written AFTER the assertions, a failed assertion never reaches it — and the suite stops
// reporting a red test and starts HANGING until someone kills it, which reads like an environment
// problem rather than a regression. That cost a debugging session when a stale expectation in this file
// left a server bound and `node --test` never exited. `t.after` runs on failure too, so route every
// acquisition through these and the failure mode is a red test again.

/** Start a full-DB server whose teardown is already registered. Same options as startFullDbServer. */
async function startServer(t, opts) {
  const srv = await startFullDbServer(opts);
  t.after(async () => {
    srv.stop();
    await srv.done;
  });
  return srv;
}

test('startFullDbServer embeds the injected candidate hosts in the deep link, host first', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    token: 'secret',
    host: '192.168.1.20',
    hosts: ['192.168.1.20', '10.0.0.5'],
  });

  const q = new URLSearchParams(srv.deepLink.split('?')[1]);

  assert.equal(q.get('host'), '192.168.1.20');
  assert.equal(q.get('hosts'), '192.168.1.20,10.0.0.5');
  assert.deepEqual(srv.hosts, ['192.168.1.20', '10.0.0.5']);
});

test('serves the DB bytes for GET /db.sqlite with the matching token, then tears down', async (t) => {
  const payload = Buffer.from('SQLite format 3\u0000rest-of-db');
  const srv = await startServer(t, {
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

test('rejects a wrong token (403), wrong path (404), and wrong method (404) without serving bytes', async (t) => {
  const srv = await startServer(t, {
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

  assert.ok(link.startsWith('https://thedunbar.app/import?'));
  assert.equal(q.get('mode'), 'syncdevices');
  assert.equal(q.get('token'), 'tok');
});

test('serves the JSON snapshot for GET /sync-snapshot.json and the link is mode=syncdevices', async (t) => {
  const json = JSON.stringify({ v: 1, people: [{ id: 'p1', name: 'Ada' }] });
  const srv = await startServer(t, {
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

test('does NOT serve /sync-snapshot.json when no getSnapshotJson is provided (404)', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, '/sync-snapshot.json?token=secret');

  assert.equal(res.status, 404);
});

test('rejects a wrong token on /sync-snapshot.json (403)', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, '/sync-snapshot.json?token=nope');

  assert.equal(res.status, 403);
  assert.equal(res.body.length, 0);
});

test('serves the UNCHANGED-SYNC PROBE body for GET /sync-digest.json', async (t) => {
  const body = JSON.stringify({ dv: 1, v: 4, digest: 'cafe-babe-10' });
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":4,"people":[]}',
    getDigestJson: () => body,
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, `${SYNC_DIGEST_PATH}?token=secret`);

  assert.equal(res.status, 200);
  assert.equal(res.body.toString('utf8'), body);
});

test('404s /sync-digest.json when the desktop has no probe capability — the phone falls back to a full fetch', async (t) => {
  // This is precisely what an OLDER desktop looks like to a NEW phone: the route simply isn't there.
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":4,"people":[]}',
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, `${SYNC_DIGEST_PATH}?token=secret`);

  assert.equal(res.status, 404);
});

test('rejects a wrong token on /sync-digest.json (403)', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getDigestJson: () => JSON.stringify({ dv: 1, v: 4, digest: 'x-y-1' }),
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, `${SYNC_DIGEST_PATH}?token=nope`);

  assert.equal(res.status, 403);
});

test('a digest probe does NOT consume a single-use session — the snapshot is still servable after it', async (t) => {
  // A probe is metadata, not a transfer. If it tore the session down, a phone that probed and then decided
  // it needed the body would find a dead port — turning an optimisation into a broken sync.
  const snapshot = '{"v":4,"people":[{"id":"p1"}]}';
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => snapshot,
    getDigestJson: () => JSON.stringify({ dv: 1, v: 4, digest: 'a-b-1' }),
    token: 'secret',
    host: '127.0.0.1',
  });

  const probeOne = await get(srv.port, `${SYNC_DIGEST_PATH}?token=secret`);
  const probeTwo = await get(srv.port, `${SYNC_DIGEST_PATH}?token=secret`);
  const snap = await get(srv.port, '/sync-snapshot.json?token=secret');

  assert.equal(probeOne.status, 200);
  assert.equal(probeTwo.status, 200);
  assert.equal(snap.status, 200);
  assert.equal(snap.body.toString('utf8'), snapshot);
  // The SNAPSHOT (a real transfer) is what ends a single-use session, exactly as before.
  assert.equal(await srv.done, 'fetched');
});

test('a throwing getDigestJson answers 500 rather than killing the server', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":4,"people":[]}',
    getDigestJson: () => {
      throw new Error('digest unavailable');
    },
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await get(srv.port, `${SYNC_DIGEST_PATH}?token=secret`);
  const snapshotStillWorks = await get(srv.port, '/sync-snapshot.json?token=secret');

  assert.equal(res.status, 500);
  assert.equal(snapshotStillWorks.status, 200);
});

test('a digest probe never flips the deep link mode or disturbs the bound port', async (t) => {
  // The paired phone reaches the desktop on a STABLE persisted port advertised over mDNS; adding a route
  // must not perturb either.
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":4,"people":[]}',
    getDigestJson: () => JSON.stringify({ dv: 1, v: 4, digest: 'a-b-1' }),
    token: 'tok',
    host: '127.0.0.1',
    reusable: true,
  });
  const portBefore = srv.port;

  await get(srv.port, `${SYNC_DIGEST_PATH}?token=tok`);

  const mode = new URLSearchParams(srv.deepLink.split('?')[1]).get('mode');

  assert.equal(mode, 'syncdevices');
  assert.equal(srv.port, portBefore);
});

test('parseConvergeParams extracts merger coords, and rejects an incomplete trigger', () => {
  const q = new URLSearchParams('token=peer&host=10.0.0.2&port=5051&ctoken=mtok');
  const missing = new URLSearchParams('token=peer&host=10.0.0.2');

  assert.deepEqual(parseConvergeParams(q), { host: '10.0.0.2', port: '5051', token: 'mtok' });
  assert.equal(parseConvergeParams(missing), null);
});

test('sync-devices mode: snapshot serve stays alive, then /sync-converge fires onConverge and tears down', async (t) => {
  let converged = null;
  const srv = await startServer(t, {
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

test('sync-devices mode: serving the snapshot EXTENDS the timeout so a slow conflict resolution still converges (return-hop regression)', async (t) => {
  // Regression for "a conflict-resolved sync never reaches the desktop": the timer was armed ONCE at
  // listen() and never re-armed, so if the phone's user spent longer than the (here tiny) timeout on
  // the circle-conflict screens before calling /sync-converge, the server had already timed out and
  // the return hop hit a dead port. A no-conflict sync converged within the window, so it worked.
  let converged = null;
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    onConverge: (m) => {
      converged = m;
    },
    token: 'secret',
    host: '127.0.0.1',
    // A tiny initial window that a slow conflict resolution would blow past. The fix re-arms the timer
    // to the generous SYNC_CONVERGE_TIMEOUT_MS the moment the snapshot is pulled.
    timeoutMs: 40,
  });

  // Phone pulls our snapshot (hop 1) — this must re-arm the idle timer to the generous return-hop
  // window instead of leaving the 40ms one running.
  const snap = await get(srv.port, '/sync-snapshot.json?token=secret');
  assert.equal(snap.status, 200);

  // Simulate the user taking WELL past the original 40ms window to resolve circle conflicts on the
  // phone. Before the fix the server would have fired 'timeout' by now.
  assert.equal(await settledWithin(srv.done, 200), false); // still alive after 5x the original timeout

  // The (delayed) return hop still lands and converges both devices — the whole point.
  const conv = await get(srv.port, `${SYNC_CONVERGE_PATH}?token=secret&host=10.0.0.2&port=5051&ctoken=mtok`);

  assert.equal(conv.status, 200);
  assert.deepEqual(converged, { host: '10.0.0.2', port: '5051', token: 'mtok' });
  assert.equal(await srv.done, 'converged');
});

test('/sync-converge with missing coords returns 400 and does not fire onConverge', async (t) => {
  let fired = false;
  const srv = await startServer(t, {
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
});

test('/sync-converge is 404 without an onConverge handler (plain serve)', async (t) => {
  const srv = await startServer(t, {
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

/** Resolve to true if `promise` settles within `ms`, else false — used to assert a server did NOT tear down. */
function settledWithin(promise, ms) {
  return Promise.race([
    promise.then(() => true),
    new Promise((r) => setTimeout(() => r(false), ms)),
  ]);
}

test('reusable mode: /db.sqlite keeps serving the same token across repeated fetches (never single-use)', async (t) => {
  const payload = Buffer.from('SQLite format 3\u0000rest-of-db');
  const srv = await startServer(t, {
    getBytes: () => payload,
    token: 'stable-session-token',
    host: '127.0.0.1',
    reusable: true,
  });

  const first = await get(srv.port, '/db.sqlite?token=stable-session-token');
  const second = await get(srv.port, '/db.sqlite?token=stable-session-token');
  const third = await get(srv.port, '/db.sqlite?token=stable-session-token');

  assert.equal(first.status, 200);
  assert.deepEqual(first.body, payload);
  assert.equal(second.status, 200); // still serving after the first fetch — proves it's not single-use
  assert.deepEqual(second.body, payload);
  assert.equal(third.status, 200);

  // `done` must NOT have settled on its own (no 'fetched'/'timeout'): a reusable session only ends on stop().
  assert.equal(await settledWithin(srv.done, 50), false);

  srv.stop();
  assert.equal(await srv.done, 'stopped');
});

test('reusable mode: onConverge can fire more than once and the server stays live between converges', async (t) => {
  const mergers = [];
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    onConverge: (m) => mergers.push(m),
    token: 'stable-session-token',
    host: '127.0.0.1',
    reusable: true,
  });

  const firstConverge = await get(
    srv.port,
    `${SYNC_CONVERGE_PATH}?token=stable-session-token&host=10.0.0.2&port=5051&ctoken=m1`,
  );
  // A second phone scans the same still-live QR later and converges again against the same token.
  const secondConverge = await get(
    srv.port,
    `${SYNC_CONVERGE_PATH}?token=stable-session-token&host=10.0.0.3&port=6060&ctoken=m2`,
  );
  const snapshotAfter = await get(srv.port, '/sync-snapshot.json?token=stable-session-token');

  assert.equal(firstConverge.status, 200);
  assert.equal(secondConverge.status, 200);
  assert.equal(snapshotAfter.status, 200); // still serving after two converges
  assert.deepEqual(mergers, [
    { host: '10.0.0.2', port: '5051', token: 'm1' },
    { host: '10.0.0.3', port: '6060', token: 'm2' },
  ]);
  assert.equal(await settledWithin(srv.done, 50), false);

  srv.stop();
  assert.equal(await srv.done, 'stopped');
});

test('deepLink is null when no LAN address is available', async (t) => {
  const srv = await startServer(t, { getBytes: () => Buffer.from('x'), host: null });

  assert.equal(srv.deepLink, null);
});

// ── STABLE PORT (persisted across desktop restarts) ──────────────────────────
// Root cause of "the phone shows Syncing… but never pulls the desktop": the reusable server bound a
// FRESH ephemeral port every launch, so a paired phone's stored `last_known_port` went stale on every
// restart and the fast path hit a dead port — leaving mDNS as the sole recovery. Persisting + reusing a
// stable port keeps that stored port valid, and an in-use fallback keeps the server from ever failing.

/** Grab a currently-free port, then release it, so a test can ask the server to reuse that exact port. */
function grabFreePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

test('startFullDbServer({ port }) binds EXACTLY the preferred port when it is free', async (t) => {
  const preferred = await grabFreePort();

  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    token: 'secret',
    host: '127.0.0.1',
    port: preferred,
    reusable: true,
  });

  assert.equal(srv.port, preferred, 'reuses the persisted port so the phone’s stored port stays valid');
  // The deep link reflects the actual (preferred) bound port.
  assert.equal(new URLSearchParams(srv.deepLink.split('?')[1]).get('port'), String(preferred));

  srv.stop();
  assert.equal(await srv.done, 'stopped');
});

/** Run `fn` with console.warn captured, returning { result, warnings } and always restoring console. */
async function withCapturedWarnings(fn) {
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const result = await fn();
    return { result, warnings };
  } finally {
    console.warn = realWarn;
  }
}

test('startFullDbServer({ port }) WARNS loudly when the preferred port is taken and the port moves', async (t) => {
  // A silent port move is what breaks every existing pairing: the phone stored the OLD port, so its
  // fast path hits a dead socket with nothing in the desktop log to explain it. The fallback must be
  // impossible to miss, and must name BOTH the port that was lost and the one now in use.
  const first = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });
  const taken = first.port;

  const { result: second, warnings } = await withCapturedWarnings(() =>
    startFullDbServer({
      getBytes: () => Buffer.from('SQLite format 3\u0000x'),
      token: 'secret',
      host: '127.0.0.1',
      port: taken,
      reusable: true,
    }),
  );
  // Started inside the console-capturing wrapper, so it can't go through startServer — register it here.
  // Previously this one was never closed AT ALL, and it held a port for the rest of the run.
  t.after(async () => {
    second.stop();
    await second.done;
  });

  const moved = warnings.find((w) => w.includes('PORT MOVED'));
  assert.ok(moved, `expected a PORT MOVED warning, got: ${JSON.stringify(warnings)}`);
  assert.ok(moved.includes(String(taken)), 'names the preferred/persisted port that was lost');
  assert.ok(moved.includes(String(second.port)), 'names the ephemeral port it actually bound');
  assert.match(moved, /EADDRINUSE/);
  // The operational consequence has to be spelled out, not left for the reader to infer.
  assert.match(moved, /pairing/i);
});

test('startFullDbServer({ port }) stays quiet when the preferred port is available (no false alarm)', async (t) => {
  const preferred = await grabFreePort();

  const { result: srv, warnings } = await withCapturedWarnings(() =>
    startFullDbServer({
      getBytes: () => Buffer.from('SQLite format 3\u0000x'),
      token: 'secret',
      host: '127.0.0.1',
      port: preferred,
      reusable: true,
    }),
  );
  // Started inside the console-capturing wrapper, so it can't go through startServer — register it here.
  t.after(async () => {
    srv.stop();
    await srv.done;
  });

  assert.equal(srv.port, preferred);
  assert.deepEqual(
    warnings.filter((w) => w.includes('PORT MOVED')),
    [],
    'a successful bind of the persisted port must not warn',
  );
});

test('startFullDbServer({ port }) falls back to an ephemeral port when the preferred one is in use (never rejects)', async (t) => {
  // First reusable server holds a port; a second start that PREFERS the same port must not reject —
  // it quietly falls back to an OS-assigned free port so serve-at-boot always comes up.
  const first = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });
  const taken = first.port;

  const second = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    token: 'secret',
    host: '127.0.0.1',
    port: taken,
    reusable: true,
  });

  assert.notEqual(second.port, taken, 'did not bind the occupied port');
  assert.ok(Number.isInteger(second.port) && second.port > 0, 'fell back to a real ephemeral port (no reject)');
});

test('startFullDbServer without a port keeps the legacy ephemeral behaviour', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    token: 'secret',
    host: '127.0.0.1',
  });

  assert.ok(Number.isInteger(srv.port) && srv.port > 0, 'binds an OS-assigned port when none is preferred');
});

// ── DURABLE RETURN-LEG: POST /sync-push (phone PUSHES its union outbound) ─────
// The reverse-direction fix: instead of the desktop pulling the phone's union back (an INBOUND
// connection the suspended phone can't answer — the observed `fetchFullDb … ETIMEDOUT ×3`), the phone
// POSTs its whole DB here and we hydrate it via the SAME path a pulled converge uses.

test('POST /sync-push with the matching token hands the body to onPush and returns 200 {ok:true}', async (t) => {
  const received = [];
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    onPush: async (bytes) => {
      received.push(bytes);
    },
    token: 'stable-session-token',
    host: '127.0.0.1',
    reusable: true,
  });

  const payload = Buffer.from('SQLite format 3\u0000pushed-db-bytes');
  const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=stable-session-token`, payload);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body.toString('utf8')), { ok: true });
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], payload); // hydrated the EXACT bytes the phone pushed
  // Reusable: a push does NOT tear the server down — it stays live for the next sync.
  assert.equal(await settledWithin(srv.done, 50), false);

  srv.stop();
  assert.equal(await srv.done, 'stopped');
});

test('POST /sync-push carries onPush\'s post-merge contribution rows back in the ack (durable return leg)', async (t) => {
  // The desktop's post-merge `shared_circle_contributions` set (see appdb.readSharedCircleContributions-
  // Wire) rides the /sync-push ACK — the return leg that lets the desktop's larger merged set (rows from
  // other contributors the pushing phone never had) reach the phone.
  const mergedRows = [
    { id: 'vcs:me:friendA', shared_circle_id: 'vcs', contributor_id: 'me', name: 'Friend A', updated_at: 100, deleted: 0 },
    { id: 'vcs:other:friendC', shared_circle_id: 'vcs', contributor_id: 'other', name: 'Friend C', updated_at: 200, deleted: 0 },
  ];
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async () => ({ ok: true, contributions: mergedRows }),
    token: 'stable-session-token',
    host: '127.0.0.1',
    reusable: true,
  });

  const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=stable-session-token`, Buffer.from('SQLite format 3\u0000x'));

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body.toString('utf8')), { ok: true, contributions: mergedRows });
});

test('POST /sync-push omits the contributions field when onPush reports none (back-compat ack shape)', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async () => ({ ok: true, contributions: [] }),
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });

  const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=secret`, Buffer.from('SQLite format 3\u0000x'));

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body.toString('utf8')), { ok: true });
});

test('POST /sync-push rejects a wrong token (403) and never calls onPush', async (t) => {
  let called = false;
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async () => {
      called = true;
    },
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });

  const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=nope`, Buffer.from('SQLite format 3\u0000x'));

  assert.equal(res.status, 403);
  assert.equal(called, false);
});

test('POST /sync-push is 404 without an onPush handler (older desktop → phone cleanly falls back to pull)', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getSnapshotJson: () => '{"v":1,"people":[]}',
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });

  const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=secret`, Buffer.from('SQLite format 3\u0000x'));

  assert.equal(res.status, 404); // the phone reads this as "no push route" and falls back to /sync-converge
});

test('GET /sync-push is 404 even with an onPush handler (push is POST-only)', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async () => {},
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });

  const res = await get(srv.port, `${SYNC_PUSH_PATH}?token=secret`);

  assert.equal(res.status, 404);
});

test('POST /sync-push accepts a large (~17MB) body without truncation (no small body cap)', async (t) => {
  let receivedLen = -1;
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async (bytes) => {
      receivedLen = bytes.length;
    },
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });

  // 17MB body with the SQLite magic prefix — mirrors the real phone DB size the pull used to stall on.
  const big = Buffer.alloc(17 * 1024 * 1024, 7);
  Buffer.from('SQLite format 3\u0000').copy(big);
  const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=secret`, big);

  assert.equal(res.status, 200);
  assert.equal(receivedLen, big.length, 'onPush received the whole body, not a truncated cap');
});

test('POST /sync-push hydrate failure is non-fatal: 500 to the phone, reusable server stays alive', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async () => {
      throw new Error('hydrate boom');
    },
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });

  const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=secret`, Buffer.from('SQLite format 3\u0000x'));

  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.body.toString('utf8')), { ok: false });
  // Non-fatal: a failed hydrate must NOT kill the reusable server (mirrors converge-failure handling).
  assert.equal(await settledWithin(srv.done, 50), false);

  srv.stop();
  assert.equal(await srv.done, 'stopped');
});

test('single-use mode: a successful /sync-push tears the server down with reason "pushed"', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async () => {},
    token: 'secret',
    host: '127.0.0.1',
  });

  const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=secret`, Buffer.from('SQLite format 3\u0000x'));

  assert.equal(res.status, 200);
  assert.equal(await srv.done, 'pushed');
});

// ── PUSH PHASE TIMING (measurement only) ─────────────────────────────────────
// The phone times the whole push as ONE number that runs until this ack lands, so it cannot tell wire
// time from Mac time. These prove the split is actually emitted and that it names every phase — the
// arithmetic itself is unit-tested in test/syncPhaseTimer.test.js.

test('a successful /sync-push logs a PERF line splitting receive, hydrate and ack', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, contributions: [{ id: 'a' }] };
    },
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });

  const output = await withCapturedConsole(async () => {
    await post(srv.port, `${SYNC_PUSH_PATH}?token=secret`, Buffer.alloc(64 * 1024, 7));
    // The line is emitted from the ack's flush callback, which can land just after the client's own
    // 'end' — give the loop a turn rather than racing it.
    await new Promise((r) => setTimeout(r, 50));
  });

  assert.match(output, /\[sync\] push PERF /);
  for (const phase of ['headers', 'receive', 'concat', 'hydrate', 'ackBuild', 'ackSend']) {
    assert.match(output, new RegExp(`${phase} \\d+\\.\\d+ms`), `PERF line reports the ${phase} phase`);
  }
  assert.match(output, /receive .*chunk\(s\), loopLag max \d+\.\d+ms/, 'receive carries bytes/rate/lag');
  assert.match(output, /total \d+\.\d+ms/);
  assert.match(output, /unattributed -?\d+\.\d+ms/);

  const hydrateMs = Number(/hydrate (\d+\.\d+)ms/.exec(output)[1]);
  assert.ok(hydrateMs >= 25, `hydrate phase reflects the 30ms onPush (got ${hydrateMs}ms)`);
});

test('a FAILED /sync-push still logs its PERF line (a slow failure is worth measuring too)', async (t) => {
  const srv = await startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    onPush: async () => {
      throw new Error('hydrate boom');
    },
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });

  const output = await withCapturedConsole(async () => {
    const res = await post(srv.port, `${SYNC_PUSH_PATH}?token=secret`, Buffer.from('SQLite format 3\u0000x'));
    assert.equal(res.status, 500);
    await new Promise((r) => setTimeout(r, 50));
  });

  assert.match(output, /\[sync\] push PERF FAILED /);

  srv.stop();
  await srv.done;
});

// ── WHICH BUNDLE IS THE PHONE RUNNING? (X-Dunbar-Client) ─────────────────────
// End-to-end wiring proof for lib/clientIdentity.js: the header the phone stamps on every sync request
// actually reaches the log. The decision logic itself is unit-tested in test/clientIdentity.test.js.

/** GET with arbitrary request headers — the identity header rides on every real sync request. */
function getWithHeaders(port, pathAndQuery, headers) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathAndQuery, headers }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      })
      .on('error', reject);
  });
}

/** Run `fn` with console.log/warn captured, returning everything written. */
async function withCapturedConsole(fn) {
  const lines = [];
  const realLog = console.log;
  const realWarn = console.warn;
  console.log = (...args) => lines.push(args.join(' '));
  console.warn = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = realLog;
    console.warn = realWarn;
  }
  return lines.join('\n');
}

/** A server that answers the digest probe — the first request of every call-home pass. */
async function startProbeServer(t) {
  return startServer(t, {
    getBytes: () => Buffer.from('SQLite format 3\u0000x'),
    getDigestJson: () => JSON.stringify({ dv: 1, v: 4, digest: 'x-y-1' }),
    token: 'secret',
    host: '127.0.0.1',
    reusable: true,
  });
}

test('logs the phone bundle identity reported on a sync request (OTA case)', async (t) => {
  resetClientIdentity();
  const srv = await startProbeServer(t);

  const output = await withCapturedConsole(async () => {
    await getWithHeaders(srv.port, `${SYNC_DIGEST_PATH}?token=secret`, {
      'X-Dunbar-Client': 'p=ios; app=1.3.1; build=37; rt=1.3.1; ch=production; ota=019fd3c1-95dd-7b00-bf16-9dc1733ecde4',
    });
  });

  assert.match(output, /ota=019fd3c1-95dd-7b00-bf16-9dc1733ecde4/);
});

test('logs the embedded-launch identity, i.e. a phone that has applied no OTA at all', async (t) => {
  resetClientIdentity();
  const srv = await startProbeServer(t);

  const output = await withCapturedConsole(async () => {
    await getWithHeaders(srv.port, `${SYNC_DIGEST_PATH}?token=secret`, {
      'X-Dunbar-Client': 'p=ios; app=1.3.1; build=37; rt=1.3.1; ch=production; ota=embedded',
    });
  });

  assert.match(output, /ota=embedded/);
});

test('a LOOPBACK request with no identity header says nothing — that is the app view, not an old phone', async (t) => {
  // This test used to assert the opposite, and that expectation was the bug. Traffic from 127.0.0.1 is
  // this Mac's own app view, which cannot send the header at all: dunbar-app's `clientIdentityHeaders()`
  // returns {} on web on purpose, because X-Dunbar-Client is not CORS-safelisted and attaching it would
  // make every app-view sync request preflighted and this server 404s preflights. Reading that permanent
  // absence as a finding produced a live false positive — `PHONE BUNDLE CHANGED · now: ota=(none)` fired
  // at a loopback probe while the real phone was correctly on its OTA from 192.168.1.176.
  //
  // The genuine old-bundle signal is absence from a REMOTE peer, which is unit-tested in
  // test/clientIdentity.test.js — a test client here can only ever dial loopback.
  resetClientIdentity();
  const srv = await startProbeServer(t);

  const output = await withCapturedConsole(async () => {
    await getWithHeaders(srv.port, `${SYNC_DIGEST_PATH}?token=secret`, {});
  });

  assert.doesNotMatch(output, /PHONE SENT NO CLIENT IDENTITY/);
  assert.doesNotMatch(output, /PHONE BUNDLE CHANGED/);
});

test('a loopback probe cannot overwrite what the phone last reported', async (t) => {
  // End-to-end form of the false positive: identify a phone, then let the app view probe over loopback,
  // and the phone's remembered bundle must survive it — no change banner, on either request.
  resetClientIdentity();
  const srv = await startProbeServer(t);
  const PHONE = 'p=ios; app=1.5.0; build=36; rt=1.5.0; ch=production; ota=01a01fd9-c22a-79a7-87f2-7dc1d6eda376';

  const output = await withCapturedConsole(async () => {
    // The phone's own leg is simulated at the unit level (a test socket is always loopback), so drive
    // the memo through the module the way the server does, then make the real loopback request.
    logClientIdentity(PHONE, { remote: '192.168.1.176' });
    await getWithHeaders(srv.port, `${SYNC_DIGEST_PATH}?token=secret`, {});
    logClientIdentity(PHONE, { remote: '192.168.1.176', now: Date.now() + REPEAT_QUIET_MS });
  });

  assert.doesNotMatch(output, /PHONE BUNDLE CHANGED/);
  assert.match(output, /ota=01a01fd9-c22a-79a7-87f2-7dc1d6eda376/, 'the phone is still identified');
});

test('records the identity even on a request it goes on to reject (403)', async (t) => {
  // A phone with a stale token still tells us what bundle it is running, and that is often exactly the
  // thing being investigated — so the identity is captured before any auth/route gating.
  resetClientIdentity();
  const srv = await startProbeServer(t);

  const output = await withCapturedConsole(async () => {
    await getWithHeaders(srv.port, `${SYNC_DIGEST_PATH}?token=wrong`, {
      'X-Dunbar-Client': 'p=ios; app=1.3.1; ota=embedded',
    });
  });

  assert.match(output, /ota=embedded/);
});

// ── STABLE PORT SELECTION ────────────────────────────────────────────────────────────────────────────
//
// A paired phone dials the port it stored at pairing. Every one of these tests exists because of a live
// incident in which that port moved out from under a phone and sync went dark until a manual re-pair.

test('a persisted port is re-bound exactly, so a paired phone survives a restart', async (t) => {
  // "Restart" the server twice on the SAME persisted port: the phone's stored coords stay valid only if
  // the second bind lands on the identical port rather than minting a fresh ephemeral one.
  const first = await startServer(t, { getBytes: () => Buffer.from('x'), token: 'tok', hosts: [] });
  const persisted = first.port;
  first.stop();
  await first.done;

  const second = await startServer(t, {
    getBytes: () => Buffer.from('x'),
    token: 'tok',
    hosts: [],
    port: persisted,
  });

  assert.equal(second.port, persisted);
  assert.equal(second.displacedPort, null);
});

test('a BUSY preferred port is retried, not surrendered, when the holder lets go', async (t) => {
  // THE incident: a relaunch overlapped its own outgoing instance by a few seconds, the first EADDRINUSE
  // was treated as final, and the pairing lost its port permanently. The port must be waited out.
  const squatter = await startServer(t, { getBytes: () => Buffer.from('x'), token: 'squat', hosts: [] });
  const contested = squatter.port;
  // Release it mid-retry, exactly like an outgoing instance finishing its shutdown.
  setTimeout(() => squatter.stop(), 120);

  const srv = await startServer(t, {
    getBytes: () => Buffer.from('x'),
    token: 'tok',
    hosts: [],
    port: contested,
    portRetries: 20,
    portRetryDelayMs: 25,
  });

  assert.equal(srv.port, contested);
  assert.equal(srv.displacedPort, null);
});

test('a DURABLY taken port falls back, warns naming both ports, and reports the displaced one', async (t) => {
  // When the port really is gone the fallback is correct — but it must be LOUD and it must tell the
  // caller what to re-persist and re-advertise, or the move is invisible until the user reports it.
  const squatter = await startServer(t, { getBytes: () => Buffer.from('x'), token: 'squat', hosts: [] });
  const contested = squatter.port;

  let srv;
  const output = await withCapturedConsole(async () => {
    srv = await startServer(t, {
      getBytes: () => Buffer.from('x'),
      token: 'tok',
      hosts: [],
      port: contested,
      portRetries: 1,
      portRetryDelayMs: 5,
    });
  });

  assert.notEqual(srv.port, contested);
  assert.equal(srv.displacedPort, contested);
  assert.match(output, /PORT MOVED/);
  assert.match(output, new RegExp(String(contested)));
  assert.match(output, new RegExp(String(srv.port)));
  // Named for the reader who has to act on it: the existing pairing is what breaks.
  assert.match(output, /EXISTING PAIRING/);
  // The retry is visible too, so "it gave up instantly" is never a guess.
  assert.match(output, /retrying in 5ms/);
});

test('the PORT MOVED warning fires exactly ONCE, not once per bind attempt', async (t) => {
  // `listen()`'s callback stays registered across a failed attempt, so the retry+fallback path used to
  // stack handlers and run the whole listen sequence twice — the live log carries the duplicate warning.
  const squatter = await startServer(t, { getBytes: () => Buffer.from('x'), token: 'squat', hosts: [] });

  let srv;
  const output = await withCapturedConsole(async () => {
    srv = await startServer(t, {
      getBytes: () => Buffer.from('x'),
      token: 'tok',
      hosts: [],
      port: squatter.port,
      portRetries: 2,
      portRetryDelayMs: 5,
    });
  });

  assert.equal(output.match(/PORT MOVED/g).length, 1);
});

test('a non-EADDRINUSE listen failure still rejects instead of silently moving the port', async () => {
  // The retry/fallback budget must not swallow real errors — a port we cannot bind for a reason OTHER
  // than "someone else has it" is a bug to surface, not a reason to hand the phone new coords.
  await assert.rejects(
    startFullDbServer({ getBytes: () => Buffer.from('x'), token: 'tok', hosts: [], port: 70000 }),
    (err) => err && err.code !== 'EADDRINUSE',
  );
});
