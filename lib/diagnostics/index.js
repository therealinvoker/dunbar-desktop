'use strict';

// Opt-in performance diagnostics for the Dunbar desktop app — the Electron wiring layer.
//
// ── Why ────────────────────────────────────────────────────────────────────────────────────────────
// Two sustained-CPU incidents have now been diagnosed the slow way, by reasoning backwards from
// symptoms after the fact:
//   1. An app-view effect loop: a `?focus=new` deep-link effect re-fired forever because
//      `router.setParams({ focus: undefined })` doesn't clear the param on Expo Router web.
//   2. Duplicate-creation churn: the macOS Contacts self-update poll re-created emailless address-book
//      cards as new people every pass, taking the DB from ~4k to ~14k rows.
// Both are trivially visible IF something was recording at the time. Nothing was. This module is that
// something: per-process CPU/memory sampling, on-demand and automatic V8 CPU profiles, and rate
// counters on the exact paths that have historically run away.
//
// ── How it's turned on ─────────────────────────────────────────────────────────────────────────────
//   DUNBAR_PROFILE=1 npm start          # record a session
//   ⌃⇧D                                 # capture a .cpuprofile of the app view right now
//   node scripts/diagnose.mjs           # read the newest session back
//
// ── Cost when off ──────────────────────────────────────────────────────────────────────────────────
// `parseDiagnosticsConfig` is read once at require time. With `enabled: false`, installEarly()/start()
// return immediately: ipcMain is not patched, appdb is not wrapped, no timers are created, the guest
// probe is not installed. The only residue on a hot path is the single boolean check inside
// `pollLog`, which runs a handful of times per self-update pass.
//
// ── Privacy ────────────────────────────────────────────────────────────────────────────────────────
// Counts, durations, pids, channel names, SQL SHAPES (literals stripped) and code stacks only. Bound
// parameters and IPC payloads are never read, never measured by content, and never written.

const os = require('node:os');
const path = require('node:path');

const { parseDiagnosticsConfig } = require('./config');
const {
  createCpuScaler,
  createSustainedCpuWatch,
  createRateTracker,
  breachingRows,
  createNonDecayWatch,
} = require('./detectors');
const { safeKey, parseSelfUpdateLine, parseStoreBumpMessage, redactStack } = require('./redact');
const { patchIpcMain, wrapAppDb, wrapWriteBridge } = require('./hooks');
const { createSessionWriter } = require('./writer');
const { captureRendererProfile, captureMainProfile } = require('./profiler');
const { isProfileCaptureCombo } = require('./shortcut');

const cfg = parseDiagnosticsConfig(process.env);

/** Electron's ProcessMetric.type → the role name used throughout the log and the summary. */
const TYPE_ROLES = {
  Browser: 'main',
  Tab: 'renderer',
  GPU: 'gpu',
  Utility: 'utility',
  Zygote: 'zygote',
  'Sandbox helper': 'sandbox',
  'Pepper Plugin': 'plugin',
  'Pepper Plugin Broker': 'plugin',
};

let writer = null;
let started = false;
let earlyInstalled = false;
let sampleTimer = null;
let flushTimer = null;
let captureInFlight = false;
let pollPasses = 0;

const ipcRates = createRateTracker({ topN: 16 });
const dbRates = createRateTracker({ topN: 16 });
const writeRates = createRateTracker({ topN: 12 });
const cpuWatch = createSustainedCpuWatch({
  thresholdPercent: cfg.cpuThresholdPercent,
  sustainMs: cfg.cpuSustainMs,
  cooldownMs: cfg.autoCaptureCooldownMs,
});
const contactCreateWatch = createNonDecayWatch({ minPasses: 3, minPerPass: 5 });

// Electron reports CPU normalized across the whole machine; every threshold in this file is expressed
// as "percent of ONE core", because that is the ceiling a single-threaded JS runaway can reach.
// Built in start() rather than at module scope so a normal (diagnostics-off) launch never even calls
// os.cpus().
let cpuScaler = null;

/** webContents.id → role ('appview' | 'shell'), so a `Tab` metric can be named, not just numbered. */
const contentsRoles = new Map();
let appViewContents = null;

/** True when this session is recording. Cheap enough to call from anywhere. */
function isEnabled() {
  return cfg.enabled;
}

/** The resolved configuration (read-only view, handy for logs/tests). */
function getConfig() {
  return { ...cfg };
}

/** Append one record to the session log, if a session is open. */
function record(rec) {
  if (writer) writer.write(rec);
}

/** Record + surface a threshold breach. These are the lines worth interrupting a quiet terminal for. */
function noteBreach(kind, detail) {
  record({ t: 'breach', kind, detail });
  console.warn(`[profile] BREACH ${kind}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

// ── Hot-path hooks (installed early, before main.js registers anything) ────────────────────────────

/**
 * Phase 1 of two. Call this immediately after main.js's require block and BEFORE any ipcMain handler
 * is registered — the IPC hook patches REGISTRATION, so anything registered earlier is invisible to it.
 * No-op (and nothing is patched, wrapped or allocated) when diagnostics are off.
 */
function installEarly() {
  if (!cfg.enabled || earlyInstalled) return;
  earlyInstalled = true;
  // eslint-disable-next-line global-require -- lazy so the pure modules stay requireable outside Electron
  const { ipcMain } = require('electron');
  patchIpcMain(ipcMain, ipcRates);
  wrapAppDb(require('../appdb'), dbRates);
  wrapWriteBridge(require('../mcpWriteBridge'), writeRates);
  console.log('[profile] diagnostics ARMED (DUNBAR_PROFILE=1) — IPC, DB and write-bridge counters installed');
}

// ── Session lifecycle ──────────────────────────────────────────────────────────────────────────────

/** Build the pid → role map for this sample from the webContents we've been told about. */
function pidRoles() {
  const map = new Map();
  // eslint-disable-next-line global-require
  const { webContents } = require('electron');
  let all = [];
  try {
    all = webContents.getAllWebContents();
  } catch {
    return map;
  }
  for (const contents of all) {
    try {
      if (contents.isDestroyed()) continue;
      const pid = contents.getOSProcessId();
      if (!pid) continue;
      map.set(pid, contentsRoles.get(contents.id) || (contents.getType() === 'webview' ? 'appview' : 'renderer'));
    } catch {
      // a webContents can die mid-iteration — skip it
    }
  }
  return map;
}

/**
 * One sampling tick: write a row per Electron process and feed the sustained-CPU watch.
 * `app.getAppMetrics()` is Chromium's own per-process accounting, which is why this covers the GPU and
 * utility processes too — "which process was hot" is answered without guessing.
 */
function sampleProcesses() {
  // eslint-disable-next-line global-require
  const { app } = require('electron');
  if (!cpuScaler) return;
  let metrics = [];
  try {
    metrics = app.getAppMetrics();
  } catch {
    return;
  }
  const atMs = Date.now();
  const roles = pidRoles();
  for (const m of metrics) {
    const role = roles.get(m.pid) || TYPE_ROLES[m.type] || String(m.type || 'unknown').toLowerCase();
    const raw = m.cpu && m.cpu.percentCPUUsage ? m.cpu.percentCPUUsage : 0;
    // `cpu` is percent of ONE core (what a pegged JS thread reaches); `cpuRaw` keeps Electron's own
    // machine-normalized number so the log stays honest about where the figure came from.
    const cpu = Math.round(cpuScaler.scale(raw) * 10) / 10;
    // Electron reports workingSetSize in KILOBYTES.
    const memMb = Math.round(((m.memory && m.memory.workingSetSize ? m.memory.workingSetSize : 0) / 1024) * 10) / 10;
    record({ t: 'proc', pid: m.pid, role, cpu, cpuRaw: Math.round(raw * 100) / 100, memMb });
    const breach = cpuWatch.note({ key: `${role}:${m.pid}`, cpuPercent: cpu, atMs });
    if (!breach) continue;
    noteBreach(
      'sustained-cpu',
      `${role} pid ${m.pid} held ${cpu}% of one core for ${Math.round(breach.sustainedMs / 1000)}s`,
    );
    if (cfg.autoCapture) {
      // Unattended spikes must self-document — this is the whole point of the threshold.
      captureProfile({ target: role === 'main' ? 'main' : m.pid, reason: 'sustained-cpu' });
    }
  }
}

/** Close one counter window: write every row, and loudly flag the ones over threshold. */
function flushCounters() {
  const atMs = Date.now();

  const ipc = ipcRates.flush(atMs);
  if (ipc) {
    record({ t: 'ipc', windowMs: ipc.windowMs, total: ipc.total, rows: ipc.rows, truncated: ipc.truncated });
    for (const row of breachingRows(ipc.rows, cfg.ipcRatePerSecWarn)) {
      noteBreach('ipc-rate', `${row.key} at ${row.ratePerSec}/s (${row.count} in ${Math.round(ipc.windowMs)}ms)`);
    }
  }

  const db = dbRates.flush(atMs);
  if (db) {
    record({ t: 'db', windowMs: db.windowMs, total: db.total, rows: db.rows, truncated: db.truncated });
    for (const row of breachingRows(db.rows, cfg.dbRatePerSecWarn)) {
      noteBreach('db-rate', `${row.ratePerSec}/s · ${row.key}`);
    }
  }

  const writes = writeRates.flush(atMs);
  if (writes) {
    record({ t: 'write', windowMs: writes.windowMs, total: writes.total, rows: writes.rows });
    for (const row of breachingRows(writes.rows, cfg.writeRatePerSecWarn)) {
      noteBreach('write-rate', `${row.key} at ${row.ratePerSec}/s (${row.count} writes)`);
    }
  }
}

/**
 * Phase 2 of two. Call once the app is ready and `userData` is resolvable. Opens the session
 * directory, writes the header, and starts the sampler + counter flush timers.
 *
 * @param {{ userDataDir: string, appVersion?: string }} opts
 * @returns {string | null} the session directory, or null when diagnostics are off
 */
function start({ userDataDir, appVersion = '' }) {
  if (!cfg.enabled || started) return writer ? writer.dir : null;
  started = true;
  cpuScaler = createCpuScaler({
    cpuCount: os.cpus().length,
    scaleByCores: cfg.cpuScaleByCores,
    onScaleDisabled: (raw) =>
      console.warn(
        `[profile] app.getAppMetrics() reported ${raw}% CPU for one process — this Electron already ` +
          'reports per-core values, so core rescaling is now OFF for this session.',
      ),
  });
  const baseDir = path.join(userDataDir, 'diagnostics');
  try {
    writer = createSessionWriter({
      baseDir,
      pid: process.pid,
      maxPartBytes: cfg.maxPartBytes,
      maxParts: cfg.maxParts,
      keepSessions: cfg.keepSessions,
    });
  } catch (err) {
    console.warn(`[profile] could not open a diagnostics session in ${baseDir}: ${err && err.message}`);
    writer = null;
    return null;
  }

  record({
    t: 'session',
    pid: process.pid,
    version: appVersion,
    config: cfg,
    cpuCores: cpuScaler.cores,
    cpuScaledToOneCore: cpuScaler.isScaling(),
  });

  // eslint-disable-next-line global-require
  const { ipcMain } = require('electron');

  // Guest-side reports (long tasks, runaway rAF) from preload-app.js's renderer probe.
  ipcMain.on('dunbar-diag', (_event, payload) => {
    if (!payload || typeof payload !== 'object') return;
    if (payload.t === 'longtask') {
      record({
        t: 'longtask',
        count: payload.count,
        totalMs: payload.totalMs,
        maxMs: payload.maxMs,
        worst: safeKey(payload.worst, 80),
      });
      if (payload.breach) {
        noteBreach('long-task', `app view blocked ${payload.maxMs}ms (${payload.count} long tasks in window)`);
      }
      return;
    }
    if (payload.t === 'raf') {
      record({ t: 'raf', ratePerSec: payload.ratePerSec, stack: redactStack(payload.stack) });
      noteBreach('raf-loop', `requestAnimationFrame at ${payload.ratePerSec}/s in the app view`);
      captureProfile({ target: 'appview', reason: 'raf-loop' });
    }
  });

  // Programmatic capture (shell renderer, MCP, a test harness): resolves the written path.
  ipcMain.handle('dunbar-capture-profile', async (_event, params) => {
    const target = params && params.target ? params.target : 'appview';
    return captureProfile({ target, reason: 'ipc' });
  });

  sampleTimer = setInterval(sampleProcesses, cfg.sampleIntervalMs);
  if (typeof sampleTimer.unref === 'function') sampleTimer.unref();
  flushTimer = setInterval(flushCounters, cfg.flushIntervalMs);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();

  console.log(
    `[profile] recording session → ${writer.dir}\n` +
      `[profile] sampling every ${cfg.sampleIntervalMs}ms across ${cpuScaler.cores} cores; auto-capture ` +
      `${cfg.autoCapture ? 'ON' : 'OFF'} at >${cfg.cpuThresholdPercent}% of ONE core for ` +
      `${Math.round(cfg.cpuSustainMs / 1000)}s; press ⌃⇧D to capture now`,
  );

  // Boot capture (opt-in, DUNBAR_PROFILE_BOOT_MS). Deliberately NOT awaited: `start()` is called on
  // the way into the boot sequence and must not delay it — the profiler runs alongside the very work
  // it's measuring, and the path is logged when it lands.
  if (cfg.bootProfileMs > 0) {
    void captureProfile({ target: 'main', reason: 'boot', durationMs: cfg.bootProfileMs });
  }
  return writer.dir;
}

/**
 * Register a webContents with the diagnostics: names its process in the samples, claims the ⌃⇧D
 * capture shortcut (the guest usually owns keyboard focus, so this has to be a main-process
 * `before-input-event` — same reason as lib/railPreviewShortcut.js), and watches its console for the
 * app bundle's own runaway version-bump warning.
 *
 * @param {object} contents
 * @param {'appview' | 'shell'} role
 */
function attachWebContents(contents, role) {
  if (!cfg.enabled || !contents || contents.isDestroyed()) return;
  contentsRoles.set(contents.id, role);
  if (role === 'appview') appViewContents = contents;

  contents.on('destroyed', () => {
    contentsRoles.delete(contents.id);
    if (appViewContents === contents) appViewContents = null;
  });

  contents.on('before-input-event', (event, input) => {
    if (!isProfileCaptureCombo(input)) return;
    event.preventDefault();
    captureProfile({ target: 'appview', reason: 'shortcut' });
  });

  if (role !== 'appview') return;
  // dunbar-app's store already detects a write → bumpVersion → re-render → write loop and warns with
  // the offending call stack. Recognizing that line here folds the app's ad-hoc detector into the
  // recorded session (and auto-captures a profile) with no app change and no web rebuild.
  contents.on('console-message', (event) => {
    const message = event && typeof event.message === 'string' ? event.message : '';
    const bump = parseStoreBumpMessage(message);
    if (!bump) return;
    record({ t: 'bump', bumps: bump.bumps, stack: bump.stack });
    noteBreach('store-bump-loop', `${bump.bumps} store version bumps in ~1s`);
    captureProfile({ target: 'appview', reason: 'store-bump-loop' });
  });
}

/**
 * Logger seam handed to `initSelfUpdatePoll({ log })`. Always console.logs exactly as the poll's own
 * default does, and — only when recording — additionally parses the pass summary into counters. Using
 * the poll's existing injected logger means the duplicate-creation signal is captured without editing
 * lib/selfUpdatePoll.js at all.
 */
function pollLog(msg) {
  console.log(msg);
  if (!cfg.enabled) return;
  const parsed = parseSelfUpdateLine(msg);
  if (!parsed) return;
  record({ t: 'poll', ...parsed });
  if (parsed.kind !== 'contacts') return;
  const runaway = contactCreateWatch.note(parsed.created);
  if (!runaway) return;
  noteBreach(
    'contacts-create-non-decay',
    `contacts poll created ${runaway.window.join('/')} people over the last ${runaway.window.length} passes ` +
      `(a converging backfill decays to 0 — this is duplicate creation)`,
  );
}

/**
 * Count self-update poll passes. Wraps `runner.runAll`, which the poll's internal timer/focus/WAL
 * triggers all reach by property lookup, so every pass is seen — not just ones driven from main.js.
 * (The one exception is the synchronous `launch` pass fired inside initSelfUpdatePoll before this can
 * run; its work still shows up in the `[self-update]` pass records.)
 */
function wrapSelfUpdatePoll(handle) {
  if (!cfg.enabled || !handle || !handle.runner || typeof handle.runner.runAll !== 'function') return handle;
  const runner = handle.runner;
  const original = runner.runAll;
  runner.runAll = function profiledRunAll(reason) {
    pollPasses += 1;
    record({ t: 'pollpass', pass: pollPasses, reason: safeKey(reason, 32) });
    return original.call(runner, reason);
  };
  return handle;
}

// ── Profile capture ────────────────────────────────────────────────────────────────────────────────

/** Resolve a capture target to a live webContents, or null for the main process. */
function resolveTargetContents(target) {
  if (target === 'main' || target === 'browser') return null;
  if (target === 'appview' || target === undefined || target === null) return appViewContents;
  if (typeof target === 'number') {
    // eslint-disable-next-line global-require
    const { webContents } = require('electron');
    try {
      for (const contents of webContents.getAllWebContents()) {
        if (!contents.isDestroyed() && contents.getOSProcessId() === target) return contents;
      }
    } catch {
      // fall through to the app view
    }
    return appViewContents;
  }
  return appViewContents;
}

/**
 * Capture a `.cpuprofile` and write it into the session directory. Always resolves (never rejects) —
 * a failed capture is logged and life goes on. Serialized: one capture at a time, because two
 * concurrent Profiler sessions on the same isolate would fight.
 *
 * `durationMs` overrides the configured profile length — used by the boot capture, which needs a
 * window sized to startup rather than the standard incident length.
 *
 * @param {{ target?: 'main' | 'appview' | number, reason?: string, durationMs?: number }} [opts]
 * @returns {Promise<{ ok: boolean, path?: string, error?: string }>}
 */
async function captureProfile({ target = 'appview', reason = 'manual', durationMs: durationOverride } = {}) {
  if (!cfg.enabled) return { ok: false, error: 'diagnostics disabled (set DUNBAR_PROFILE=1)' };
  if (!writer) return { ok: false, error: 'no diagnostics session is open' };
  if (captureInFlight) return { ok: false, error: 'a capture is already running' };
  captureInFlight = true;
  const startedAt = Date.now();
  try {
    const contents = resolveTargetContents(target);
    const label = contents ? contentsRoles.get(contents.id) || 'renderer' : 'main';
    // How long to SAMPLE for. Distinct from the `durationMs` recorded below, which is the wall time
    // the whole capture (sampling + write) took.
    const sampleForMs = durationOverride || cfg.profileDurationMs;
    console.log(`[profile] capturing ${sampleForMs}ms CPU profile of ${label} (${reason})…`);
    const result = contents
      ? await captureRendererProfile(contents.debugger, { durationMs: sampleForMs })
      : await captureMainProfile({ durationMs: sampleForMs });
    if (!result.ok) {
      console.warn(`[profile] capture of ${label} failed: ${result.error}`);
      record({ t: 'profile-error', label, reason, error: safeKey(result.error, 300) });
      return { ok: false, error: result.error };
    }
    const file = writer.writeProfile(label, result.json);
    const durationMs = Date.now() - startedAt;
    if (!file) {
      record({ t: 'profile-error', label, reason, error: 'write failed' });
      return { ok: false, error: 'could not write the profile' };
    }
    record({ t: 'profile', label, reason, durationMs, samples: result.samples, path: file });
    // Printed as its own unmissable block: during an incident this path is the thing you need next.
    console.log(
      `\n[profile] ══ CPU PROFILE WRITTEN ══\n` +
        `[profile]   ${file}\n` +
        `[profile]   ${label} · ${reason} · ${result.samples} samples\n` +
        `[profile]   Open: Chrome DevTools ▸ Performance ▸ "Load profile…"\n`,
    );
    return { ok: true, path: file };
  } catch (err) {
    const error = err && err.message ? err.message : String(err);
    console.warn(`[profile] capture threw: ${error}`);
    return { ok: false, error };
  } finally {
    captureInFlight = false;
  }
}

/** Stop timers, flush the last counter window, and close the session file. Safe to call when off. */
function shutdown() {
  if (!cfg.enabled) return;
  if (sampleTimer) {
    clearInterval(sampleTimer);
    sampleTimer = null;
  }
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (writer) {
    try {
      flushCounters();
      record({ t: 'session-end', pollPasses });
    } catch {
      // best-effort
    }
    writer.close();
    console.log(`[profile] session closed → ${writer.dir}`);
    writer = null;
  }
  cpuScaler = null;
  started = false;
}

module.exports = {
  isEnabled,
  getConfig,
  installEarly,
  start,
  attachWebContents,
  pollLog,
  wrapSelfUpdatePoll,
  captureProfile,
  shutdown,
};
