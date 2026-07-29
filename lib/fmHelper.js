'use strict';

// Thin wrapper around the native `fm-extractor` Swift helper (native/fm-helper) — the FIRST
// child_process in the desktop main. It wraps Apple's on-device FoundationModels framework:
//
//   fm-extractor --availability   -> one JSON line { available, reason, detail, enableSteps }, exit 0
//   fm-extractor --jsonl          -> stream {"id","text"} lines in, one result JSON line out each
//
// WS-A wires ONLY the `--availability` path (checkAvailability), used by the `check-apple-
// intelligence` IPC to drive the Assistant prereq badge + the Discover gate. The `--jsonl`
// extraction path is left as a clearly-marked seam (`runJsonl`) for WS-E's background Discover job.
//
// Everything here is small, pure-ish, and dependency-injectable (binaryPath + spawnImpl) so it is
// unit-testable without spawning the real (heavy, hardware-gated) binary — see test/fmHelper.test.js.

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

// Electron's `app` is only present in the packaged/dev main process. Requiring 'electron' from plain
// Node (e.g. `node --test`) yields the binary path string, whose `.app` is undefined — so this
// degrades to "not packaged" (dev binary path) without throwing.
let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch {
  electronApp = null;
}

// Dev: the SwiftPM release product. `.build/release` is a stable symlink SwiftPM maintains to the
// arch-specific release dir, so this path is correct regardless of the host architecture.
const DEV_BINARY = path.join(__dirname, '..', 'native', 'fm-helper', '.build', 'release', 'fm-extractor');

// Availability is a fast local query, but the model can be mid-download; keep a generous ceiling so a
// slow first call still resolves rather than hanging the IPC forever.
const AVAILABILITY_TIMEOUT_MS = 15000;

/** True when running inside a packaged Electron app (binary lives in Contents/Resources). */
function isPackaged() {
  return Boolean(electronApp && electronApp.isPackaged);
}

/** Packaged binary location: Contents/Resources/fm-helper/fm-extractor (see electron-builder.cjs). */
function prodBinary() {
  const base = process.resourcesPath || '';
  return path.join(base, 'fm-helper', 'fm-extractor');
}

/**
 * Resolve the `fm-extractor` path for the current context: the SwiftPM release product in dev, the
 * `extraResources`-embedded binary when packaged.
 * @param {{ packaged?: boolean }} [o]
 */
function resolveBinaryPath({ packaged = isPackaged() } = {}) {
  return packaged ? prodBinary() : DEV_BINARY;
}

/** Does the helper binary exist + is it a file we can see? Never throws. */
function binaryExists(binaryPath = resolveBinaryPath()) {
  try {
    return fs.existsSync(binaryPath);
  } catch {
    return false;
  }
}

/** Build a uniform "unavailable" availability result (same shape the Swift helper emits). */
function unavailable(reason, detail, enableSteps = null) {
  return { available: false, reason, detail, enableSteps };
}

/**
 * Parse a single availability JSON line from the helper into the canonical shape. Returns null when
 * the string isn't valid JSON or lacks a boolean `available` (so callers can map to a clean error).
 * @param {string} jsonStr
 * @returns {{ available: boolean, reason: string|null, detail: string|null, enableSteps: string|null } | null}
 */
function parseAvailability(jsonStr) {
  let obj;
  try {
    obj = JSON.parse(jsonStr);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || typeof obj.available !== 'boolean') return null;
  return {
    available: obj.available,
    reason: typeof obj.reason === 'string' ? obj.reason : null,
    detail: typeof obj.detail === 'string' ? obj.detail : null,
    enableSteps: typeof obj.enableSteps === 'string' ? obj.enableSteps : null,
  };
}

/** The first non-empty, JSON-looking line of stdout (the helper prints logs to stderr, JSON to stdout). */
function firstJsonLine(stdout) {
  if (typeof stdout !== 'string') return null;
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('{')) return line;
  }
  return null;
}

/**
 * Spawn the helper with `args`, collect stdout/stderr, enforce a timeout, and resolve a plain
 * `{ code, stdout, stderr, timedOut }`. Rejects only on a spawn/`error` event (binary not
 * executable, ENOENT racing the exists check, …). Injecting `spawnImpl` keeps this unit-testable.
 *
 * @param {string[]} args
 * @param {{ binaryPath?: string, input?: string, timeoutMs?: number, spawnImpl?: typeof spawn }} [o]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runHelper(args, { binaryPath = resolveBinaryPath(), input, timeoutMs, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(binaryPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, timeoutMs);
    }

    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, stdout, stderr, timedOut });
    });

    // Availability takes no stdin; still close it so the child never blocks on a read.
    if (child.stdin) {
      try {
        if (input != null) child.stdin.write(input);
        child.stdin.end();
      } catch {
        /* ignore — the child may have exited already */
      }
    }
  });
}

/**
 * Query Apple Intelligence availability by spawning `fm-extractor --availability`. Always resolves
 * (never rejects) with the canonical `{ available, reason, detail, enableSteps }` shape — every
 * failure mode (missing binary, spawn error, timeout, unparseable output) maps to a distinct
 * `available:false` reason so the UI can guide the user.
 *
 * @param {{ binaryPath?: string, timeoutMs?: number, spawnImpl?: typeof spawn }} [o]
 * @returns {Promise<{ available: boolean, reason: string|null, detail: string|null, enableSteps: string|null }>}
 */
async function checkAvailability({
  binaryPath = resolveBinaryPath(),
  timeoutMs = AVAILABILITY_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  if (!binaryExists(binaryPath)) {
    return unavailable(
      'helper-missing',
      'The Apple Intelligence helper is not installed in this build.',
      'Rebuild the helper with scripts/build-fm-helper.sh (dev), or reinstall Dunbar (packaged).',
    );
  }

  let result;
  try {
    result = await runHelper(['--availability'], { binaryPath, timeoutMs, spawnImpl });
  } catch (err) {
    return unavailable(
      'spawn-error',
      `Couldn't run the Apple Intelligence helper: ${err && err.message ? err.message : String(err)}`,
    );
  }

  if (result.timedOut) {
    return unavailable(
      'timeout',
      'The Apple Intelligence check timed out. The on-device model may still be downloading.',
    );
  }

  const line = firstJsonLine(result.stdout);
  const parsed = line ? parseAvailability(line) : null;
  if (!parsed) {
    return unavailable(
      'bad-output',
      'The Apple Intelligence helper returned an unexpected response.',
    );
  }
  return parsed;
}

/**
 * WS-E SEAM — stream candidate messages through `fm-extractor --jsonl`.
 *
 * The background Discover job (WS-E) will feed `{ id, text }` lines to the helper's stdin and read
 * one `{ id, ok, extraction, ms }` line back per candidate, then hand the results to the shared
 * guards (lib/assistantGuards.js). WS-A only needs the `--availability` path wired end-to-end, so
 * this is intentionally left unimplemented — `runHelper(['--jsonl'], { input, … })` is the plumbing
 * to build on. Throwing (rather than silently no-op'ing) makes an accidental early call obvious.
 */
async function runJsonl() {
  throw new Error(
    'fmHelper.runJsonl is not implemented yet (WS-E owns the Discover/extraction path; ' +
      'build it on runHelper([\'--jsonl\'], { input })).',
  );
}

module.exports = {
  DEV_BINARY,
  AVAILABILITY_TIMEOUT_MS,
  isPackaged,
  prodBinary,
  resolveBinaryPath,
  binaryExists,
  parseAvailability,
  firstJsonLine,
  runHelper,
  checkAvailability,
  runJsonl,
};
