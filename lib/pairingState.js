'use strict';

// Is a phone PAIRED with this Mac? — the pure predicate behind the left-rail invite's QR↔badge swap.
//
// A converge/push (the phone scanned this Mac's Sync QR and synced) always writes the phone's bytes to
// a timestamped snapshot under userData/backups BEFORE hydrate (see lib/phoneBackup.js). That snapshot
// is therefore the durable, permission-free proof that a pairing sync has happened at least once — it
// survives restarts and needs no live socket. So "paired" == "at least one phone snapshot exists".
//
// This module is the SIDE-EFFECT-FREE half: given the directory listing, decide paired-or-not by
// reusing phoneBackup's own filename matcher (so a stray file in backups/ is never mistaken for one).
// main.js reads the directory and passes the names in; the fs read stays out of here so it's testable
// under `node --test` with plain arrays.

const { isBackupFileName } = require('./phoneBackup');

/**
 * True when any of `names` is a phone snapshot this app wrote — i.e. a phone has paired + synced.
 * Non-array / empty input → false (first run, no backups directory yet).
 *
 * @param {string[]} names  directory entries from userData/backups
 * @returns {boolean}
 */
function pairedFromSnapshotNames(names) {
  return (Array.isArray(names) ? names : []).some((name) => isBackupFileName(name));
}

module.exports = {
  pairedFromSnapshotNames,
};
