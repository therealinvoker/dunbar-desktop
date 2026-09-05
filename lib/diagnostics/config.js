'use strict';

// Single source of truth for the OPT-IN performance-diagnostics configuration (`DUNBAR_PROFILE=1`).
//
// WHY THIS EXISTS: Dunbar has now burned two long debugging sessions on sustained CPU spikes that were
// only ever reconstructed from symptoms after the fact (a `?focus=new` deep-link effect that re-fired
// forever, and a Contacts self-update poll that re-created emailless cards every pass). Both would have
// been a five-minute read if the app had been recording per-process CPU and event rates at the time.
// The diagnostics subsystem exists so the NEXT spike is read off disk instead of re-derived.
//
// It is OFF by default and must stay genuinely free when off: `parseDiagnosticsConfig(process.env)` is
// read ONCE at boot, and every hook (sampler timer, ipcMain patch, appdb wrap, renderer probe) is simply
// never installed when `enabled` is false. Nothing polls, nothing wraps, nothing allocates.
//
// Turn it on for a session:   DUNBAR_PROFILE=1 npm start
// Read what it recorded:      node scripts/diagnose.mjs

/** Defaults chosen so an IDLE app writes ~2 lines/sec of process samples and nothing else. */
const DEFAULTS = {
  // Per-process CPU/memory sampling period. 2s is fine-grained enough to see a spike ramp without
  // meaningfully perturbing what it measures (app.getAppMetrics() is a cheap synchronous browser call).
  sampleIntervalMs: 2000,
  // How often buffered event counters are aggregated and (if interesting) written. Idle windows with
  // no counts write nothing at all, which is what keeps a normal session's log tiny.
  flushIntervalMs: 10000,
  // Sustained-CPU auto-capture, expressed as percent of ONE core (see createCpuScaler — Electron's own
  // number is normalized across the whole machine, so a pegged JS thread reads as 100/cores there).
  // 70% of a core for 15s is well clear of a legitimate import/sync burst but far below the ~100% peg
  // both real bugs produced.
  cpuThresholdPercent: 70,
  cpuSustainMs: 15000,
  // Length of an auto/manual V8 CPU profile. 10s of samples is plenty to name a hot loop and keeps the
  // .cpuprofile in the low megabytes.
  profileDurationMs: 10000,
  // Don't re-capture the same hot process every sustain window — one profile per 2 minutes per target.
  autoCaptureCooldownMs: 120000,
  // BOOT capture: off by default. Sustained-CPU auto-capture can't see a startup stall — it needs
  // `cpuSustainMs` (15s) of breach before it fires and samples only every `sampleIntervalMs` (2s),
  // while the stall that matters is a ~3s block during the first few seconds. Setting
  // DUNBAR_PROFILE_BOOT_MS=8000 profiles MAIN from the moment diagnostics open, which is before the DB
  // comes up, so whatever occupies main's event loop while the app view's first IPC sits unanswered is
  // in the capture window.
  bootProfileMs: 0,
  // Rotation: cap one part, keep a handful of parts per session, keep a handful of sessions.
  maxPartBytes: 8 * 1024 * 1024,
  maxParts: 8,
  keepSessions: 5,
  // Rate thresholds. A counter window is only flagged as a BREACH above these; below them the row is
  // still recorded (so `diagnose` can chart it) but nothing is logged to the console.
  ipcRatePerSecWarn: 200,
  dbRatePerSecWarn: 400,
  writeRatePerSecWarn: 5,
  longTaskMsWarn: 200,
  rafRatePerSecWarn: 120,
};

/** Truthy env convention shared with lib/debugFlag.js: unset/empty/"0"/"false" are all OFF. */
function envFlag(value) {
  return typeof value === 'string' && value !== '' && value !== '0' && value.toLowerCase() !== 'false';
}

/** Truthy-by-default env: only an explicit "0"/"false" turns it off. */
function envFlagDefaultOn(value) {
  if (value === undefined || value === null || value === '') return true;
  return envFlag(value);
}

/** Parse a positive-integer override, falling back when absent/garbage/out of range. */
function envInt(value, fallback, min, max) {
  const n = Number.parseInt(String(value == null ? '' : value), 10);
  if (!Number.isFinite(n)) return fallback;
  if (n < min || n > max) return fallback;
  return n;
}

/**
 * Resolve the diagnostics configuration from an environment bag. Pure: no process/fs access, so the
 * whole knob surface is unit-testable.
 *
 * @param {Record<string, string | undefined>} [env] typically `process.env`
 * @returns {{
 *   enabled: boolean, autoCapture: boolean, sampleIntervalMs: number, flushIntervalMs: number,
 *   cpuThresholdPercent: number, cpuSustainMs: number, profileDurationMs: number, bootProfileMs: number,
 *   autoCaptureCooldownMs: number, maxPartBytes: number, maxParts: number, keepSessions: number,
 *   ipcRatePerSecWarn: number, dbRatePerSecWarn: number, writeRatePerSecWarn: number,
 *   longTaskMsWarn: number, rafRatePerSecWarn: number,
 * }}
 */
function parseDiagnosticsConfig(env = {}) {
  const enabled = envFlag(env.DUNBAR_PROFILE);
  return {
    enabled,
    // Auto-capture is the whole point of an UNATTENDED spike self-documenting, so it's on whenever
    // diagnostics are on; DUNBAR_PROFILE_AUTOCAPTURE=0 opts out (e.g. while measuring pure overhead).
    autoCapture: enabled && envFlagDefaultOn(env.DUNBAR_PROFILE_AUTOCAPTURE),
    // Report CPU as percent of one core rather than Electron's machine-normalized figure. Only turn
    // this off (DUNBAR_PROFILE_CPU_SCALE=raw) to compare against Electron's raw numbers directly.
    cpuScaleByCores: String(env.DUNBAR_PROFILE_CPU_SCALE || '').toLowerCase() !== 'raw',
    sampleIntervalMs: envInt(env.DUNBAR_PROFILE_INTERVAL_MS, DEFAULTS.sampleIntervalMs, 250, 60000),
    flushIntervalMs: envInt(env.DUNBAR_PROFILE_FLUSH_MS, DEFAULTS.flushIntervalMs, 1000, 300000),
    cpuThresholdPercent: envInt(env.DUNBAR_PROFILE_CPU_PCT, DEFAULTS.cpuThresholdPercent, 1, 100000),
    cpuSustainMs: envInt(env.DUNBAR_PROFILE_CPU_SUSTAIN_MS, DEFAULTS.cpuSustainMs, 1000, 600000),
    profileDurationMs: envInt(env.DUNBAR_PROFILE_DURATION_MS, DEFAULTS.profileDurationMs, 500, 120000),
    // 0 (the default) disables the boot capture entirely; any value profiles main for that long from
    // the moment `start()` runs.
    bootProfileMs: envInt(env.DUNBAR_PROFILE_BOOT_MS, DEFAULTS.bootProfileMs, 0, 120000),
    autoCaptureCooldownMs: envInt(
      env.DUNBAR_PROFILE_COOLDOWN_MS,
      DEFAULTS.autoCaptureCooldownMs,
      0,
      3600000,
    ),
    maxPartBytes: envInt(env.DUNBAR_PROFILE_MAX_BYTES, DEFAULTS.maxPartBytes, 64 * 1024, 512 * 1024 * 1024),
    maxParts: envInt(env.DUNBAR_PROFILE_MAX_PARTS, DEFAULTS.maxParts, 1, 200),
    keepSessions: envInt(env.DUNBAR_PROFILE_KEEP_SESSIONS, DEFAULTS.keepSessions, 1, 200),
    ipcRatePerSecWarn: envInt(env.DUNBAR_PROFILE_IPC_RATE, DEFAULTS.ipcRatePerSecWarn, 1, 1000000),
    dbRatePerSecWarn: envInt(env.DUNBAR_PROFILE_DB_RATE, DEFAULTS.dbRatePerSecWarn, 1, 1000000),
    writeRatePerSecWarn: envInt(env.DUNBAR_PROFILE_WRITE_RATE, DEFAULTS.writeRatePerSecWarn, 1, 1000000),
    longTaskMsWarn: envInt(env.DUNBAR_PROFILE_LONGTASK_MS, DEFAULTS.longTaskMsWarn, 50, 60000),
    rafRatePerSecWarn: envInt(env.DUNBAR_PROFILE_RAF_RATE, DEFAULTS.rafRatePerSecWarn, 1, 100000),
  };
}

module.exports = { DEFAULTS, parseDiagnosticsConfig, envFlag };
