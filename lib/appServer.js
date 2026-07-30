'use strict';

// Tiny localhost static server for the Expo Web export (dunbar-app/dist). We serve over http rather
// than file:// because the export uses absolute asset paths (/_expo/..., /assets/...) and client-side
// (expo-router) routing, both of which misbehave under file://. Bound to 127.0.0.1 on a free port.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function send(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type || 'text/plain; charset=utf-8' });
  res.end(body);
}

/**
 * Start serving `rootDir`. Resolves with `{ server, port, url }`. Resolution order for a request:
 *   1. exact file, 2. `<path>.html` (per-route export), 3. `index.html` (SPA fallback).
 *
 * `options.preferredPort` (positive integer) is tried first so the app view keeps a STABLE origin
 * across launches — localStorage is origin-scoped, so a shifting port would orphan saved state. If
 * that port is already taken (EADDRINUSE) we quietly fall back to an OS-assigned free port (0); any
 * other listen error still rejects. `port`/`url` always reflect the ACTUAL bound port.
 */
function startAppServer(rootDir, options = {}) {
  const preferredPort =
    Number.isInteger(options.preferredPort) && options.preferredPort > 0 ? options.preferredPort : null;
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
        // Prevent path traversal: resolve within rootDir only.
        const rel = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
        let filePath = path.join(rootDir, rel);
        if (!filePath.startsWith(rootDir)) return send(res, 403, 'forbidden');

        const candidates = [];
        if (urlPath === '/' ) {
          candidates.push(path.join(rootDir, 'index.html'));
        } else {
          candidates.push(filePath);
          if (!path.extname(filePath)) candidates.push(`${filePath}.html`);
          candidates.push(path.join(rootDir, 'index.html'));
        }

        for (const candidate of candidates) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const ext = path.extname(candidate).toLowerCase();
            return send(res, 200, fs.readFileSync(candidate), MIME[ext] || 'application/octet-stream');
          }
        }
        return send(res, 404, 'not found');
      } catch (err) {
        return send(res, 500, String(err && err.message ? err.message : err));
      }
    });
    const onListening = () => {
      const { port } = server.address();
      resolve({ server, port, url: `http://127.0.0.1:${port}/` });
    };

    // Fall back to an OS-assigned free port only when the preferred port is taken; other errors reject.
    const onError = (err) => {
      if (preferredPort && err && err.code === 'EADDRINUSE') {
        server.removeListener('error', onError);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', onListening);
        return;
      }
      reject(err);
    };

    server.on('error', onError);
    server.listen(preferredPort || 0, '127.0.0.1', onListening);
  });
}

module.exports = { startAppServer };
