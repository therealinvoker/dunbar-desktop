'use strict';

// Bonjour/mDNS advertising for the "Sync devices" LAN server.
//
// WHY: the QR/deep-link bakes in a single host address chosen by `detectLanIPv4()` (the FIRST
// non-internal IPv4), which can be a VPN/Docker/`utun` address the phone can't route to — producing
// the "Couldn't reach the other device" failure. When a sync session is live we ALSO publish a
// `_dunbarsync._tcp` service on the LAN carrying the session PORT + one-time TOKEN in its TXT record.
// The iPhone browses for that service and resolves the Mac's REAL reachable address at connect time,
// so it no longer depends on a possibly-stale baked-in IP.
//
// Chosen lib: `bonjour-service` — a well-maintained, pure-JS (zero native build) mDNS/DNS-SD
// implementation, so it adds no `electron-rebuild` burden on the Node/Electron side.
//
// This is an ADDITIVE reachability aid: it is best-effort. If the mDNS lib is missing or a publish
// fails, we log and hand back a no-op handle so the QR/deep-link path keeps working unchanged.

// bonjour-service composes the DNS-SD service type from `type` + `protocol`: `_dunbarsync._tcp`.
const SERVICE_TYPE = 'dunbarsync';
const SERVICE_PROTOCOL = 'tcp';
// The full DNS-SD type the phone browses for (kept in sync with dunbar-app's full-db-wire).
const SYNC_MDNS_FULLTYPE = `_${SERVICE_TYPE}._${SERVICE_PROTOCOL}`;

/**
 * Build the config object handed to `bonjour.publish()`. Pure + dependency-free so it can be unit
 * tested without the mDNS library. The one-time session token goes in the TXT record so the phone can
 * confirm it discovered THIS session (and ignore any stale/foreign advertisement).
 */
function buildAdvertiseConfig({ port, token, name = 'Dunbar (Mac)' } = {}) {
  return {
    name,
    type: SERVICE_TYPE,
    protocol: SERVICE_PROTOCOL,
    port,
    txt: { token: String(token || ''), v: '1' },
  };
}

/**
 * Publish the sync service on the LAN. Returns a handle with `stop()` (idempotent) that unpublishes
 * and tears down the mDNS responder. Never throws — a publish failure yields a no-op handle carrying
 * the caught `error` so callers can log it, because mDNS is an additive fallback, not a hard
 * dependency of the sync session.
 *
 * `opts.bonjourFactory` is injectable so tests can drive the lifecycle without the real library.
 */
function advertiseSyncService(opts = {}) {
  const { port, token, name } = opts;
  if (!port) return { stop() {}, service: null };

  let bonjour = null;
  let service = null;
  try {
    const makeBonjour =
      opts.bonjourFactory ||
      (() => {
        const { Bonjour } = require('bonjour-service');
        return new Bonjour();
      });
    bonjour = makeBonjour();
    service = bonjour.publish(buildAdvertiseConfig({ port, token, name }));
  } catch (error) {
    return { stop() {}, service: null, error };
  }

  let stopped = false;
  return {
    service,
    bonjour,
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        if (service && typeof service.stop === 'function') service.stop();
      } catch {
        // already stopping
      }
      try {
        if (bonjour && typeof bonjour.unpublishAll === 'function') {
          bonjour.unpublishAll(() => {
            try {
              if (typeof bonjour.destroy === 'function') bonjour.destroy();
            } catch {
              // responder already gone
            }
          });
        } else if (bonjour && typeof bonjour.destroy === 'function') {
          bonjour.destroy();
        }
      } catch {
        // responder already gone
      }
    },
  };
}

module.exports = {
  SERVICE_TYPE,
  SERVICE_PROTOCOL,
  SYNC_MDNS_FULLTYPE,
  buildAdvertiseConfig,
  advertiseSyncService,
};
