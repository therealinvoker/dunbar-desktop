'use strict';

// Phase 2 — full-DB sync CLIENT (desktop side).
//
// The phone runs a single-use LAN server (see dunbar-app's db-handoff module + the native server
// note) that serves a CONSISTENT snapshot of its whole dunbar.db at:
//     GET http://<host>:<port>/db.sqlite?token=<TOKEN>
// This module parses the QR/deep-link the phone shows, fetches those bytes over the LAN, and returns
// them as a Buffer. The main process then hands them to appdb.hydrateFromBytes(). This is the mirror
// image of the existing message-CSV path (there the Mac serves and the phone fetches); here the phone
// serves and the desktop fetches. Distinct endpoint (`/db.sqlite`) + `mode=fulldb` flag keep the old
// CSV import path working unchanged.

const http = require('node:http');

/** Distinct full-DB endpoint — separate from the message-CSV `/messages.csv` path. */
const FULL_DB_PATH = '/db.sqlite';

/** How long to wait for the phone before giving up (ms). Whole-DB transfers are larger than a CSV. */
const DEFAULT_TIMEOUT_MS = 30_000;

const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'latin1');

/**
 * Parse a `dunbar://import?host=…&port=…&token=…&mode=fulldb` deep link (the QR payload) into its
 * parts. Tolerant of a bare `host:port` too. Returns `mode` so the caller can tell a full-DB-capable
 * phone from an old message-CSV-only one.
 *
 * @param {string} link
 * @returns {{ host:string, port:string, token:string, mode:string|null }}
 */
function parseHandoffLink(link) {
  if (typeof link !== 'string' || link.trim() === '') {
    throw new Error('Paste the dunbar:// link from your phone.');
  }
  const trimmed = link.trim();
  // Accept dunbar://import?… , http://host:port/… , or a bare host:port.
  let params;
  let host = '';
  let port = '';
  try {
    if (trimmed.includes('?')) {
      const query = trimmed.slice(trimmed.indexOf('?') + 1);
      params = new URLSearchParams(query);
      host = params.get('host') || '';
      port = params.get('port') || '';
    } else {
      params = new URLSearchParams();
    }
  } catch {
    params = new URLSearchParams();
  }
  // Fallback: pull host:port out of a URL authority if the query didn't carry them.
  if ((!host || !port) && /^[a-z]+:\/\//i.test(trimmed)) {
    const m = trimmed.match(/^[a-z]+:\/\/([^/?#]+)/i);
    if (m) {
      const [h, p] = m[1].split(':');
      host = host || h || '';
      port = port || p || '';
    }
  }
  const token = params.get('token') || '';
  const mode = params.get('mode');
  if (!host || !port || !token) {
    throw new Error('That link is missing host, port, or token — re-open the QR on your phone.');
  }
  return { host, port, token, mode };
}

/** Build the full-DB URL from the handoff params. */
function buildDbUrl({ host, port, token }) {
  if (!host || !port || !token) throw new Error('Missing host, port, or token.');
  return `http://${host}:${port}${FULL_DB_PATH}?token=${encodeURIComponent(token)}`;
}

/**
 * Fetch the phone's whole dunbar.db over the LAN and return it as a Buffer. Validates the SQLite
 * magic header so a truncated/error response can't be adopted as a database. Rejects with readable
 * messages the overlay shows verbatim.
 *
 * @param {{ host:string, port:string, token:string, timeoutMs?:number }} params
 * @returns {Promise<Buffer>}
 */
function fetchFullDb({ host, port, token, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const url = buildDbUrl({ host, port, token });
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Accept: 'application/octet-stream' } }, (res) => {
      const status = res.statusCode || 0;
      if (status === 403) {
        res.resume();
        reject(new Error('That link expired or was already used — re-open the QR on your phone.'));
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        reject(new Error(`Your phone responded ${status} — re-open the sync screen and try again.`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        if (bytes.length < 16 || !bytes.subarray(0, 16).equals(SQLITE_HEADER)) {
          reject(new Error("That wasn't a SQLite database — is full-DB sync enabled on your phone?"));
          return;
        }
        resolve(bytes);
      });
    });
    req.on('error', () => {
      reject(
        new Error(
          "Couldn't reach your phone — make sure both devices are on the same Wi-Fi and the sync screen is open.",
        ),
      );
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error('Timed out fetching the database from your phone. Try again.'));
    });
  });
}

module.exports = { FULL_DB_PATH, DEFAULT_TIMEOUT_MS, parseHandoffLink, buildDbUrl, fetchFullDb };
