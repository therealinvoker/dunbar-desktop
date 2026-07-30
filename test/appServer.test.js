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

test('startAppServer(dir) with no options binds and serves index.html', async () => {
  const root = tempRoot();
  const { server, port, url } = await startAppServer(root);

  assert.ok(Number.isInteger(port) && port > 0, 'resolves a real bound port');
  assert.strictEqual(url, `http://127.0.0.1:${port}/`);
  const res = await get(port, '/');

  assert.strictEqual(res.status, 200);
  assert.match(res.body, /hello/);

  await closeServer(server);
});

test('startAppServer(dir, { preferredPort }) binds exactly the preferred port when free', async () => {
  const root = tempRoot();
  // Grab a currently-free port, release it, then ask the app server to reuse it.
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const freePort = probe.address().port;
  await closeServer(probe);

  const { server, port } = await startAppServer(root, { preferredPort: freePort });

  assert.strictEqual(port, freePort, 'binds the exact preferred port');
  const res = await get(port, '/');
  assert.strictEqual(res.status, 200);

  await closeServer(server);
});

test('startAppServer falls back to a working port when the preferred port is taken', async () => {
  const root = tempRoot();
  // Occupy a port with a first server, then request that same port again.
  const first = await startAppServer(root);
  const taken = first.port;

  const second = await startAppServer(root, { preferredPort: taken });

  assert.notStrictEqual(second.port, taken, 'did not bind the occupied port');
  assert.ok(Number.isInteger(second.port) && second.port > 0, 'fell back to a real port (no reject)');
  const res = await get(second.port, '/');
  assert.strictEqual(res.status, 200, 'the fallback server actually serves');

  await closeServer(second.server);
  await closeServer(first.server);
});
