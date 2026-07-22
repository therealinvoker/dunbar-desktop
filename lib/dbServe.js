'use strict';

// Phase 2 — full-DB sync, DESKTOP OUTBOUND ("Mirror to my phone").
//
// A tiny, single-use HTTP server that serves the desktop's whole database to a phone over the LAN at
// `GET /db.sqlite?token=…`. It mirrors the phone's inbound contract (same endpoint + token + the
// `mode=fulldb` deep link), so the phone's existing import screen can pull the Mac's DB the same way
// the desktop pulls the phone's. Node ships an HTTP server, so no native module is needed here (unlike
// the phone side). The server tears itself down after the first successful fetch or a timeout.

const http = require('node:http');
const crypto = require('node:crypto');
const os = require('node:os');

const FULL_DB_PATH = '/db.sqlite';
const DEFAULT_TIMEOUT_MS = 120_000;

/** First non-internal IPv4 address, so the QR/deep-link points the phone at this Mac on the LAN. */
function detectLanIPv4() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address;
    }
  }
  return null;
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

/** Build the phone deep-link: reuse the existing contract + `mode=fulldb` so the phone pulls the DB. */
function buildDeepLink({ host, port, token }) {
  const q = new URLSearchParams({ host, port: String(port), token, mode: 'fulldb' });
  return `dunbar://import?${q.toString()}`;
}

/**
 * Start a single-use LAN server serving `getBytes()` at `/db.sqlite?token=…`. Resolves once listening
 * with `{ host, port, token, deepLink, server, done, stop }`:
 *   - `deepLink` is null when no LAN address was found (surface a "connect to Wi-Fi" hint).
 *   - `done` resolves with the teardown reason ('fetched' | 'timeout' | 'stopped') so callers can
 *     update status and drop their reference.
 *   - `stop()` closes early. The server auto-closes after the first successful body write or timeout.
 */
function startFullDbServer(opts = {}) {
  const getBytes = opts.getBytes;
  if (typeof getBytes !== 'function') {
    return Promise.reject(new Error('startFullDbServer requires a getBytes() function'));
  }
  const token = opts.token || generateToken();
  const host = opts.host !== undefined ? opts.host : detectLanIPv4();
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let settleDone;
    const done = new Promise((res) => {
      settleDone = res;
    });
    let timer = null;
    const finish = (reason) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        server.close();
      } catch {
        // already closing
      }
      settleDone(reason);
    };

    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (req.method !== 'GET' || url.pathname !== FULL_DB_PATH) {
        res.writeHead(404).end();
        return;
      }
      if (url.searchParams.get('token') !== token) {
        res.writeHead(403).end();
        return;
      }
      let bytes;
      try {
        bytes = getBytes();
      } catch (err) {
        res.writeHead(500).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': bytes.length,
      });
      res.end(bytes);
      // Single-use: tear down after the body has flushed to the socket.
      res.on('finish', () => finish('fetched'));
    });

    server.on('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const port = server.address().port;
      timer = setTimeout(() => finish('timeout'), timeoutMs);
      if (timer.unref) timer.unref();
      resolve({
        host,
        port,
        token,
        deepLink: host ? buildDeepLink({ host, port, token }) : null,
        server,
        done,
        stop: () => finish('stopped'),
      });
    });
  });
}

module.exports = {
  FULL_DB_PATH,
  DEFAULT_TIMEOUT_MS,
  detectLanIPv4,
  generateToken,
  buildDeepLink,
  startFullDbServer,
};
