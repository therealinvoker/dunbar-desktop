'use strict';

// Bonjour/mDNS advertising for the "Sync devices" LAN server.
//
// WHY: the QR/deep-link bakes in a single host address chosen by `detectLanIPv4()` (the FIRST
// non-internal IPv4), which can be a VPN/Docker/`utun` address the phone can't route to — producing
// the "Couldn't reach the other device" failure. The reusable sync server also binds a port that can
// MOVE across restarts (see dbServe's EADDRINUSE fallback), stranding a paired phone's stored
// `last_known_port`. So we ALSO publish a `_dunbarsync._tcp` service on the LAN carrying the server's
// ACTUAL port + its token in the TXT record. The iPhone browses for that service and resolves the
// Mac's REAL reachable address:port at connect time, instead of trusting stale stored coords.
//
// HOW (and why it changed): this used to publish through `bonjour-service`, a pure-JS mDNS responder.
// On macOS that responder has to compete with Apple's system `mDNSResponder` for UDP 5353, and in
// practice it loses: the library reported a happy `up` event while `dns-sd -B _dunbarsync._tcp local`
// saw NOTHING across repeated attempts (a control browse of `_companion-link._tcp` resolved
// instantly). The phone browses through Apple's stack, so it never saw the service either — which is
// why a port move silently broke the pairing and forced a QR re-pair.
//
// We therefore register through Apple's OWN responder by running `dns-sd -R` as a managed child
// process. Its registration is real (verified discoverable within ~1s) and it is torn down when the
// child is killed, so `stop()` on quit fully retracts the advert. `bonjour-service` is kept ONLY as a
// fallback for hosts without `dns-sd` on PATH.
//
// This is an ADDITIVE reachability aid and stays BEST-EFFORT: every failure path yields a handle whose
// `stop()` is safe to call, so the sync server itself is never taken down by an advertising problem.

// bonjour-service composes the DNS-SD service type from `type` + `protocol`: `_dunbarsync._tcp`.
const SERVICE_TYPE = 'dunbarsync';
const SERVICE_PROTOCOL = 'tcp';
// The full DNS-SD type the phone browses for (kept in sync with dunbar-app's full-db-wire).
const SYNC_MDNS_FULLTYPE = `_${SERVICE_TYPE}._${SERVICE_PROTOCOL}`;
const DEFAULT_SERVICE_NAME = 'Dunbar (Mac)';
// Apple's DNS-SD command-line client, part of the base macOS install. Absolute path so we never
// inherit a surprising PATH from the launching terminal.
const DNS_SD_BIN = '/usr/bin/dns-sd';
// `dns-sd -R` prints exactly this line once the SYSTEM responder has accepted the registration and the
// service is live on the network. THIS — not a JS library's internal state — is a real confirmation.
const REGISTERED_PATTERN = /Name now registered and active/i;
// How long to wait for that confirmation before declaring the advert unverified. Registration is
// normally confirmed in well under a second; this is a generous ceiling, not an expected wait.
const DEFAULT_CONFIRM_TIMEOUT_MS = 8000;

/**
 * Build the config object handed to `bonjour.publish()` (the FALLBACK responder). Pure +
 * dependency-free so it can be unit tested without the mDNS library. The session token goes in the TXT
 * record so the phone can confirm it discovered THIS Mac's session (and ignore a stale/foreign advert).
 */
function buildAdvertiseConfig({ port, token, name = DEFAULT_SERVICE_NAME } = {}) {
  return {
    name,
    type: SERVICE_TYPE,
    protocol: SERVICE_PROTOCOL,
    port,
    txt: { token: String(token || ''), v: '1' },
  };
}

/**
 * Build the argv for `dns-sd -R <name> <type> <domain> <port> <key=value…>`. Pure, so the command we
 * hand to Apple's responder is unit-testable without spawning anything. Returned as an ARRAY and always
 * spawned without a shell, so a name/token containing spaces or shell metacharacters is inert.
 */
function buildDnsSdArgs({ port, token, name = DEFAULT_SERVICE_NAME } = {}) {
  return ['-R', name, SYNC_MDNS_FULLTYPE, 'local', String(port), `token=${String(token || '')}`, 'v=1'];
}

/**
 * Kill any `dns-sd -R … _dunbarsync._tcp` registration left behind by a PREVIOUS desktop process that
 * exited without running `stop()` (a crash or SIGKILL orphans the child, which would keep advertising a
 * now-dead port and actively mislead the phone). Matched narrowly on our own service type + the `-R`
 * registration flag, so a developer's `dns-sd -B` browse is untouched. Synchronous by design: it must
 * complete BEFORE we spawn our own child, or it would race and reap the advert we just created.
 * Best-effort — `pkill` exits non-zero when nothing matched, which is the normal case.
 */
function reapOrphanedAdvertisements(execFileSyncFn) {
  try {
    const execFileSync = execFileSyncFn || require('node:child_process').execFileSync;
    execFileSync('/usr/bin/pkill', ['-f', `dns-sd +-R .*${SYNC_MDNS_FULLTYPE.replace('.', '\\.')}`], {
      timeout: 2000,
      stdio: 'ignore',
    });
  } catch {
    // nothing to reap (the common case), or pkill unavailable — either way, carry on and register
  }
}

/**
 * Publish the sync service on the LAN through Apple's system responder (`dns-sd -R`), falling back to
 * the pure-JS `bonjour-service` responder only when `dns-sd` can't be spawned.
 *
 * Returns a handle:
 *   - `stop()` — idempotent; kills the `dns-sd` child (retracting the advert) and/or tears down the
 *     fallback responder. Safe to call at any point, including before registration completes.
 *   - `whenRegistered` — a Promise that ALWAYS resolves (never rejects) with
 *     `{ ok, transport, detail }`. `ok` is true ONLY when the system responder confirmed the
 *     registration, so callers can log "advertised" honestly and warn otherwise.
 *   - `transport` — `'dns-sd'` | `'bonjour-service'` | `'none'` (may change if we fall back).
 *   - `error` — set when nothing could be started at all.
 *
 * Never throws: mDNS is an additive fallback, not a hard dependency of the sync session.
 *
 * `opts.spawnFn`, `opts.bonjourFactory`, and `opts.execFileSyncFn` are injectable so tests can drive
 * the whole lifecycle without real multicast or a real child process.
 */
function advertiseSyncService(opts = {}) {
  const { port, token, name = DEFAULT_SERVICE_NAME } = opts;
  const confirmTimeoutMs = opts.confirmTimeoutMs || DEFAULT_CONFIRM_TIMEOUT_MS;

  if (!port) {
    return {
      transport: 'none',
      registered: false,
      service: null,
      child: null,
      whenRegistered: Promise.resolve({ ok: false, transport: 'none', detail: 'no port to advertise' }),
      stop() {},
    };
  }

  const handle = {
    transport: 'none',
    registered: false,
    child: null,
    service: null,
    bonjour: null,
    error: null,
    args: buildDnsSdArgs({ port, token, name }),
    stop: () => {},
    whenRegistered: null,
  };

  let settle = () => {};
  handle.whenRegistered = new Promise((resolve) => {
    let settled = false;
    settle = (result) => {
      if (settled) return;
      settled = true;
      handle.registered = result.ok === true;
      resolve(result);
    };
  });

  let stopped = false;
  let confirmTimer = null;
  const clearConfirmTimer = () => {
    if (confirmTimer) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
  };

  /**
   * Last resort when Apple's responder is unreachable: publish through the pure-JS library. We can NOT
   * confirm this registration (that is the whole bug), so it always resolves `ok:false` with a detail
   * explaining the degraded state — the caller turns that into a visible warning.
   */
  const fallbackToBonjour = (reason) => {
    try {
      const makeBonjour =
        opts.bonjourFactory ||
        (() => {
          const { Bonjour } = require('bonjour-service');
          return new Bonjour();
        });
      handle.bonjour = makeBonjour();
      handle.service = handle.bonjour.publish(buildAdvertiseConfig({ port, token, name }));
      handle.transport = 'bonjour-service';
      settle({
        ok: false,
        transport: 'bonjour-service',
        detail: `${reason}; fell back to the pure-JS responder, whose registration cannot be confirmed on macOS`,
      });
    } catch (error) {
      handle.error = error;
      handle.transport = 'none';
      settle({ ok: false, transport: 'none', detail: `${reason}; fallback responder also failed: ${error.message}` });
    }
  };

  // Retract any advert orphaned by a previous crash BEFORE registering, so the network never carries
  // two `_dunbarsync._tcp` records (one of them pointing at a dead port).
  reapOrphanedAdvertisements(opts.execFileSyncFn);

  let child = null;
  try {
    const spawnFn = opts.spawnFn || require('node:child_process').spawn;
    child = spawnFn(DNS_SD_BIN, handle.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (error) {
    fallbackToBonjour(`could not spawn ${DNS_SD_BIN}: ${error.message}`);
    handle.stop = () => {
      if (stopped) return;
      stopped = true;
      stopBonjour();
    };
    return handle;
  }

  handle.child = child;
  handle.transport = 'dns-sd';

  const onStdout = (chunk) => {
    if (!REGISTERED_PATTERN.test(String(chunk))) return;
    clearConfirmTimer();
    settle({ ok: true, transport: 'dns-sd', detail: 'system mDNSResponder confirmed the registration' });
  };
  if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', onStdout);

  let stderrTail = '';
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (chunk) => {
      stderrTail = String(chunk).trim().slice(0, 200);
    });
  }

  // A spawn-level failure (`dns-sd` missing) surfaces as an async 'error' event rather than a throw.
  if (typeof child.on === 'function') {
    child.on('error', (err) => {
      if (stopped) return;
      handle.child = null;
      clearConfirmTimer();
      fallbackToBonjour(`${DNS_SD_BIN} failed to start (${err && err.message ? err.message : err})`);
    });
    // Exiting before confirmation means the registration never took (e.g. a fatal name conflict).
    child.on('exit', (code, signal) => {
      if (stopped) return;
      handle.child = null;
      clearConfirmTimer();
      settle({
        ok: false,
        transport: 'dns-sd',
        detail: `${DNS_SD_BIN} exited before confirming registration (code=${code} signal=${signal})${stderrTail ? ` — ${stderrTail}` : ''}`,
      });
    });
  }

  // Keep the child running past this deadline (it may still register late), but stop CLAIMING success:
  // an unconfirmed advert is exactly the silent failure this rewrite exists to eliminate. Deliberately
  // NOT unref'd — an unref'd timer never fires in a process with an otherwise-idle loop, which would
  // leave `whenRegistered` pending forever. It always clears itself on confirmation, exit, or stop().
  confirmTimer = setTimeout(() => {
    confirmTimer = null;
    settle({
      ok: false,
      transport: 'dns-sd',
      detail: `no registration confirmation from ${DNS_SD_BIN} within ${confirmTimeoutMs}ms`,
    });
  }, confirmTimeoutMs);

  function stopBonjour() {
    try {
      if (handle.service && typeof handle.service.stop === 'function') handle.service.stop();
    } catch {
      // already stopping
    }
    try {
      if (handle.bonjour && typeof handle.bonjour.unpublishAll === 'function') {
        handle.bonjour.unpublishAll(() => {
          try {
            if (typeof handle.bonjour.destroy === 'function') handle.bonjour.destroy();
          } catch {
            // responder already gone
          }
        });
      } else if (handle.bonjour && typeof handle.bonjour.destroy === 'function') {
        handle.bonjour.destroy();
      }
    } catch {
      // responder already gone
    }
  }

  handle.stop = () => {
    if (stopped) return;
    stopped = true;
    clearConfirmTimer();
    // Killing the child is what RETRACTS the registration from Apple's responder (verified: the service
    // disappears from `dns-sd -B` immediately after the process dies).
    try {
      if (child && typeof child.kill === 'function' && child.killed !== true) child.kill('SIGTERM');
    } catch {
      // already gone
    }
    stopBonjour();
    settle({ ok: false, transport: handle.transport, detail: 'stopped before registration was confirmed' });
  };

  return handle;
}

/**
 * A single-slot holder for the reusable server's advert that guarantees the LIVE advert always names
 * the port the server is ACTUALLY bound to.
 *
 * WHY THIS EXISTS: an advert is published once, from the port known at start-up. If the server ever
 * re-binds (an EADDRINUSE fallback, a restart of the reusable server), an advert left pointing at the
 * OLD port is worse than no advert at all — the phone's discovery resolves it, dials a dead socket, and
 * reports "Couldn't reach your Mac" while a perfectly healthy server sits on another port. So the
 * caller drives this on every bind and it re-publishes whenever the port (or token) actually moved,
 * while staying a cheap no-op when nothing changed (re-registering on every call would churn the system
 * responder and blank the service off the network between retractions).
 *
 * `ensure()` returns `{ handle, changed }` — `changed` is true only when a NEW registration was
 * started, so the caller attaches its confirmation logging exactly once per real advert.
 *
 * `opts.advertiseFn` is injectable so the whole lifecycle is testable without multicast.
 */
function createSyncAdvertiser(opts = {}) {
  const advertise = opts.advertiseFn || advertiseSyncService;
  let handle = null;
  let advertisedPort = 0;
  let advertisedToken = null;

  const stop = () => {
    if (handle) {
      try {
        handle.stop();
      } catch {
        // advertiser already torn down / never published
      }
    }
    handle = null;
    advertisedPort = 0;
    advertisedToken = null;
  };

  return {
    /** The port currently on the wire (0 when nothing is advertised) — the assertion tests hang off. */
    get advertisedPort() {
      return advertisedPort;
    },
    get handle() {
      return handle;
    },
    ensure({ port, token, name } = {}) {
      if (handle && advertisedPort === port && advertisedToken === token) {
        return { handle, changed: false };
      }
      stop();
      handle = advertise({ port, token, name });
      advertisedPort = port;
      advertisedToken = token;
      return { handle, changed: true };
    },
    stop,
  };
}

module.exports = {
  SERVICE_TYPE,
  SERVICE_PROTOCOL,
  SYNC_MDNS_FULLTYPE,
  DEFAULT_SERVICE_NAME,
  DNS_SD_BIN,
  DEFAULT_CONFIRM_TIMEOUT_MS,
  buildAdvertiseConfig,
  buildDnsSdArgs,
  reapOrphanedAdvertisements,
  advertiseSyncService,
  createSyncAdvertiser,
};
