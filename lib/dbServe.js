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

const { logClientIdentity, logSyncDebug } = require('./clientIdentity');
const { nowMs, formatMs, formatRate, createPhaseRecorder, createLoopLagProbe } = require('./syncPhaseTimer');

/** Header the phone stamps on every sync request. Mirrors dunbar-app's `client-identity.ts`. */
const CLIENT_IDENTITY_HEADER = 'x-dunbar-client';

/**
 * Header carrying the phone's debug-gated `userDataVersion` diagnostic (dunbar-app/src/lib/
 * sync-debug-header.ts). Node lower-cases incoming header names, hence the case here. Present only in a
 * build made with the DUNBAR_DEBUG flag, so its ABSENCE is not a bundle-age signal and is logged silently.
 */
const SYNC_DEBUG_HEADER = 'x-dunbar-sync-debug';

/** Truncate a token for logs so the full secret never lands in a terminal/log capture. */
function tokenTag(t) {
  return typeof t === 'string' && t.length >= 8 ? `${t.slice(0, 4)}…${t.slice(-2)}` : '(none)';
}

const FULL_DB_PATH = '/db.sqlite';
// Non-destructive "Sync devices": the JSON snapshot endpoint both devices expose. A peer pulls this,
// unions it with its own DB, resolves circle conflicts, and applies the result. Kept byte-for-byte in
// sync with dunbar-app's full-db-wire `SYNC_SNAPSHOT_PATH` and the payload sync-devices.ts produces.
const SYNC_SNAPSHOT_PATH = '/sync-snapshot.json';
// Closed-loop trigger: after a peer pulls this Mac's snapshot, merges, and resolves circle conflicts,
// it calls `GET /sync-converge?token=…&host=&port=&ctoken=` here, handing back its OWN coords so this
// Mac can pull the peer's union and converge too. Kept in sync with dunbar-app's full-db-wire.
const SYNC_CONVERGE_PATH = '/sync-converge';
// Durable converge RETURN-LEG: instead of us pulling the phone's union back (a fresh INBOUND connection
// the phone's app may be too suspended to answer — the observed `fetchFullDb … ETIMEDOUT ×3`), the phone
// PUSHES its whole DB to us with `POST /sync-push?token=…`, an OUTBOUND transfer that completes while its
// app is still foreground-active. We hydrate the posted bytes through the SAME path a pulled converge
// uses. Guarded by the SAME one-time token. Kept in sync with dunbar-app's full-db-wire `SYNC_PUSH_PATH`.
const SYNC_PUSH_PATH = '/sync-push';
// UNCHANGED-SYNC PROBE. A tiny metadata endpoint answering "what is the digest of the snapshot you would
// serve right now?" (`{dv,v,digest}`; `digest: null` = "I'd have to serialize to know"). The phone calls
// home on every foreground and, when nothing moved, already discards the whole ~17.7MB body after
// digesting it — this lets it learn the digest FIRST and skip the transfer entirely. Answered from a
// cache invalidated by any database write (see appdb's snapshotStateStamp), so it never costs a serialize.
// A desktop predating this route simply 404s and the phone falls back to the full fetch, which is the
// only reason the fallback has to stay cheap. Kept in sync with dunbar-app's full-db-wire
// `SYNC_DIGEST_PATH`.
const SYNC_DIGEST_PATH = '/sync-digest.json';
const DEFAULT_TIMEOUT_MS = 120_000;
// Sync-devices RETURN-HOP window. In the phone-scans-desktop flow the phone PULLS our snapshot, then
// goes off to union it and — crucially — lets the USER resolve circle conflicts (the summary ▸
// structure ▸ per-person screens) BEFORE it calls back `/sync-converge`. That human step routinely
// outlasts the 120s single-fetch timeout, and because the timer was armed once at `listen()` and
// never re-armed, the server silently timed out mid-resolution: the phone's `/sync-converge` then hit
// a dead port, so a conflict-resolved sync never reached the desktop (while a no-conflict sync, which
// converges within seconds, worked). Once we've served the snapshot in sync-devices mode we therefore
// RE-ARM the idle timer to this generous window so the return hop survives a slow resolution. Bounded:
// the converge itself tears the server down ('converged'), and both `sync-devices-stop` (overlay
// close) and the next `sync-devices-serve` close any lingering server.
const SYNC_CONVERGE_TIMEOUT_MS = 10 * 60_000;

// PREFERRED-PORT RETRY BUDGET. Losing the persisted port costs a paired phone its fast path (and, when
// mDNS doesn't resolve, the whole sync until the user re-pairs), so an EADDRINUSE is worth waiting out
// rather than answering instantly with a fresh port. Nearly every real EADDRINUSE here is Dunbar's own
// previous instance still holding the socket during a restart, which clears in well under a second;
// these defaults spend ~1.5s before conceding, which is invisible at launch and comfortably covers it.
const PREFERRED_PORT_RETRIES = 5;
const PREFERRED_PORT_RETRY_DELAY_MS = 300;

// Interface NAME prefixes we must never advertise: VPN tunnels (`utun`/`ipsec`/`ppp`/`tun`/`tap`),
// Apple Wireless Direct Link + link-local helpers (`awdl`/`llw`), and container/VM bridges
// (`bridge`/`vnic`/`docker`/`vboxnet`). Their IPv4s are routable only on the Mac itself (or a private
// container net), so a phone on the real Wi-Fi can't reach them — the root cause of the
// "Couldn't reach the other device" failure when `detectLanIPv4()` happened to pick one of these FIRST.
const EXCLUDED_IFACE_PREFIXES = [
  'utun',
  'ipsec',
  'ppp',
  'tun',
  'tap',
  'awdl',
  'llw',
  'bridge',
  'vnic',
  'docker',
  'vboxnet',
];

/** True when an interface NAME matches a known virtual/VPN/container adapter we must skip. */
function isExcludedInterfaceName(name) {
  const lower = String(name).toLowerCase();
  return EXCLUDED_IFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** True for an RFC1918 private-LAN IPv4 (`10/8`, `172.16-31/12`, `192.168/16`) — what a phone can route to. */
function isPrivateIPv4(addr) {
  const parts = String(addr).split('.');
  if (parts.length !== 4) return false;
  const [a, b] = parts.map((p) => Number(p));
  if (!Number.isInteger(a) || !Number.isInteger(b)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/** True for a self-assigned link-local IPv4 (`169.254/16`) — never routable to a peer. */
function isLinkLocalIPv4(addr) {
  return String(addr).startsWith('169.254.');
}

/** Rank an interface by name: prefer `en0` (usual macOS Wi-Fi), then `en1`, then any other `en*`. */
function interfacePriority(name) {
  const lower = String(name).toLowerCase();
  if (lower === 'en0') return 3;
  if (lower === 'en1') return 2;
  if (lower.startsWith('en')) return 1;
  return 0;
}

/**
 * All viable LAN IPv4 candidates for this Mac, ordered BEST-first, so the QR/deep-link can offer the
 * phone several addresses to try instead of gambling on one. We EXCLUDE virtual/VPN/container adapters
 * by name ({@link EXCLUDED_IFACE_PREFIXES}) and skip loopback + link-local (`169.254/16`) by range,
 * then sort so RFC1918 private addresses come before any public one and `en0`/`en1` come before other
 * interfaces. Dependency-free (`os.networkInterfaces()` only).
 */
function detectLanIPv4Candidates() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(ifaces)) {
    if (isExcludedInterfaceName(name)) continue;
    for (const ni of ifaces[name] || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      if (isLinkLocalIPv4(ni.address)) continue;
      candidates.push({ address: ni.address, priority: interfacePriority(name), private: isPrivateIPv4(ni.address) });
    }
  }
  // Private-first (the phone lives on a private LAN), then Wi-Fi/Ethernet name priority. Array#sort is
  // stable in modern Node, so equal-rank candidates keep their discovery order.
  candidates.sort((a, b) => {
    if (a.private !== b.private) return a.private ? -1 : 1;
    return b.priority - a.priority;
  });
  const seen = new Set();
  const ordered = [];
  for (const c of candidates) {
    if (seen.has(c.address)) continue;
    seen.add(c.address);
    ordered.push(c.address);
  }
  return ordered;
}

/**
 * The single best LAN IPv4 for the QR/deep-link `host` (back-compat: old phones read only `host`).
 * Now chooses the REAL Wi-Fi/Ethernet interface rather than the first non-internal IPv4 it stumbles on.
 */
function detectLanIPv4() {
  return detectLanIPv4Candidates()[0] ?? null;
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Append the comma-joined candidate list as `hosts=` ALONGSIDE the single `host=` (kept for back-compat
 * with old phones that read only `host`). A new phone tries each `hosts` entry when the primary `host`
 * is unreachable, so a wrong best-guess IP no longer strands the sync.
 */
function appendHostsParam(q, hosts) {
  if (Array.isArray(hosts) && hosts.length > 0) q.set('hosts', hosts.join(','));
}

/**
 * The UNIVERSAL-LINK base for the pairing/sync + full-DB QR the phone scans. Emitting
 * `https://thedunbar.app/import?…` (instead of the old `dunbar://import?…` custom scheme) lets a scan
 * with the iPhone Camera degrade gracefully: iOS opens the Dunbar app DIRECTLY when installed (via the
 * site's AASA), or falls back to Safari → the `/import` App Store landing page when not — instead of a
 * dead-end "no app can open this link" error. The query params are IDENTICAL to the old form, and the
 * app still ACCEPTS the legacy custom scheme (see dunbar-app's `parseImportUniversalLink`). Kept
 * byte-for-byte in sync with dunbar-app's `full-db-wire.ts` (`IMPORT_UNIVERSAL_LINK`).
 */
const IMPORT_UNIVERSAL_LINK = 'https://thedunbar.app/import';

/** Build the phone deep-link: reuse the existing contract + `mode=fulldb` so the phone pulls the DB. */
function buildDeepLink({ host, port, token, hosts }) {
  const q = new URLSearchParams({ host, port: String(port), token, mode: 'fulldb' });
  appendHostsParam(q, hosts);
  return `${IMPORT_UNIVERSAL_LINK}?${q.toString()}`;
}

/**
 * Deep link for the NON-DESTRUCTIVE "Sync devices" union (`mode=syncdevices`). The phone's /import
 * screen pulls this Mac's `/sync-snapshot.json`, unions it with the phone DB, and applies the result —
 * nothing is deleted or duplicated. Mirrors dunbar-app's `buildSyncDevicesDeepLink` (same
 * {@link IMPORT_UNIVERSAL_LINK} universal-link base, byte-for-byte).
 */
function buildSyncDevicesDeepLink({ host, port, token, hosts }) {
  const q = new URLSearchParams({ host, port: String(port), token, mode: 'syncdevices' });
  appendHostsParam(q, hosts);
  return `${IMPORT_UNIVERSAL_LINK}?${q.toString()}`;
}

/**
 * Parse the merger's coords out of a `/sync-converge` request URL (`host`/`port`/`ctoken`). Returns
 * null when any field is missing so we reject an incomplete trigger rather than pull garbage. Mirrors
 * dunbar-app's `parseConvergeParams`.
 */
function parseConvergeParams(searchParams) {
  const host = searchParams.get('host') || '';
  const port = searchParams.get('port') || '';
  const token = searchParams.get('ctoken') || '';
  if (!host || !port || !token) return null;
  return { host, port, token };
}

/**
 * One `[sync] push PERF` line per `/sync-push`, emitted once the ack has been flushed to the socket so
 * every phase — including the ack itself — is in it. MEASUREMENT ONLY.
 *
 * `total` is this handler's whole window (route dispatch → ack flushed). The phone's own
 * `PERF sync upload` number is always LARGER: it additionally covers the TCP connect, the request
 * headers, and the ack's return hop, none of which this side can see. That difference is the transport
 * overhead, and reading the two numbers side by side is the point of the line.
 */
function logPushPerf(remote, perf, outcome = '') {
  const total = perf.elapsed();
  const unattributed = total - perf.sum();
  console.log(
    `[sync] push PERF${outcome ? ` ${outcome}` : ''} ${remote} · total ${formatMs(total)} · ${perf.format()} · unattributed ${formatMs(unattributed)}`,
  );
}

/**
 * Start a LAN server serving `getBytes()` at `/db.sqlite?token=…`. Resolves once listening with
 * `{ host, port, token, deepLink, server, done, stop }`:
 *   - `deepLink` is null when no LAN address was found (surface a "connect to Wi-Fi" hint).
 *   - `done` resolves with the teardown reason ('fetched' | 'timeout' | 'stopped') so callers can
 *     update status and drop their reference.
 *   - `stop()` closes early. By default the server is SINGLE-USE: it auto-closes after the first
 *     successful body write, converge, or timeout.
 *
 * REUSABLE MODE (`opts.reusable === true`): the server stays live across MANY fetches, snapshot
 * pulls, and converge hops, and never times out — so one QR/token keeps working for repeated phone
 * scans and across reopening the panel. `done` then settles ONLY when `stop()` is called. Pair it with
 * a stable `opts.token` (persisted by the caller) so the QR is identical every time it's shown. This
 * intentionally trades the single-use posture for reusability; keep it loopback/LAN-scoped + token-
 * authed. `onConverge` may fire more than once (once per converging peer) in this mode.
 *
 * STABLE PORT (`opts.port`, a positive integer): bind this exact port first so a paired phone's stored
 * `last_known_port` stays valid across desktop restarts (otherwise every restart minted a fresh
 * ephemeral port, stranding the phone's fast path on a dead port and forcing it to rely solely on mDNS
 * to rediscover the Mac). Omit it (or pass 0) to keep the legacy ephemeral behaviour. `port`/`deepLink`
 * always reflect the ACTUAL bound port. Pair it with the caller persisting the returned `port` so the
 * NEXT launch prefers the same one.
 *
 * EADDRINUSE IS USUALLY TRANSIENT, SO WE RETRY BEFORE SURRENDERING THE PORT. The overwhelmingly common
 * cause of the preferred port being busy is Dunbar's OWN outgoing instance still holding the socket a
 * moment longer than the new one took to boot (a dev restart, or a relaunch). The first version of this
 * fallback bailed on the very first EADDRINUSE, so a sub-second overlap PERMANENTLY cost a working
 * pairing its port — observed live: two instances 9s apart moved the port 62348 → 55432 and stranded the
 * phone. We now re-attempt the preferred port `opts.portRetries` times, `opts.portRetryDelayMs` apart,
 * and only fall back to an OS-assigned ephemeral port (0) when it is genuinely, durably taken. Any
 * non-EADDRINUSE listen error still rejects immediately.
 */
function startFullDbServer(opts = {}) {
  const getBytes = opts.getBytes;
  if (typeof getBytes !== 'function') {
    return Promise.reject(new Error('startFullDbServer requires a getBytes() function'));
  }
  // Optional JSON snapshot for the non-destructive union. When provided, `/sync-snapshot.json` is
  // served and the deep link uses `mode=syncdevices` so the phone unions instead of overwriting.
  const getSnapshotJson = typeof opts.getSnapshotJson === 'function' ? opts.getSnapshotJson : null;
  // Optional UNCHANGED-SYNC PROBE body (see SYNC_DIGEST_PATH). When absent the route 404s, which is
  // exactly how a phone detects a desktop without the capability and falls back to the full fetch.
  const getDigestJson = typeof opts.getDigestJson === 'function' ? opts.getDigestJson : null;
  // Closed-loop callback (sync-devices mode). When provided, serving the snapshot does NOT tear the
  // server down — it stays alive so the peer that merged can call `/sync-converge` and hand back its
  // coords, at which point we run `onConverge(coords)`. Single-use: finishes after the first converge;
  // reusable: stays live and may fire again for a later peer.
  const onConverge = typeof opts.onConverge === 'function' ? opts.onConverge : null;
  // Durable PUSH callback (sync-devices mode). When provided, `POST /sync-push` accepts the phone's full
  // DB bytes in the request body and hands them to `onPush(bytes)` — which hydrates them exactly like a
  // pulled converge. Resolves the phone's request only after the hydrate settles, so the phone gets a
  // real success/failure signal. Absent ⇒ the route 404s and the phone falls back to the pull.
  const onPush = typeof opts.onPush === 'function' ? opts.onPush : null;
  // Cap the accepted push body so a rogue/looping client can't exhaust memory, while comfortably
  // clearing a real multi-MB database (the observed phone DB is ~17MB; 256MB is generous headroom).
  const MAX_PUSH_BYTES = 256 * 1024 * 1024;
  // Reusable session: never tear down on fetch/converge/timeout — only an explicit stop() ends it.
  const reusable = opts.reusable === true;
  const linkFor = getSnapshotJson ? buildSyncDevicesDeepLink : buildDeepLink;
  const token = opts.token || generateToken();
  // All viable LAN IPv4s (best-first). `opts.hosts` is injectable for tests; otherwise auto-detect.
  const candidates = opts.hosts !== undefined ? opts.hosts : detectLanIPv4Candidates();
  const host = opts.host !== undefined ? opts.host : (candidates[0] ?? null);
  // The `hosts=` list embedded in the QR: the chosen host first, then every other candidate. A phone
  // whose primary `host` fetch fails walks this list before falling back to mDNS.
  const linkHosts = Array.from(
    new Set([host, ...candidates].filter((h) => typeof h === 'string' && h)),
  );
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
    // (Re)arm the single teardown timer to fire `ms` from NOW, replacing any pending one. Reusable
    // sessions never idle out, so this is a no-op for them. Used both for the initial arm at listen and
    // to EXTEND the window once a sync-devices snapshot is pulled (see the snapshot handler), so the
    // peer's merge + user conflict resolution can't time the return hop out.
    const armTimeout = (ms) => {
      if (reusable) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish('timeout'), ms);
      if (timer.unref) timer.unref();
    };

    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const remote = (req.socket && req.socket.remoteAddress) || '?';
      // WHICH BUNDLE IS THE PHONE ON? Recorded before any route/auth gating so it is captured even for
      // a request we go on to 403/404 — a mis-tokened phone still tells us what it is running, and a
      // request with NO identity header is itself the "old bundle" answer (see lib/clientIdentity.js).
      // Deduped to roughly once per pass in there, so the several requests one call-home makes log once.
      logClientIdentity(req.headers && req.headers[CLIENT_IDENTITY_HEADER], { remote });
      // WHAT MOVED THE PHONE'S SYNC GATE? Logged right beside the identity so one glance at this terminal
      // answers both halves of every sync investigation: which bundle the phone runs, and what advanced
      // its `userDataVersion` (and whether that movement was delivered inline or asynchronously). Deduped
      // to about once per pass, and silent when the header is absent — see lib/clientIdentity.js.
      logSyncDebug(req.headers && req.headers[SYNC_DEBUG_HEADER], { remote });
      const isSnapshot = url.pathname === SYNC_SNAPSHOT_PATH && getSnapshotJson;
      const isDigest = url.pathname === SYNC_DIGEST_PATH && getDigestJson;
      const isConverge = url.pathname === SYNC_CONVERGE_PATH && onConverge;
      const isPush = url.pathname === SYNC_PUSH_PATH && onPush;
      // The converge HIT is the previously-INVISIBLE signal in the phone-scans-desktop flow. Log it the
      // instant it arrives — before auth/route gating — so a mis-tokened or wrong-server converge shows
      // up in the desktop terminal instead of silently 403/404-ing.
      if (url.pathname === SYNC_CONVERGE_PATH) {
        console.log(
          `[sync] dbServe /sync-converge HIT from ${remote}; tokenOk=${url.searchParams.get('token') === token}; onConverge=${onConverge ? 'yes' : 'NO'}`,
        );
      }
      // Routes: GET /db.sqlite, GET /sync-snapshot.json, GET /sync-digest.json, GET /sync-converge (all
      // above), and the durable return-leg POST /sync-push. Anything else is a 404.
      const isGetRoute =
        req.method === 'GET' && (url.pathname === FULL_DB_PATH || isSnapshot || isDigest || isConverge);
      const isPushRoute = req.method === 'POST' && isPush;
      if (!isGetRoute && !isPushRoute) {
        if (url.pathname === SYNC_CONVERGE_PATH) {
          console.warn(`[sync] dbServe /sync-converge 404 from ${remote} — this server has no onConverge handler`);
        }
        res.writeHead(404).end();
        return;
      }
      if (url.searchParams.get('token') !== token) {
        console.warn(`[sync] dbServe 403 ${url.pathname} from ${remote} — bad/expired token ${tokenTag(url.searchParams.get('token'))}`);
        res.writeHead(403).end();
        return;
      }
      // Durable RETURN-LEG: the phone POSTs its whole (already-merged) DB here. Accumulate the body (with
      // a sane cap), hydrate via the SAME path a pulled converge uses, and answer only once the hydrate
      // settles so the phone gets a real success/failure signal. A hydrate failure is NON-FATAL (500 +
      // logged), mirroring converge failures — the desktop→phone direction already applied on the phone.
      if (isPushRoute) {
        const chunks = [];
        let received = 0;
        let aborted = false;
        // ── PHASE TIMING (measurement only — see lib/syncPhaseTimer.js) ─────────────────────────────
        // The phone times the whole push as ONE number that runs until this ack lands, so it cannot
        // separate wire time from what this Mac does with the bytes. These marks cut that window into
        // receive / hydrate / ack, and the loop-lag probe says whether a slow receive was the network
        // or a main process too busy to drain the socket.
        const perf = createPhaseRecorder();
        let firstByteAt = 0;
        let chunkCount = 0;
        const lagProbe = createLoopLagProbe();
        // Single-use sessions tear down after this push; a reusable session stays live for the next sync.
        // Registered BEFORE res.end() (hydrate is async) so the 'finish' fires the teardown correctly.
        if (!reusable) res.on('finish', () => finish('pushed'));
        req.on('data', (chunk) => {
          if (aborted) return;
          if (firstByteAt === 0) {
            firstByteAt = nowMs();
            perf.mark('headers', firstByteAt - perf.startedAt);
          }
          chunkCount += 1;
          received += chunk.length;
          if (received > MAX_PUSH_BYTES) {
            aborted = true;
            lagProbe.stop();
            console.warn(`[sync] dbServe /sync-push 413 from ${remote} — body exceeds ${MAX_PUSH_BYTES} bytes`);
            try {
              res.writeHead(413).end();
            } catch {
              // response already gone
            }
            try {
              req.destroy();
            } catch {
              // already destroyed
            }
            return;
          }
          chunks.push(chunk);
        });
        req.on('error', (err) => {
          if (aborted) return;
          aborted = true;
          lagProbe.stop();
          console.warn(`[sync] dbServe /sync-push receive error from ${remote} — ${err && err.message ? err.message : err}`);
          try {
            res.writeHead(400).end();
          } catch {
            // response already gone
          }
        });
        req.on('end', () => {
          if (aborted) return;
          const lastByteAt = nowMs();
          const lag = lagProbe.stop();
          // TRUE WIRE TIME, as closely as this side can see it: first body byte to last body byte. It
          // excludes the phone's TCP connect and the ack hop back (both invisible here), which is
          // exactly why the phone's own number is larger — that gap is the transport overhead.
          const receiveMs = firstByteAt === 0 ? 0 : lastByteAt - firstByteAt;
          perf.mark(
            'receive',
            receiveMs,
            `${received}B, ${formatRate(received, receiveMs)}, ${chunkCount} chunk(s), loopLag max ${formatMs(lag.maxMs)}`,
          );
          const bytes = perf.time('concat', () => Buffer.concat(chunks, received), `${received}B`);
          console.log(`[sync] dbServe /sync-push received ${bytes.length} bytes from ${remote} → hydrating`);
          const hydrateStartedAt = nowMs();
          Promise.resolve()
            .then(() => onPush(bytes, { host: remote }))
            .then((result) => {
              // Whole-handler view of the Mac's work. `runDesktopPush` logs its own finer breakdown
              // (backup / hydrate / commit / digest) — this is the number those must add up to.
              perf.mark('hydrate', nowMs() - hydrateStartedAt);
              // DURABLE RETURN LEG: `onPush` (runDesktopPush) resolves the just-merged pooled
              // `shared_circle_contributions` alongside its ok signal — see appdb.readSharedCircle-
              // ContributionsWire. Carry them back in the ack so the phone (which only pushed its OWN
              // PRE-merge rows) receives the desktop's larger union too; previously this ack was a bare
              // `{"ok":true}` and nothing propagated back down. An older/other caller that resolves a
              // bare truthy/undefined value (or reports no rows) keeps the original tiny ack shape.
              const contributions = result && Array.isArray(result.contributions) ? result.contributions : null;
              const payload =
                contributions && contributions.length > 0 ? { ok: true, contributions } : { ok: true };
              const body = perf.time(
                'ackBuild',
                () => Buffer.from(JSON.stringify(payload), 'utf8'),
                `${contributions ? contributions.length : 0} row(s)`,
              );
              if (contributions && contributions.length > 0) {
                console.log(
                  `[sync] dbServe /sync-push ack → ${remote} returning ${contributions.length} merged contribution row(s)`,
                );
              }
              const ackStartedAt = nowMs();
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
              // The flush callback is as close as this side gets to "the phone has its answer": the ack
              // is handed to the kernel here, and only the return hop remains inside the phone's timer.
              res.end(body, () => {
                perf.mark('ackSend', nowMs() - ackStartedAt, `${body.length}B`);
                logPushPerf(remote, perf);
              });
            })
            .catch((err) => {
              console.warn(`[sync] dbServe /sync-push hydrate FAILED from ${remote} — ${err && err.message ? err.message : err}`);
              try {
                const body = Buffer.from('{"ok":false}', 'utf8');
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
                res.end(body, () => logPushPerf(remote, perf, 'FAILED'));
              } catch {
                // response already gone
              }
            });
        });
        return;
      }
      // Closed-loop return hop: the peer merged the union and is asking us to pull it back. Ack, then
      // run onConverge(mergerCoords) so this Mac converges too, and finish the session.
      if (isConverge) {
        const merger = parseConvergeParams(url.searchParams);
        const ok = merger != null;
        console.log(
          ok
            ? `[sync] dbServe /sync-converge ACCEPT merger=${merger.host}:${merger.port} ctoken=${tokenTag(merger.token)} from ${remote} → running onConverge`
            : `[sync] dbServe /sync-converge REJECT from ${remote} — missing host/port/ctoken`,
        );
        const body = Buffer.from(ok ? '{"ok":true}' : '{"ok":false}', 'utf8');
        res.writeHead(ok ? 200 : 400, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
        });
        res.end(body);
        if (ok) {
          try {
            onConverge(merger);
          } catch {
            // convergence pull is best-effort; the peer already holds the union
          }
          // Single-use: finish after this converge. Reusable: stay live so another phone scan can
          // converge again against the same token.
          if (!reusable) res.on('finish', () => finish('converged'));
        }
        return;
      }
      // UNCHANGED-SYNC PROBE: answer with the digest of the snapshot we WOULD serve (or null when we'd
      // have to serialize to know). Deliberately inert with respect to session lifecycle — a probe is
      // metadata, not a transfer, so unlike the snapshot/full-DB routes it must NOT consume a single-use
      // session ('fetched') and must NOT re-arm the converge return-hop window. A phone that probes and
      // then decides it needs the body still finds the server in exactly the state it was in.
      if (isDigest) {
        let json;
        try {
          json = getDigestJson();
        } catch (err) {
          // A probe failure must never be worse than not having the probe: 500 here and the phone falls
          // back to the full fetch.
          console.warn(`[sync] dbServe ${SYNC_DIGEST_PATH} 500 for ${remote} — ${err && err.message ? err.message : err}`);
          res.writeHead(500).end();
          return;
        }
        const body = Buffer.from(String(json), 'utf8');
        console.log(`[sync] dbServe ${SYNC_DIGEST_PATH} served ${String(json)} to ${remote}`);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
        });
        res.end(body);
        return;
      }
      // Non-destructive union: serve the live JSON snapshot. Read per-request so a peer that pulls
      // AFTER this Mac applied its own merge converges to the same union.
      if (isSnapshot) {
        let json;
        try {
          json = getSnapshotJson();
        } catch {
          res.writeHead(500).end();
          return;
        }
        const body = Buffer.from(String(json), 'utf8');
        console.log(`[sync] dbServe /sync-snapshot.json served ${body.length} bytes to ${remote}`);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
        });
        res.end(body);
        // In sync-devices mode we stay alive for the `/sync-converge` return hop — but the peer now
        // has to merge AND let the user resolve circle conflicts before calling back, which can far
        // outlast the initial 120s timeout. RE-ARM the idle timer to a generous window so that (slow,
        // human) step can't time the server out before the return hop lands. The legacy single-fetch
        // (no onConverge) path still tears down after serving; a reusable session never times out.
        if (onConverge && !reusable) {
          console.log(
            `[sync] dbServe snapshot pulled (sync-devices) — extending return-hop window to ${SYNC_CONVERGE_TIMEOUT_MS}ms so a slow conflict resolution still converges`,
          );
          res.on('finish', () => armTimeout(SYNC_CONVERGE_TIMEOUT_MS));
        } else if (!reusable) {
          res.on('finish', () => finish('fetched'));
        }
        return;
      }
      let bytes;
      try {
        bytes = getBytes();
      } catch (err) {
        console.warn(`[sync] dbServe /db.sqlite 500 for ${remote} — ${err && err.message ? err.message : err}`);
        res.writeHead(500).end();
        return;
      }
      console.log(`[sync] dbServe /db.sqlite served ${bytes.length} bytes to ${remote}`);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': bytes.length,
      });
      res.end(bytes);
      // Single-use: tear down after the body has flushed to the socket. Reusable: keep serving so the
      // same QR/token works for the next phone scan.
      if (!reusable) res.on('finish', () => finish('fetched'));
    });

    // Prefer a persisted STABLE port (so the phone's stored port survives a desktop restart); fall back
    // to an OS-assigned ephemeral one only once it is DURABLY taken. 0/absent = legacy ephemeral.
    const preferredPort = Number.isInteger(opts.port) && opts.port > 0 ? opts.port : 0;
    const portRetries = Number.isInteger(opts.portRetries) && opts.portRetries >= 0
      ? opts.portRetries
      : PREFERRED_PORT_RETRIES;
    const portRetryDelayMs = Number.isInteger(opts.portRetryDelayMs) && opts.portRetryDelayMs >= 0
      ? opts.portRetryDelayMs
      : PREFERRED_PORT_RETRY_DELAY_MS;
    // Retries left on the preferred port, and the port we gave up on. `displacedPort` being set is THE
    // event that silently breaks every existing pairing (the phone stored the old port), so the listen
    // handler below turns it into a prominent warning instead of an invisible fallback.
    let retriesLeft = portRetries;
    let displacedPort = 0;
    // `net.Server` keeps any 'listening' callback passed to `listen()` registered even when that attempt
    // ERRORS instead of listening — so a retry/fallback `listen()` stacks a SECOND callback and the
    // handler runs once per attempt when one finally binds. That is why the live incident logged the
    // PORT MOVED warning twice and armed the teardown timer twice. Register the handler ONCE, off the
    // event, and latch it.
    let listened = false;
    const onListening = () => {
      if (listened) return;
      listened = true;
      const port = server.address().port;
      if (displacedPort && displacedPort !== port) {
        console.warn(
          `[sync] dbServe PORT MOVED — preferred/persisted port ${displacedPort} was unavailable (EADDRINUSE) after ${portRetries + 1} attempt(s) over ~${portRetries * portRetryDelayMs}ms; bound ephemeral port ${port} instead. ` +
            `Any EXISTING PAIRING pointing at ${displacedPort} will FAIL until the phone rediscovers this Mac via mDNS (_dunbarsync._tcp) or the user re-pairs by scanning the QR. ` +
            `Most likely cause: another Dunbar instance still holds ${displacedPort} — confirm the old process fully exited before relaunching.`,
        );
      }
      // A reusable session must not idle out — it lives until the caller stop()s it. Single-use
      // sessions arm the initial timeout here; the sync-devices snapshot handler re-arms it to a
      // generous window once the peer pulls, so the return hop survives a slow conflict resolution.
      armTimeout(timeoutMs);
      resolve({
        host,
        port,
        token,
        // The port we WANTED, when it differs from the one we got. Non-null here is the caller's cue to
        // re-advertise over mDNS and re-persist — the phone's stored coords just went stale.
        displacedPort: displacedPort && displacedPort !== port ? displacedPort : null,
        hosts: linkHosts,
        deepLink: host ? linkFor({ host, port, token, hosts: linkHosts }) : null,
        server,
        done,
        stop: () => finish('stopped'),
      });
    };
    // Retry the preferred (persisted) port while it is merely BUSY — the outgoing instance is usually
    // milliseconds from releasing it — and fall back to an ephemeral port only once the retries are
    // spent. Any other listen error still rejects. Mirrors lib/appServer.js's preferred-port fallback.
    const onError = (err) => {
      if (preferredPort && !displacedPort && err && err.code === 'EADDRINUSE') {
        if (retriesLeft > 0) {
          retriesLeft -= 1;
          console.warn(
            `[sync] dbServe preferred/persisted port ${preferredPort} is busy (EADDRINUSE) — retrying in ${portRetryDelayMs}ms (${retriesLeft} attempt(s) left) rather than abandoning a paired phone's port. ` +
              'Usually the previous Dunbar instance has not finished exiting.',
          );
          // Deliberately NOT unref'd: an unref'd timer in an otherwise-idle loop never fires, which
          // would leave this promise pending forever instead of retrying.
          setTimeout(() => {
            if (!listened) server.listen(preferredPort, '0.0.0.0');
          }, portRetryDelayMs);
          return;
        }
        displacedPort = preferredPort;
        server.listen(0, '0.0.0.0');
        return;
      }
      reject(err);
    };
    server.on('error', onError);
    server.on('listening', onListening);
    server.listen(preferredPort, '0.0.0.0');
  });
}

module.exports = {
  FULL_DB_PATH,
  SYNC_SNAPSHOT_PATH,
  SYNC_DIGEST_PATH,
  SYNC_CONVERGE_PATH,
  SYNC_PUSH_PATH,
  DEFAULT_TIMEOUT_MS,
  SYNC_CONVERGE_TIMEOUT_MS,
  PREFERRED_PORT_RETRIES,
  PREFERRED_PORT_RETRY_DELAY_MS,
  detectLanIPv4,
  detectLanIPv4Candidates,
  isExcludedInterfaceName,
  isPrivateIPv4,
  isLinkLocalIPv4,
  generateToken,
  IMPORT_UNIVERSAL_LINK,
  buildDeepLink,
  buildSyncDevicesDeepLink,
  parseConvergeParams,
  startFullDbServer,
};
