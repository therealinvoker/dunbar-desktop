'use strict';

// Unit tests for lib/diagnostics/config.js — the env parsing that decides whether the performance
// diagnostics run at all. The default-OFF behaviour is the load-bearing property here: if a stray
// value ever flipped `enabled` on, every normal user would pay for timers and wrappers they never
// asked for, so the off cases are tested explicitly.

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseDiagnosticsConfig, DEFAULTS } = require('../lib/diagnostics/config');

test('is OFF by default and for every falsy spelling', () => {
  for (const env of [{}, { DUNBAR_PROFILE: '' }, { DUNBAR_PROFILE: '0' }, { DUNBAR_PROFILE: 'false' }, { DUNBAR_PROFILE: 'FALSE' }]) {
    assert.equal(parseDiagnosticsConfig(env).enabled, false, `expected OFF for ${JSON.stringify(env)}`);
  }
});

test('is ON for any other non-empty value (matches lib/debugFlag.js convention)', () => {
  for (const value of ['1', 'true', 'yes', 'on']) {
    assert.equal(parseDiagnosticsConfig({ DUNBAR_PROFILE: value }).enabled, true, `expected ON for ${value}`);
  }
});

test('auto-capture follows enablement and can be opted out of independently', () => {
  assert.equal(parseDiagnosticsConfig({ DUNBAR_PROFILE: '1' }).autoCapture, true);
  assert.equal(parseDiagnosticsConfig({ DUNBAR_PROFILE: '1', DUNBAR_PROFILE_AUTOCAPTURE: '0' }).autoCapture, false);
  // Never on while diagnostics themselves are off.
  assert.equal(parseDiagnosticsConfig({ DUNBAR_PROFILE_AUTOCAPTURE: '1' }).autoCapture, false);
});

test('numeric knobs default when absent and are honoured when valid', () => {
  const off = parseDiagnosticsConfig({});
  assert.equal(off.sampleIntervalMs, DEFAULTS.sampleIntervalMs);
  assert.equal(off.cpuThresholdPercent, DEFAULTS.cpuThresholdPercent);

  const tuned = parseDiagnosticsConfig({
    DUNBAR_PROFILE: '1',
    DUNBAR_PROFILE_INTERVAL_MS: '500',
    DUNBAR_PROFILE_CPU_PCT: '85',
    DUNBAR_PROFILE_CPU_SUSTAIN_MS: '3000',
    DUNBAR_PROFILE_DURATION_MS: '2000',
    DUNBAR_PROFILE_KEEP_SESSIONS: '2',
  });
  assert.equal(tuned.sampleIntervalMs, 500);
  assert.equal(tuned.cpuThresholdPercent, 85);
  assert.equal(tuned.cpuSustainMs, 3000);
  assert.equal(tuned.profileDurationMs, 2000);
  assert.equal(tuned.keepSessions, 2);
});

test('the boot capture is off unless DUNBAR_PROFILE_BOOT_MS asks for it', () => {
  // Off by default even with diagnostics on: a boot profile is an explicit opt-in, since it runs the
  // profiler alongside startup rather than waiting for a sustained-CPU breach.
  assert.equal(parseDiagnosticsConfig({ DUNBAR_PROFILE: '1' }).bootProfileMs, 0);
  assert.equal(
    parseDiagnosticsConfig({ DUNBAR_PROFILE: '1', DUNBAR_PROFILE_BOOT_MS: '8000' }).bootProfileMs,
    8000,
  );
  // Garbage falls back to off rather than profiling for a surprise length.
  assert.equal(
    parseDiagnosticsConfig({ DUNBAR_PROFILE: '1', DUNBAR_PROFILE_BOOT_MS: 'yes' }).bootProfileMs,
    DEFAULTS.bootProfileMs,
  );
});

test('garbage and out-of-range numeric overrides fall back to the default', () => {
  const cfg = parseDiagnosticsConfig({
    DUNBAR_PROFILE: '1',
    DUNBAR_PROFILE_INTERVAL_MS: 'soon',
    DUNBAR_PROFILE_CPU_SUSTAIN_MS: '0', // below the 1000ms floor
    DUNBAR_PROFILE_MAX_PARTS: '-4',
    DUNBAR_PROFILE_DURATION_MS: '999999999',
  });
  assert.equal(cfg.sampleIntervalMs, DEFAULTS.sampleIntervalMs);
  assert.equal(cfg.cpuSustainMs, DEFAULTS.cpuSustainMs);
  assert.equal(cfg.maxParts, DEFAULTS.maxParts);
  assert.equal(cfg.profileDurationMs, DEFAULTS.profileDurationMs);
});
