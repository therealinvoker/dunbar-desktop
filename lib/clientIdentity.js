'use strict';

// WHICH BUNDLE IS THE PHONE RUNNING? — desktop half of the sync-request identity header.
//
// The phone attaches one compact `X-Dunbar-Client` header to EVERY sync request (see dunbar-app's
// `src/lib/client-identity.ts`): platform, app version, native build number, OTA runtime version,
// channel, and — the value this exists for — the id of the update it is actually running.
//
// This module turns that stream of per-request headers into a readable log. Three behaviours matter:
//
//   1. ONCE PER PASS, NOT PER REQUEST. A single call-home fires a digest probe and may then pull a
//      snapshot and push a database — three requests carrying an identical header. Logging each one
//      would bury the signal, so a repeat of the SAME identity is suppressed for REPEAT_QUIET_MS.
//   2. A CHANGE IS SHOUTED. "The phone moved from bundle X to bundle Y" is precisely the observation
//      that would have ended the investigation this was built for, so it is never suppressed and is
//      formatted to be impossible to scroll past.
//   3. **A MISSING HEADER IS A RESULT, NOT A GAP — BUT ONLY FROM A REMOTE PEER.** On native the header
//      is unconditional (it is NOT debug-gated, unlike the sync diagnostic below), so a request from
//      the LAN without one can only come from a phone on a bundle published before the header existed.
//      That is a positive finding and gets the unmissable treatment. From LOOPBACK it means nothing of
//      the kind — see the per-peer note below.
//
// PER PEER, NOT PER PROCESS. This server answers two genuinely different clients: the paired phone over
// the LAN, and THIS Mac's own app view over loopback. `clientIdentityHeaders()` in dunbar-app returns an
// empty object on web, deliberately and permanently — `X-Dunbar-Client` is not CORS-safelisted, so
// attaching it there would turn every app-view sync request into a preflighted one that this server
// 404s. So the app view sends no identity BY DESIGN and always will. A single process-wide memo read
// that as the phone losing its bundle and shouted PHONE BUNDLE CHANGED · now: ota=(none) at every
// loopback request. Keying the memo by peer address is what makes "was → now" mean "this client
// changed", and skipping absent-identity loopback requests entirely is what stops a client that can
// never identify itself being reported as one that failed to.
//
// Pure except for the module-level memo, and the clock is injectable, so the whole thing is testable
// with `node --test` and no server.

/** Value recorded in place of an identity when a request arrives without the header at all. */
const NO_IDENTITY = '(none)';

/** How long the SAME identity stays quiet before it is re-logged, so a pass logs once, not per request. */
const REPEAT_QUIET_MS = 60_000;

/** Common prefix so every line here is greppable as one stream. */
const TAG = '[sync][client]';

/**
 * Banner used for the two lines a human must not miss: the phone changing bundles, and a phone that
 * sends no identity at all. Deliberately loud — the whole point is that these survive a fast scroll.
 */
const BANNER = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';

/** Memo key used when the caller could not name the peer — `dbServe` passes `'?'` in that case. */
const UNKNOWN_PEER = '?';

/**
 * Last identity logged FOR EACH PEER, and when — the state behind the once-per-pass suppression.
 * Keyed by peer so the phone's remembered bundle cannot be overwritten by a loopback request from this
 * Mac's own app view (which never sends the header; see the per-peer note at the top of this file).
 */
const lastByPeer = new Map();

/**
 * Canonical memo key for a peer address. Strips the `::ffff:` prefix Node prepends to an IPv4 address
 * arriving over an IPv6 socket, so one client is one key however the socket happens to report it.
 */
function peerKey(remote) {
  if (typeof remote !== 'string' || remote.trim() === '') return UNKNOWN_PEER;
  const trimmed = remote.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed;
}

/** Is this peer this Mac talking to itself? Loopback traffic is the app view, never the phone. */
function isLoopback(peer) {
  return peer === '::1' || peer.startsWith('127.');
}

/**
 * Normalize a raw header value into either a usable identity string or {@link NO_IDENTITY}.
 * Node lower-cases header names and may hand back an array when a header is repeated; both are
 * flattened here. Anything blank collapses to {@link NO_IDENTITY} so "sent an empty header" and "sent
 * no header" reach the same (correct) conclusion: not a bundle that reports its identity.
 */
function normalizeIdentity(raw) {
  const value = Array.isArray(raw) ? raw.join('; ') : raw;
  if (typeof value !== 'string') return NO_IDENTITY;
  // Collapse any whitespace (including a CR/LF a malformed sender slipped in) to single spaces, so the
  // banner can never be broken across lines by the very value it is reporting.
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed === '' ? NO_IDENTITY : trimmed;
}

/** Pull the `ota=` field out of an identity string, for the short "X → Y" form in the change banner. */
function otaOf(identity) {
  const match = /(?:^|;\s*)ota=([^;]+)/.exec(identity);
  return match ? match[1].trim() : identity;
}

/**
 * The loud, multi-line banner for a bundle change or an unidentified phone. Returned as one string so
 * the caller emits it with a single `console` call and it can never be interleaved with other output.
 */
function banner(lines) {
  return [BANNER, ...lines.map((l) => `  ${l}`), BANNER].join('\n');
}

/**
 * Record the identity reported by one request and decide what (if anything) to log.
 *
 * Returns `null` when this request is a duplicate of an already-logged identity inside the quiet
 * window — the common case, since one pass makes several requests — or when it is a loopback request
 * with no identity, which is the app view behaving normally. Otherwise returns `{ level, line }`, where
 * `level` is `'log'` for routine identification and `'warn'` for the two attention-worthy cases (bundle
 * changed, no identity sent).
 *
 * Everything is remembered PER PEER: `remote` is the identity of the client, not just log decoration.
 *
 * @param {unknown} rawHeader the raw `x-dunbar-client` header value off the request
 * @param {{ now?: number, remote?: string }} [opts] injectable clock + the peer address, which keys the
 *   memo — omitting it lumps every caller under one anonymous client
 */
function noteClientIdentity(rawHeader, opts = {}) {
  const identity = normalizeIdentity(rawHeader);
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const peer = peerKey(opts.remote);
  const from = opts.remote ? ` (from ${opts.remote})` : '';

  // NO HEADER FROM LOOPBACK CARRIES NO INFORMATION. This is the app view, which cannot send the header
  // (dunbar-app's `clientIdentityHeaders()` is empty on web on purpose — CORS preflight), so absence
  // here is the expected steady state rather than a finding. Returned before the memo is touched, so a
  // loopback request can neither be reported as a bundle change nor disturb the phone's entry.
  if (identity === NO_IDENTITY && isLoopback(peer)) return null;

  const remembered = lastByPeer.get(peer);
  const changed = remembered !== undefined && remembered.identity !== identity;
  const firstEver = remembered === undefined;
  const quiet = !changed && !firstEver && now - remembered.loggedAt < REPEAT_QUIET_MS;
  if (quiet) return null;

  const previous = remembered ? remembered.identity : null;
  lastByPeer.set(peer, { identity, loggedAt: now });

  // A CHANGE is the observation that ends a "which bundle is it on?" investigation. Never suppressed.
  // Names the client, because the claim is now about THIS peer rather than about "the phone" in general.
  if (changed) {
    return {
      level: 'warn',
      line: banner([
        'PHONE BUNDLE CHANGED',
        `client: ${peer}`,
        `was: ota=${otaOf(previous)}`,
        `now: ota=${otaOf(identity)}`,
        `full: ${identity}`,
      ]),
    };
  }

  // NO IDENTITY is itself the answer: this phone predates the bundle that reports one. Only reachable
  // for a NON-loopback peer (the loopback case returned above), so "phone" is accurate here.
  if (identity === NO_IDENTITY) {
    return {
      level: 'warn',
      line: banner([
        'PHONE SENT NO CLIENT IDENTITY',
        'This request carried no X-Dunbar-Client header, so the phone is running an',
        'OLD BUNDLE — one published before the header was added. It has NOT picked up',
        'the current OTA.',
        `request${from || ' from an unknown peer'}`,
      ]),
    };
  }

  return { level: 'log', line: `${TAG} phone → ${identity}${from}` };
}

/**
 * Emit whatever {@link noteClientIdentity} decided, through `console`. Split from the decision so the
 * decision stays purely testable; this is the one line `dbServe` calls.
 */
function logClientIdentity(rawHeader, opts = {}) {
  const result = noteClientIdentity(rawHeader, opts);
  if (!result) return null;
  if (result.level === 'warn') console.warn(result.line);
  else console.log(result.line);
  return result;
}

/** Forget every peer's memo so a suite starts from a clean slate (and so does a fresh pairing session). */
function resetClientIdentity() {
  lastByPeer.clear();
}

// ── Sync diagnostic (X-Dunbar-Sync-Debug) ────────────────────────────────────────────────────────────
//
// The phone's `[udv]` tracer measures which foreground job advances the counter that gates its cheap
// `/sync-digest.json` probe — but it logs on the PHONE, and this terminal is the only log we can read. So
// the phone sends the finding as a second header on the same sync legs that carry the identity above, and
// we surface it here. Debug-gated on the phone, so its absence means "not a diagnostic build" and is NOT
// a bundle-age signal — unlike a missing identity header. That's why absence is silent here.
//
// Value shape (see dunbar-app/src/lib/sync-debug-header.ts):
//   fg=2; def=0; init=0; gate=withheld; v=41; merged=39; job=backfillContactThumbnails:2

/** Prefix for the diagnostic stream, so it greps apart from the identity lines. */
const DEBUG_TAG = '[sync][udv]';

/** Last diagnostic we logged, and when — same once-per-pass suppression as the identity above. */
let lastSyncDebug = null;
let lastSyncDebugAt = 0;

/** Pull one `key=value` field out of the compact header value. Returns null when absent. */
function debugField(value, key) {
  const match = new RegExp(`(?:^|;\\s*)${key}=([^;]+)`).exec(value);
  return match ? match[1].trim() : null;
}

/**
 * Turn the raw header into the lines to print, or `null` when there is nothing to say (absent header, or
 * a repeat inside the quiet window).
 *
 * Split from the logging so the whole decision is testable with `node --test` and no server.
 *
 * @param {unknown} rawHeader the raw `x-dunbar-sync-debug` header value off the request
 * @param {{ now?: number, remote?: string }} [opts] injectable clock + peer address for context
 */
function noteSyncDebug(rawHeader, opts = {}) {
  const value = normalizeIdentity(rawHeader);
  if (value === NO_IDENTITY) return null;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const changed = lastSyncDebug !== value;
  if (!changed && now - lastSyncDebugAt < REPEAT_QUIET_MS) return null;
  lastSyncDebug = value;
  lastSyncDebugAt = now;

  const inline = debugField(value, 'fg');
  const deferred = debugField(value, 'def');
  const gate = debugField(value, 'gate');
  const before = debugField(value, 'v');
  const merged = debugField(value, 'merged');
  const movers = [];
  const moverRe = /(?:^|;\s*)job=([^;]+)/g;
  let hit = moverRe.exec(value);
  while (hit) {
    movers.push(hit[1].trim());
    hit = moverRe.exec(value);
  }

  const lines = [
    `${DEBUG_TAG} phone foreground moved userDataVersion by ${inline ?? '?'}` +
      (deferred === null ? '' : ` inline, ${deferred} deferred`),
    `${DEBUG_TAG}   digest gate: ${gate ?? '?'} (version now ${before ?? '?'}, last merged at ${merged ?? '?'})`,
  ];
  if (movers.length) lines.push(`${DEBUG_TAG}   moved by: ${movers.join(', ')}`);
  else lines.push(`${DEBUG_TAG}   moved by: nothing — no job reported a nonzero delta`);

  // The TABLE tally, attributed at the change event rather than by which job was awaiting when it landed.
  // Trust this over `moved by:` when they disagree: the job attribution is timing-based, so an
  // asynchronously-delivered write is credited to whichever job happens to be in an `await` at the time —
  // which once named a job that performs no write at all and sent the fix to the wrong file for a round.
  const tables = [];
  const tableRe = /(?:^|;\s*)tbl=([^;]+)/g;
  let tableHit = tableRe.exec(value);
  while (tableHit) {
    tables.push(tableHit[1].trim());
    tableHit = tableRe.exec(value);
  }
  if (tables.length) {
    lines.push(`${DEBUG_TAG}   tables actually counted: ${tables.join(', ')} — trust this over "moved by"`);
  }

  // Rows the phone's store has counted inside suppression scopes, from SQLite's `total_changes()`. Both
  // the async-delivery credit and the watermark reseat are built on that number, so `rows=0` after a pass
  // that applied a ~24k-row snapshot means the measurement itself is dead on the device and neither
  // mechanism can work — a different fix from either of them, and invisible any other way.
  const rows = debugField(value, 'rows');
  if (rows !== null) {
    lines.push(
      `${DEBUG_TAG}   suppressed rows counted so far: ${rows}` +
        (rows === '0' ? ' — total_changes() is NOT reaching the store' : ''),
    );
  }

  // A nonzero DEFERRED delta is the one result that redirects the whole investigation: it means the write
  // landed after the phone's synchronous suppression scope had already closed, so `store.ts`'s
  // depth-counter approach cannot cover native change events on iOS and no amount of per-job
  // skip-when-clean work will arm the gate. Banner it so it cannot be scrolled past.
  const leaking = deferred !== null && deferred !== '0';
  if (leaking) {
    return {
      level: 'warn',
      line: banner([
        'SYNC SUPPRESSION IS LEAKING (deferred userDataVersion movement)',
        `The phone saw +${deferred} AFTER its suppression scope closed, so the change events`,
        'are delivered asynchronously and store.ts cannot suppress them with a synchronous',
        'depth counter. Fix belongs in store.ts, not in the foreground jobs.',
        `full: ${value}`,
      ]),
    };
  }
  return { level: 'log', line: lines.join('\n') };
}

/** Emit whatever {@link noteSyncDebug} decided. The one line `dbServe` calls. */
function logSyncDebug(rawHeader, opts = {}) {
  const result = noteSyncDebug(rawHeader, opts);
  if (!result) return null;
  if (result.level === 'warn') console.warn(result.line);
  else console.log(result.line);
  return result;
}

/** Forget the diagnostic memo, so a suite starts from a clean slate. */
function resetSyncDebug() {
  lastSyncDebug = null;
  lastSyncDebugAt = 0;
}

module.exports = {
  NO_IDENTITY,
  REPEAT_QUIET_MS,
  logClientIdentity,
  logSyncDebug,
  noteClientIdentity,
  noteSyncDebug,
  normalizeIdentity,
  resetClientIdentity,
  resetSyncDebug,
};
