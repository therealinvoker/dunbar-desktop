'use strict';

// Rotating, size-capped JSON-lines writer for one diagnostics SESSION.
//
// Format is JSON Lines on purpose: one self-describing record per line, so the log is trivially
// greppable (`grep '"t":"proc"' metrics-000.jsonl`), trivially chartable (`jq -c`), and safe to
// truncate at any point — a half-written tail costs you one line, not the file.
//
// Layout under ~/Library/Application Support/Dunbar/diagnostics/:
//   session-2026-08-07T05-40-12-004321/
//     metrics-000.jsonl        ← rotates to -001, -002, … at maxPartBytes; oldest parts pruned
//     appview-2026-…-.cpuprofile
//     main-2026-…-.cpuprofile
//
// The rotation/pruning DECISIONS are pure functions exported alongside the writer so the "does this
// actually stay bounded" question is answered by unit tests rather than by watching a disk fill up.

const fs = require('node:fs');
const path = require('node:path');

/** Filesystem-safe compact ISO stamp: 2026-08-07T05-40-12-123Z → sorts lexicographically by time. */
function stamp(date) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** Directory name for a session. Includes the pid so two Dunbars can never share a session dir. */
function sessionDirName(date, pid) {
  return `session-${stamp(date)}-${String(pid).padStart(6, '0')}`;
}

/** Metrics part file name for a rotation index (zero-padded so lexical order = chronological order). */
function partFileName(index) {
  return `metrics-${String(index).padStart(3, '0')}.jsonl`;
}

/** File name for a captured V8 CPU profile. `.cpuprofile` is what Chrome DevTools' import expects. */
function profileFileName(label, date) {
  const safeLabel = String(label || 'profile').replace(/[^a-z0-9_-]+/gi, '-');
  return `${safeLabel}-${stamp(date)}.cpuprofile`;
}

/** True when appending `nextBytes` to a part that already holds `bytesInPart` should start a new part. */
function shouldRotate(bytesInPart, nextBytes, maxPartBytes) {
  if (bytesInPart <= 0) return false; // never rotate an empty part — a huge single record still lands
  return bytesInPart + nextBytes > maxPartBytes;
}

/**
 * Which of `names` to delete so at most `keep` survive. Names are assumed to sort lexicographically in
 * chronological order (which is why both name builders above zero-pad and use a sortable stamp).
 *
 * @param {string[]} names
 * @param {number} keep
 * @returns {string[]} the names to remove, oldest first
 */
function namesToPrune(names, keep) {
  if (!Array.isArray(names) || keep < 0) return [];
  const sorted = [...names].sort();
  const excess = sorted.length - keep;
  return excess > 0 ? sorted.slice(0, excess) : [];
}

/**
 * Open a session directory and return a writer.
 *
 * Writes are synchronous by design. The volume is tiny (a couple of records per second at the default
 * sample interval, nothing at all when idle) and a diagnostics log is only worth having if it survives
 * the crash/force-quit that usually ends a runaway-CPU session — an async buffer would lose exactly
 * the last few seconds you care about.
 *
 * @param {{ baseDir: string, pid?: number, now?: () => Date, maxPartBytes?: number, maxParts?: number, keepSessions?: number }} opts
 */
function createSessionWriter(opts) {
  const {
    baseDir,
    pid = process.pid,
    now = () => new Date(),
    maxPartBytes = 8 * 1024 * 1024,
    maxParts = 8,
    keepSessions = 5,
  } = opts;

  fs.mkdirSync(baseDir, { recursive: true });

  // Prune previous sessions BEFORE creating this one, so `keepSessions` counts this session too.
  try {
    const existing = fs
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('session-'))
      .map((e) => e.name);
    for (const name of namesToPrune(existing, Math.max(0, keepSessions - 1))) {
      fs.rmSync(path.join(baseDir, name), { recursive: true, force: true });
    }
  } catch {
    // Pruning is housekeeping — a failure must never stop us from recording the session we came for.
  }

  const dir = path.join(baseDir, sessionDirName(now(), pid));
  fs.mkdirSync(dir, { recursive: true });

  let partIndex = 0;
  let bytesInPart = 0;
  let fd = fs.openSync(path.join(dir, partFileName(partIndex)), 'a');
  let closed = false;

  function prunePartsOnDisk() {
    try {
      const parts = fs.readdirSync(dir).filter((n) => /^metrics-\d+\.jsonl$/.test(n));
      for (const name of namesToPrune(parts, maxParts)) fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      // best-effort housekeeping
    }
  }

  function rotate() {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
    partIndex += 1;
    bytesInPart = 0;
    fd = fs.openSync(path.join(dir, partFileName(partIndex)), 'a');
    prunePartsOnDisk();
  }

  return {
    dir,
    /**
     * Append one record. A wall-clock `at` is stamped here unless the caller supplied one, so every
     * line in the file is independently interpretable without reading the session header.
     * @param {object} record
     */
    write(record) {
      if (closed) return;
      let line;
      try {
        line = `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`;
      } catch {
        // A record that can't be serialized is a bug in the caller, not a reason to lose the session.
        line = `${JSON.stringify({ at: new Date().toISOString(), t: 'error', detail: 'unserializable record' })}\n`;
      }
      const bytes = Buffer.byteLength(line);
      if (shouldRotate(bytesInPart, bytes, maxPartBytes)) rotate();
      try {
        fs.writeSync(fd, line);
        bytesInPart += bytes;
      } catch {
        // A failed write (disk full, fd revoked) must never take the app down.
      }
    },
    /**
     * Write a captured `.cpuprofile` into the session directory.
     * @param {string} label e.g. 'appview' | 'main' | 'shell'
     * @param {string} json the serialized Profiler.Profile
     * @returns {string | null} absolute path, or null if the write failed
     */
    writeProfile(label, json) {
      if (closed) return null;
      const file = path.join(dir, profileFileName(label, now()));
      try {
        fs.writeFileSync(file, json);
        return file;
      } catch {
        return null;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    },
  };
}

module.exports = {
  stamp,
  sessionDirName,
  partFileName,
  profileFileName,
  shouldRotate,
  namesToPrune,
  createSessionWriter,
};
