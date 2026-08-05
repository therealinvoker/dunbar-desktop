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

/**
 * Non-destructive "Sync devices" JSON snapshot endpoint. The peer serves its whole DB as JSON here;
 * we pull it, hand it to the app-view, and the app unions it with this Mac's DB. Kept in sync with
 * dunbar-app's full-db-wire `SYNC_SNAPSHOT_PATH`.
 */
const SYNC_SNAPSHOT_PATH = '/sync-snapshot.json';

/**
 * Small dedicated endpoint the phone serves ALONGSIDE `/db.sqlite` (same host/port/token/QR), giving
 * just the `suppressed_identities` list as JSON. Lets the desktop honour the phone's "permanently
 * deleted" contacts WITHOUT mirroring the whole database. Kept in sync with dunbar-app's full-db-wire.
 */
const SUPPRESSED_PATH = '/suppressed.json';

/**
 * How long to wait for the phone before giving up (ms). This is a SOCKET-INACTIVITY timeout (it resets
 * on every chunk received), so a slow-but-alive multi-MB transfer isn't killed — only a genuinely dead
 * connection trips it. Whole-DB transfers are larger than a CSV, so it's generous.
 */
const DEFAULT_TIMEOUT_MS = 60_000;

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

/** Build the suppressed-identity list URL from the handoff params. */
function buildSuppressedUrl({ host, port, token }) {
  if (!host || !port || !token) throw new Error('Missing host, port, or token.');
  return `http://${host}:${port}${SUPPRESSED_PATH}?token=${encodeURIComponent(token)}`;
}

/** Build the JSON sync-snapshot URL from the handoff params. */
function buildSyncSnapshotUrl({ host, port, token }) {
  if (!host || !port || !token) throw new Error('Missing host, port, or token.');
  return `http://${host}:${port}${SYNC_SNAPSHOT_PATH}?token=${encodeURIComponent(token)}`;
}

/** Path the merger hits on the peer to close the loop (kept in sync with dunbar-app's full-db-wire). */
const SYNC_CONVERGE_PATH = '/sync-converge';

/**
 * Build the `/sync-converge` URL the merger calls on the PEER: authed by the peer's token, carrying
 * the merger's own coords (`host`/`port`/`ctoken`) so the peer can pull the union back. Mirrors
 * dunbar-app's `buildConvergeUrl`.
 */
function buildConvergeUrl(peer, merger) {
  const q = new URLSearchParams({
    token: String(peer.token),
    host: String(merger.host),
    port: String(merger.port),
    ctoken: String(merger.token),
  });
  return `http://${peer.host}:${peer.port}${SYNC_CONVERGE_PATH}?${q.toString()}`;
}

/**
 * Return-leg path for the PULL-BASED converge (as opposed to `SYNC_PUSH_PATH`, which is the phone's OWN
 * outbound push into `dbServe.js`). Kept byte-for-byte in sync with dunbar-app's full-db-wire
 * `SYNC_CONVERGE_CONTRIB_PATH`.
 */
const SYNC_CONVERGE_CONTRIB_PATH = '/sync-converge-contributions';

/** Build the URL to POST the merged `shared_circle_contributions` rows back to the phone we just pulled from. */
function buildConvergeContributionsUrl({ host, port, token }) {
  if (!host || !port || !token) throw new Error('Missing host, port, or token.');
  return `http://${host}:${port}${SYNC_CONVERGE_CONTRIB_PATH}?token=${encodeURIComponent(token)}`;
}

/**
 * Ask the PEER to converge: after THIS Mac merged + applied the union (and is now serving it), GET the
 * peer's `/sync-converge` handing back our coords so it pulls the union. Resolves true on a 2xx ack,
 * false otherwise; never throws, so a convergence hiccup can't undo the already-applied local result.
 *
 * @param {{host:string,port:string|number,token:string}} peer   the device to ask (the QR/link shower)
 * @param {{host:string,port:string|number,token:string}} merger this Mac's own serve coords
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
function requestPeerConverge(peer, merger, timeoutMs = 15_000) {
  const url = buildConvergeUrl(peer, merger);
  return new Promise((resolve) => {
    const req = http.get(url, { headers: { Accept: 'application/json' } }, (res) => {
      const ok = (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300;
      // Log a non-2xx ack: the merge already applied locally, but the peer wasn't told to converge,
      // so surface it rather than letting a half-converged sync vanish silently.
      if (!ok) console.warn('[sync] peer converge returned non-OK', res.statusCode);
      res.resume();
      res.on('end', () => resolve(ok));
    });
    // Still resolve(false) (never throw — a converge hiccup must not undo the applied union), but log
    // the failure so it's diagnosable instead of invisible.
    req.on('error', (err) => {
      console.warn('[sync] peer converge request failed', err && err.message);
      resolve(false);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      console.warn('[sync] peer converge request timed out');
      resolve(false);
    });
  });
}

/**
 * PULL-BASED converge RETURN-LEG: after this Mac PULLED + hydrated the phone's `/db.sqlite` (a
 * `/sync-converge` hit → {@link fetchFullDb} → `appdb.hydrateFromBytes`), `shared_circle_contributions`
 * gets a proper row-level last-writer-wins merge on THIS Mac's SQLite side — but that merged, larger
 * set has no way back down to the phone: unlike the durable `/sync-push` transport (which returns the
 * merged rows in the SAME HTTP round-trip's ack), a pull is a one-way GET with no response body for us
 * to piggyback on. This POSTs the merged rows to the SAME phone LAN server instance we just pulled from
 * (`POST /sync-converge-contributions?token=…`, a `{contributions:[...]}` JSON body), so the phone
 * applies them with the same row-level LWW union its `/sync-push` ack uses (see dunbar-app's
 * `applyIncomingSharedContributions` + `parseConvergeContributionsBody`). Resolves true on a 2xx ack,
 * false otherwise; NEVER throws — a hiccup on this leg must not undo the converge that already
 * succeeded locally on this Mac.
 *
 * @param {{host:string,port:string|number,token:string}} peer the phone we pulled the union from
 * @param {Array<Record<string, unknown>>} rows the merged shared_circle_contributions rows to hand back
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
function pushConvergeContributions(peer, rows, timeoutMs = 15_000) {
  if (!Array.isArray(rows) || rows.length === 0) return Promise.resolve(true);
  let url;
  try {
    url = buildConvergeContributionsUrl(peer);
  } catch (err) {
    console.warn('[sync] converge contributions: bad peer coords', err && err.message);
    return Promise.resolve(false);
  }
  const body = Buffer.from(JSON.stringify({ contributions: rows }), 'utf8');
  return new Promise((resolve) => {
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
      },
      (res) => {
        const ok = (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300;
        if (ok) {
          console.log(
            `[sync] converge contributions → ${peer.host}:${peer.port} OK (${res.statusCode}) · ${rows.length} row(s)`,
          );
        } else {
          console.warn('[sync] converge contributions returned non-OK', res.statusCode);
        }
        res.resume();
        res.on('end', () => resolve(ok));
      },
    );
    req.on('error', (err) => {
      console.warn('[sync] converge contributions request failed', err && err.message);
      resolve(false);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      console.warn('[sync] converge contributions request timed out');
      resolve(false);
    });
    req.end(body);
  });
}

/**
 * Parse a `/suppressed.json` body (JSON text) into normalized rows, tolerant of a bare array root or a
 * `{ suppressed: [...] }` envelope, skipping any malformed entry. Never throws — a bad body yields an
 * empty list. Mirrors dunbar-app's `parseSuppressedIdentities`.
 *
 * @param {string} text
 * @returns {Array<{ key:string, kind:string, createdAt:number }>}
 */
function parseSuppressedPayload(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(json)
    ? json
    : Array.isArray(json && json.suppressed)
      ? json.suppressed
      : [];
  const out = [];
  for (const entry of list) {
    const key = entry && entry.key;
    const kind = entry && entry.kind;
    if (typeof key !== 'string' || key === '' || typeof kind !== 'string' || kind === '') continue;
    const rawCreated = entry && entry.createdAt;
    const createdAt = typeof rawCreated === 'number' && Number.isFinite(rawCreated) ? rawCreated : 0;
    out.push({ key, kind, createdAt });
  }
  return out;
}

/**
 * Fetch the phone's `suppressed_identities` list over the LAN (the SMALL deleted-identity list, not
 * the whole DB). Rejects with readable messages the overlay shows verbatim; a malformed body resolves
 * to an empty list rather than throwing. Uses the SAME host/port/token as the full-DB link.
 *
 * @param {{ host:string, port:string, token:string, timeoutMs?:number }} params
 * @returns {Promise<Array<{ key:string, kind:string, createdAt:number }>>}
 */
function fetchSuppressedIdentities({ host, port, token, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const url = buildSuppressedUrl({ host, port, token });
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Accept: 'application/json' } }, (res) => {
      const status = res.statusCode || 0;
      if (status === 403) {
        res.resume();
        reject(new Error('That link expired or was already used — re-open the QR on your phone.'));
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        reject(new Error(`Your phone responded ${status} — re-open the Pair devices screen and try again.`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(parseSuppressedPayload(Buffer.concat(chunks).toString('utf8'))));
    });
    req.on('error', () => {
      reject(
        new Error(
          "Couldn't reach your phone — make sure both devices are on the same Wi-Fi and the Pair devices screen is open.",
        ),
      );
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error('Timed out fetching the deleted-contacts list from your phone. Try again.'));
    });
  });
}

/**
 * Recommended number of whole-transfer attempts (and the pause between them) for a resilient pull. iOS
 * routinely suspends/throttles the phone's LAN server mid-transfer (a screen-off / backgrounding event
 * drops the socket partway), so a single 17 MB pull can stall at, say, 12/17 MB and trip the inactivity
 * timeout even though both devices are fine. Because the phone serves a CONSISTENT, per-request snapshot
 * (VACUUM INTO), simply RE-PULLING from byte 0 on a transient/stall failure recovers cleanly — no partial
 * state to reconcile. Callers that want resilience pass `attempts: DEFAULT_FETCH_ATTEMPTS` (the converge
 * pull does); `fetchFullDb` itself defaults to a SINGLE attempt so an explicit one-shot caller is
 * unchanged.
 */
const DEFAULT_FETCH_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1500;

/**
 * Build a transfer error tagged with whether a RE-PULL could plausibly recover it. `retryable` is true
 * for a stall / premature close / socket error / inactivity timeout (transient — the next pull may
 * succeed), and false for a definitive answer (403 expired token, a non-2xx HTTP status, or a body that
 * isn't a SQLite database at all — re-pulling can't fix those). `fetchFullDb` uses the flag to decide
 * whether to retry; the message is still the user-facing copy the overlay shows verbatim.
 */
function transferError(message, { retryable = false, code } = {}) {
  const err = new Error(message);
  err.retryable = retryable;
  if (code) err.code = code;
  return err;
}

/**
 * ONE attempt to fetch the phone's whole dunbar.db over the LAN and return it as a Buffer. Validates the
 * SQLite magic header so a truncated/error response can't be adopted as a database. Rejects with a
 * {@link transferError} whose `retryable` flag tells {@link fetchFullDb} whether to re-pull.
 *
 * `onProgress(received, total)` is invoked as bytes arrive (once per chunk) so a caller can surface a
 * visible transfer indicator; `total` is the Content-Length (0 when the phone didn't send one, i.e.
 * an indeterminate transfer). It's best-effort — a throwing callback is swallowed so a UI hiccup can
 * never abort the download.
 *
 * @param {{ host:string, port:string, token:string, timeoutMs?:number, onProgress?:(received:number,total:number)=>void }} params
 * @returns {Promise<Buffer>}
 */
function fetchFullDbOnce({ host, port, token, timeoutMs = DEFAULT_TIMEOUT_MS, onProgress }) {
  const url = buildDbUrl({ host, port, token });
  return new Promise((resolve, reject) => {
    // Single-settle guard so 'end'/'aborted'/'close'/'error'/'timeout' can't double-settle — and, more
    // importantly, so a PREMATURE close (the phone tore the socket down mid-body) rejects LOUDLY instead
    // of leaving this promise pending forever (the "hangs after fetchFullDb with no error" symptom).
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    console.log(`[sync] fetchFullDb GET ${host}:${port}${FULL_DB_PATH} (inactivity timeout ${timeoutMs}ms)`);
    const req = http.get(url, { headers: { Accept: 'application/octet-stream' } }, (res) => {
      const status = res.statusCode || 0;
      const expected = Number(res.headers['content-length'] || 0);
      console.log(`[sync] fetchFullDb response ${status}; content-length=${expected || 'unknown'}`);
      if (status === 403) {
        res.resume();
        // Definitive: the token was refused. A re-pull with the same token can't help.
        done(reject, transferError('That link expired or was already used — re-open the QR on your phone.'));
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        // Definitive HTTP answer from the phone — don't hammer it with re-pulls.
        done(reject, transferError(`Your phone responded ${status} — re-open the Pair devices screen and try again.`));
        return;
      }
      const chunks = [];
      let received = 0;
      let nextLogAt = 512 * 1024;
      res.on('data', (c) => {
        chunks.push(c);
        received += c.length;
        // Heartbeat so a slow-but-alive transfer is visibly progressing (vs. a dead one).
        if (received >= nextLogAt) {
          console.log(`[sync] fetchFullDb receiving… ${received}${expected ? '/' + expected : ''} bytes`);
          nextLogAt += 512 * 1024;
        }
        // Surface byte progress to the caller (which throttles + forwards it to the UI). Best-effort:
        // a throwing UI callback must never tear down the transfer.
        if (typeof onProgress === 'function') {
          try {
            onProgress(received, expected);
          } catch {
            // ignore — progress reporting is decorative, the download is the source of truth
          }
        }
      });
      // The peer closed the connection before delivering the whole body. Node emits 'aborted' — surface
      // it (this is exactly what an un-flushed/destroyed phone socket looked like) instead of hanging.
      // RETRYABLE: an iOS-suspended socket mid-transfer is the classic transient stall.
      res.on('aborted', () => {
        done(
          reject,
          transferError(
            `Transfer aborted after ${received}/${expected || '?'} bytes — keep the phone's Pair devices screen open until the Mac finishes.`,
            { retryable: true, code: 'ETRANSFERABORTED' },
          ),
        );
      });
      res.on('end', () => {
        if (expected && received < expected) {
          // A short body is a stall/truncation — a fresh pull may deliver the whole snapshot. RETRYABLE.
          done(
            reject,
            transferError(`Truncated database from your phone (${received}/${expected} bytes). Try again.`, {
              retryable: true,
              code: 'ETRUNCATED',
            }),
          );
          return;
        }
        const bytes = Buffer.concat(chunks);
        if (bytes.length < 16 || !bytes.subarray(0, 16).equals(SQLITE_HEADER)) {
          // Definitive: we got a complete body that isn't a database — re-pulling yields the same thing.
          done(reject, transferError("That wasn't a SQLite database — is full-DB sync enabled on your phone?"));
          return;
        }
        console.log(`[sync] fetchFullDb complete: ${bytes.length} bytes`);
        done(resolve, bytes);
      });
      // Safety net: if the response stream closes without 'end' or 'aborted' having settled us, fail
      // rather than hang. (Guarded by `settled`, so a normal close after 'end' is a no-op.) RETRYABLE.
      res.on('close', () => {
        done(
          reject,
          transferError(
            `Connection to your phone closed after ${received}/${expected || '?'} bytes before the database finished.`,
            { retryable: true, code: 'ECLOSED' },
          ),
        );
      });
    });
    req.on('error', (err) => {
      // A socket-level error (ETIMEDOUT/ECONNRESET/ECONNREFUSED/…) is transient — RETRYABLE.
      done(
        reject,
        transferError(
          `Couldn't reach your phone — make sure both devices are on the same Wi-Fi and the Pair devices screen is open. (${(err && err.code) || (err && err.message) || 'network error'})`,
          { retryable: true, code: (err && err.code) || 'ENETWORK' },
        ),
      );
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      // The inactivity timeout tripped — the transfer stalled. RETRYABLE (this is the exact converge
      // symptom: bytes stopped arriving at ~12/17 MB and the socket idled out).
      done(reject, transferError('Timed out fetching the database from your phone. Try again.', { retryable: true, code: 'ETIMEDOUT' }));
    });
  });
}

/**
 * Fetch the phone's whole dunbar.db over the LAN, RE-PULLING on a transient stall so an iOS-throttled
 * transfer isn't fatal. Each attempt is a full, fresh pull ({@link fetchFullDbOnce}) — safe because the
 * phone serves a consistent per-request snapshot, so nothing partial has to be reconciled. Only
 * `retryable` failures (stall / premature close / socket error / inactivity timeout) are retried; a
 * definitive answer (403 / non-2xx / non-SQLite body) rejects immediately. Preserves the readable,
 * overlay-facing error message of the LAST attempt.
 *
 * @param {{ host:string, port:string, token:string, timeoutMs?:number, attempts?:number, retryDelayMs?:number, onProgress?:(received:number,total:number)=>void }} params
 * @returns {Promise<Buffer>}
 */
async function fetchFullDb(params) {
  const attempts = Math.max(1, Number(params && params.attempts) || 1);
  const retryDelayMs =
    params && params.retryDelayMs != null ? Number(params.retryDelayMs) : DEFAULT_RETRY_DELAY_MS;
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetchFullDbOnce(params);
    } catch (err) {
      lastErr = err;
      // Stop immediately on a definitive failure, or once we've exhausted the attempts.
      if (!err || !err.retryable || attempt >= attempts) throw err;
      console.warn(
        `[sync] fetchFullDb attempt ${attempt}/${attempts} failed (${(err && err.code) || (err && err.message) || 'error'}); re-pulling in ${retryDelayMs}ms`,
      );
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
  // Unreachable (the loop either returns or throws), but keep the contract explicit.
  throw lastErr;
}

/**
 * Fetch the peer's JSON sync snapshot over the LAN (`GET /sync-snapshot.json?token=…`) and return the
 * raw JSON TEXT. The desktop hands this text straight to the app-view, which parses + unions it with
 * the SAME `sync-devices.ts` code the phone uses (never re-implemented in Node). Rejects with readable
 * messages the overlay shows verbatim; validates the body is JSON before returning.
 *
 * @param {{ host:string, port:string, token:string, timeoutMs?:number }} params
 * @returns {Promise<string>} the snapshot JSON text
 */
function fetchSyncSnapshot({ host, port, token, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const url = buildSyncSnapshotUrl({ host, port, token });
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Accept: 'application/json' } }, (res) => {
      const status = res.statusCode || 0;
      if (status === 403) {
        res.resume();
        reject(new Error('That link expired or was already used — re-open the Pair devices screen on your phone.'));
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        reject(new Error(`Your phone responded ${status} — re-open the Pair devices screen and try again.`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          JSON.parse(text);
        } catch {
          reject(new Error("That wasn't a Dunbar sync snapshot — is Pair devices open on your phone?"));
          return;
        }
        resolve(text);
      });
    });
    req.on('error', () => {
      reject(
        new Error(
          "Couldn't reach your phone — make sure both devices are on the same Wi-Fi and the Pair devices screen is open.",
        ),
      );
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error('Timed out fetching the snapshot from your phone. Try again.'));
    });
  });
}

module.exports = {
  FULL_DB_PATH,
  SUPPRESSED_PATH,
  SYNC_SNAPSHOT_PATH,
  SYNC_CONVERGE_PATH,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_FETCH_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
  parseHandoffLink,
  buildDbUrl,
  fetchFullDb,
  fetchFullDbOnce,
  buildSuppressedUrl,
  parseSuppressedPayload,
  fetchSuppressedIdentities,
  buildSyncSnapshotUrl,
  fetchSyncSnapshot,
  buildConvergeUrl,
  requestPeerConverge,
  SYNC_CONVERGE_CONTRIB_PATH,
  buildConvergeContributionsUrl,
  pushConvergeContributions,
};
