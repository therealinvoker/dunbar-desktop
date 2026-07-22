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
 */
function startAppServer(rootDir) {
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
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, url: `http://127.0.0.1:${port}/` });
    });
  });
}

module.exports = { startAppServer };
