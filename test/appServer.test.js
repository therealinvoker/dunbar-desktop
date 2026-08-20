'use strict';

// The loopback static server for the Expo Web export. We care about three things here: it serves
// index.html, it honours a preferred port (so the app-view origin stays STABLE across launches and
// localStorage survives), and it falls back to a free port instead of rejecting when the preferred
// port is taken. No Electron involved — plain http against a temp dir.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startAppServer } = require('../lib/appServer');

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-appserver-test-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>root</title>hello');
  return dir;
}

/** GET a path off a running server and resolve `{ status, body }`. */
function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

// A listening server keeps the event loop alive, so a close written AFTER the assertions is never
// reached when one fails — and the suite hangs instead of reporting red. `t.after` runs either way.

/** Start an app server with its close already registered. Same arguments as startAppServer. */
async function startServer(t, dir, opts) {
  const started = await startAppServer(dir, opts);
  t.after(() => closeServer(started.server));
  return started;
}

test('startAppServer(dir) with no options binds and serves index.html', async (t) => {
  const root = tempRoot();
  const { port, url } = await startServer(t, root);

  assert.ok(Number.isInteger(port) && port > 0, 'resolves a real bound port');
  assert.strictEqual(url, `http://127.0.0.1:${port}/`);
  const res = await get(port, '/');

  assert.strictEqual(res.status, 200);
  assert.match(res.body, /hello/);
});

test('startAppServer(dir, { preferredPort }) binds exactly the preferred port when free', async (t) => {
  const root = tempRoot();
  // Grab a currently-free port, release it, then ask the app server to reuse it.
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const freePort = probe.address().port;
  await closeServer(probe);

  const { port } = await startServer(t, root, { preferredPort: freePort });

  assert.strictEqual(port, freePort, 'binds the exact preferred port');
  const res = await get(port, '/');
  assert.strictEqual(res.status, 200);
});

test('startAppServer falls back to a working port when the preferred port is taken', async (t) => {
  const root = tempRoot();
  // Occupy a port with a first server, then request that same port again.
  const first = await startServer(t, root);
  const taken = first.port;

  const second = await startServer(t, root, { preferredPort: taken });

  assert.notStrictEqual(second.port, taken, 'did not bind the occupied port');
  assert.ok(Number.isInteger(second.port) && second.port > 0, 'fell back to a real port (no reject)');
  const res = await get(second.port, '/');
  assert.strictEqual(res.status, 200, 'the fallback server actually serves');
});
