'use strict';

// THE PAIRED PHONE'S PORT — read/write of the one file that keeps a pairing alive across restarts.
//
// A paired phone stores `last_known_port` at pairing time and dials it directly on every call-home. If
// the desktop binds a different port on its next launch, that fast path hits a dead socket and the
// phone can only recover through mDNS — or, when discovery doesn't resolve, not at all ("Couldn't reach
// your Mac", then a manual QR re-pair). So the desktop persists the port it bound and prefers it next
// launch. This module is that persistence, split out of `main.js` so the read/write/validate rules are
// unit-testable without Electron.
//
// Permission-free by construction: the caller passes Dunbar's OWN userData directory and nothing here
// ever reaches outside it. Every operation is best-effort — a persistence failure must degrade to "pick
// a fresh port and rely on mDNS", never to a crashed launch.

const fs = require('node:fs');
const path = require('node:path');

/** File under userData holding the last successfully bound sync port, as decimal text. */
const SYNC_PORT_FILENAME = 'sync-server-port';

/** Owner-only: the port is a weak locator, but there is no reason for other users to read Dunbar's. */
const SYNC_PORT_FILE_MODE = 0o600;

/**
 * Ports the OS hands out for OUTBOUND connections (macOS: `net.inet.ip.portrange.first`..`last`).
 * A port minted by `listen(0)` lands in here, which is exactly why a "stable" port keeps getting
 * squatted: any process opening a socket can be handed it while Dunbar is closed. Recorded so callers
 * can warn about a persisted port that is inherently re-stealable.
 */
const EPHEMERAL_PORT_FLOOR = 49152;
const MAX_PORT = 65535;

/** Absolute path of the persisted-port file inside the caller's userData directory. */
function syncPortPath(userDataDir) {
  return path.join(userDataDir, SYNC_PORT_FILENAME);
}

/** True for a value that can actually be bound — the gate on both the read and the write path. */
function isBindablePort(port) {
  return Number.isInteger(port) && port > 0 && port <= MAX_PORT;
}

/** True when `port` sits in the OS ephemeral range, i.e. the OS may hand it to another process. */
function isEphemeralRangePort(port) {
  return isBindablePort(port) && port >= EPHEMERAL_PORT_FLOOR;
}

/**
 * The port to PREFER at startup, or `undefined` when there is nothing usable on disk (first run, an
 * unreadable file, or garbage). `undefined` means "bind fresh and record what you got" — never an error:
 * a missing preference costs the phone one mDNS rediscovery, while a throw here would cost the launch.
 */
function readPreferredSyncPort(userDataDir) {
  try {
    const saved = parseInt(fs.readFileSync(syncPortPath(userDataDir), 'utf8').trim(), 10);
    if (isBindablePort(saved)) return saved;
  } catch {
    // no saved port yet (first run) or unreadable/malformed — caller binds fresh and records it
  }
  return undefined;
}

/**
 * Persist the ACTUAL bound port so the next launch prefers it. Returns true when it reached disk.
 *
 * Callers should write on EVERY successful bind, not only on a change: a write that is skipped because
 * "the port didn't move" is indistinguishable from a file that was never created, and the latter is how
 * a pairing quietly loses its port. Writing unconditionally makes the file self-healing.
 */
function writePreferredSyncPort(userDataDir, port) {
  if (!isBindablePort(port)) return false;
  try {
    fs.writeFileSync(syncPortPath(userDataDir), String(port), {
      encoding: 'utf8',
      mode: SYNC_PORT_FILE_MODE,
    });
    return true;
  } catch {
    // couldn't persist (harmless) — we may re-pick a port next launch, and mDNS still bridges the gap
    return false;
  }
}

/**
 * The line to log for a persist. Split from the write so the wording — the breadcrumb that later
 * explains a "phone can't reach the Mac" report — is pinned by a test instead of drifting.
 *
 * A CHANGE is phrased as the pairing-breaking event it is; an unchanged rewrite stays quiet-toned so it
 * doesn't cry wolf on every launch.
 */
function describePersistedSyncPort(port, previousPort) {
  if (!isBindablePort(previousPort)) {
    return `[sync] persisted sync port ${port} (first run / no previous port) at userData/${SYNC_PORT_FILENAME}`;
  }
  if (previousPort === port) {
    return `[sync] persisted sync port ${port} (unchanged) at userData/${SYNC_PORT_FILENAME}`;
  }
  return (
    `[sync] persisted sync port ${previousPort} → ${port} at userData/${SYNC_PORT_FILENAME} — ` +
    `any phone paired against ${previousPort} now depends on mDNS to find this Mac`
  );
}

module.exports = {
  SYNC_PORT_FILENAME,
  SYNC_PORT_FILE_MODE,
  EPHEMERAL_PORT_FLOOR,
  MAX_PORT,
  syncPortPath,
  isBindablePort,
  isEphemeralRangePort,
  readPreferredSyncPort,
  writePreferredSyncPort,
  describePersistedSyncPort,
};
