'use strict';

// Snapshot the phone's database to disk during a converge, BEFORE anything local touches it.
//
// WHY THIS EXISTS: the phone holds the only surviving copy of many people's real last-contact dates.
// The desktop's post-sync repair pass (`reconcileImportedTouchpoints`) rewrites them, and there is no
// undo. A converge is the one moment the phone's untouched bytes exist on this Mac — `fetchFullDb`
// has returned the complete image and `appdb.hydrateFromBytes` hasn't run yet. We spend that moment
// writing the bytes out verbatim, so a bad repair pass is always recoverable.
//
// Two hard rules:
//   1. This must run BEFORE hydrate (the caller in main.js owns that ordering; `savePhoneSnapshot` is
//      synchronous so nothing can interleave between the write and the hydrate that follows).
//   2. A backup failure must NEVER break a sync. Every I/O path here is wrapped — a full disk, a
//      read-only directory, or a failed prune degrades to a log line and the converge continues.
//
// The file is the raw fetched image, byte-for-byte what `hydrateFromBytes` consumes, so restoring is
// just copying it over `~/Library/Application Support/Dunbar/dunbar.db` with the app closed.

const fs = require('node:fs');
const path = require('node:path');

/** How many phone snapshots to keep. At ~6.7 MB each this caps the directory at roughly 35 MB. */
const DEFAULT_KEEP = 5;

const FILE_PREFIX = 'phone-';
const FILE_SUFFIX = '.sqlite';

// `phone-2026-07-28T04-33-01-123Z.sqlite` — an ISO 8601 timestamp with `:`/`.` swapped for `-` so the
// name is safe in every shell, Finder, and archive tool. Digit-for-digit fixed width, so plain
// lexicographic order IS chronological order (which is what the pruner relies on).
const FILE_NAME_RE = /^phone-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.sqlite$/;

/** Filename for a snapshot taken at `date` (defaults to now). See FILE_NAME_RE for the shape. */
function backupFileName(date = new Date()) {
  const stamp = date.toISOString().replace(/:/g, '-').replace(/\./g, '-');
  return `${FILE_PREFIX}${stamp}${FILE_SUFFIX}`;
}

/** True for names this module produced — so pruning can never delete a file it didn't write. */
function isBackupFileName(name) {
  return typeof name === 'string' && FILE_NAME_RE.test(name);
}

/**
 * Which of `names` should be deleted to keep only the `keep` most recent snapshots. Names that don't
 * match our own pattern are ignored entirely (a stray file in the directory is never a prune target).
 * Pure — the caller does the unlinking.
 */
function selectBackupsToPrune(names, keep = DEFAULT_KEEP) {
  const limit = Number.isFinite(keep) && keep > 0 ? Math.trunc(keep) : DEFAULT_KEEP;
  const mine = (Array.isArray(names) ? names : []).filter(isBackupFileName).sort();
  return mine.slice(0, Math.max(0, mine.length - limit));
}

/**
 * Delete every snapshot beyond the `keep` most recent. Best-effort at every step: an unreadable
 * directory or an unlink failure is logged and skipped, never thrown.
 */
function pruneBackups(dir, keep = DEFAULT_KEEP, log = console) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    log.warn(`[sync] backup prune skipped — cannot list ${dir}: ${(err && err.message) || err}`);
    return [];
  }
  const pruned = [];
  for (const name of selectBackupsToPrune(names, keep)) {
    try {
      fs.unlinkSync(path.join(dir, name));
      pruned.push(name);
    } catch (err) {
      log.warn(`[sync] backup prune failed for ${name}: ${(err && err.message) || err}`);
    }
  }
  if (pruned.length > 0) {
    log.log(`[sync] backup pruned ${pruned.length} old snapshot(s), keeping the newest ${keep}`);
  }
  return pruned;
}

/**
 * Write the phone's freshly fetched bytes to `dir` as a timestamped snapshot, then prune old ones.
 * Synchronous on purpose: the caller must be able to say the file exists BEFORE hydrate begins.
 *
 * Never throws. Returns the written path on success, or null if anything went wrong (already logged).
 *
 * `onPhase(name, ms)` is OPTIONAL instrumentation (see lib/syncPhaseTimer.js): this write sits inside
 * the window the phone times for its push, so the caller needs to know what share of it the backup
 * costs before deciding whether moving the write off the critical path would buy anything. Purely
 * observational — a throwing/absent callback changes nothing about the backup itself.
 *
 * @param {{ dir:string, bytes:Buffer, now?:Date, keep?:number, log?:Console,
 *           onPhase?:(name:string, ms:number) => void }} params
 * @returns {string|null}
 */
function savePhoneSnapshot({
  dir,
  bytes,
  now = new Date(),
  keep = DEFAULT_KEEP,
  log = console,
  onPhase = null,
}) {
  const mark = (name, startedAt) => {
    if (typeof onPhase !== 'function') return;
    try {
      onPhase(name, Number(process.hrtime.bigint()) / 1e6 - startedAt);
    } catch {
      // instrumentation must never break a backup
    }
  };
  const clock = () => Number(process.hrtime.bigint()) / 1e6;
  try {
    if (!bytes || bytes.length === 0) {
      log.warn('[sync] backup skipped — no bytes fetched from the phone');
      return null;
    }
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, backupFileName(now));
    const writeStartedAt = clock();
    fs.writeFileSync(file, bytes);
    // Verify what actually landed: a short write (full disk) would otherwise leave a truncated file
    // that LOOKS like a backup until the day someone needs it.
    const written = fs.statSync(file).size;
    mark('backupWrite', writeStartedAt);
    if (written !== bytes.length) {
      log.warn(`[sync] backup SIZE MISMATCH — wrote ${written} bytes, fetched ${bytes.length}: ${file}`);
    } else {
      log.log(`[sync] backup saved phone DB (${bytes.length} bytes) → ${file}`);
    }
    const pruneStartedAt = clock();
    pruneBackups(dir, keep, log);
    mark('backupPrune', pruneStartedAt);
    return file;
  } catch (err) {
    log.warn(`[sync] backup FAILED (sync continues): ${(err && err.message) || err}`);
    return null;
  }
}

module.exports = {
  DEFAULT_KEEP,
  backupFileName,
  isBackupFileName,
  selectBackupsToPrune,
  pruneBackups,
  savePhoneSnapshot,
};
