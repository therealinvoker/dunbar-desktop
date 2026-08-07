'use strict';

// Unit tests for lib/diagnostics/rendererProbe.js — the app-view (<webview> guest) half of the
// diagnostics, driven here against a fake window scope so no browser is needed.
//
// The property under test is "silent when healthy, loud when looping". A probe that chattered on every
// normal animation frame would be turned off within a day; one that stayed quiet through a runaway
// would be useless. The fake scope supplies a controllable clock, PerformanceObserver and
// requestAnimationFrame.

const test = require('node:test');
const assert = require('node:assert/strict');

const { installRendererProbe, RAF_SUSTAIN_WINDOWS } = require('../lib/diagnostics/rendererProbe');
const { isProfileCaptureCombo } = require('../lib/diagnostics/shortcut');

/** A stand-in for the guest `window`, with hooks to drive the observer and inspect the rAF wrap. */
function fakeScope() {
  const scope = { rafCalls: 0, observed: null, emit: null };
  scope.requestAnimationFrame = (cb) => {
    scope.rafCalls += 1;
    return cb ? 1 : 0;
  };
  scope.PerformanceObserver = class {
    constructor(callback) {
      scope.emit = (entries) => callback({ getEntries: () => entries });
    }
    observe(options) {
      scope.observed = options;
    }
    disconnect() {
      scope.observed = null;
    }
  };
  return scope;
}

test('observes long tasks and wraps requestAnimationFrame', () => {
  const scope = fakeScope();
  const probe = installRendererProbe({ send: () => {}, scope, flushIntervalMs: 100000 });
  assert.deepEqual(probe.installed, ['longtask', 'raf']);
  assert.deepEqual(scope.observed, { entryTypes: ['longtask'] });
  probe.stop();
});

test('stays completely silent while the app view is healthy', () => {
  const sent = [];
  let clock = 0;
  const scope = fakeScope();
  const probe = installRendererProbe({
    send: (p) => sent.push(p),
    scope,
    flushIntervalMs: 10,
    rafRatePerSecWarn: 120,
    now: () => clock,
  });

  // A normal 60fps animation for five seconds.
  for (let second = 0; second < 5; second += 1) {
    for (let frame = 0; frame < 60; frame += 1) {
      clock = second * 1000 + frame * 16;
      scope.requestAnimationFrame(() => {});
    }
  }
  assert.deepEqual(sent, [], '60fps is not a runaway');
  probe.stop();
});

test('reports a runaway requestAnimationFrame loop with a call stack', () => {
  const sent = [];
  let clock = 0;
  const scope = fakeScope();
  const probe = installRendererProbe({
    send: (p) => sent.push(p),
    scope,
    flushIntervalMs: 100000,
    rafRatePerSecWarn: 120,
    now: () => clock,
  });

  // A self-rescheduling loop: ~1000 registrations per second, for enough windows to clear the sustain
  // requirement (which exists so one scroll storm doesn't cry wolf).
  for (let window = 0; window <= RAF_SUSTAIN_WINDOWS; window += 1) {
    for (let i = 0; i < 1000; i += 1) {
      clock = window * 1000 + i;
      scope.requestAnimationFrame(() => {});
    }
  }

  const reports = sent.filter((p) => p.t === 'raf');
  assert.equal(reports.length, 1, 'exactly one report, not one per frame');
  assert.ok(reports[0].ratePerSec > 120);
  assert.match(reports[0].stack, /runaway requestAnimationFrame/, 'the report carries the offending stack');
  probe.stop();
});

test('the real animation frames still run — the probe is non-behavioral', () => {
  const scope = fakeScope();
  const probe = installRendererProbe({ send: () => {}, scope, flushIntervalMs: 100000 });
  let ran = false;
  scope.requestAnimationFrame(() => {
    ran = true;
  });
  assert.equal(scope.rafCalls, 1, 'the native rAF was still called');
  // The fake scope's rAF invokes nothing itself; what matters is the callback was handed through.
  assert.equal(ran, false);
  probe.stop();
  assert.equal(typeof scope.requestAnimationFrame, 'function');
});

test('aggregates long tasks and flags the window when one blocks past the threshold', async () => {
  const sent = [];
  const scope = fakeScope();
  const probe = installRendererProbe({ send: (p) => sent.push(p), scope, flushIntervalMs: 5, longTaskMsWarn: 200 });

  scope.emit([
    { duration: 120, name: 'self', attribution: [{ name: 'app-view' }] },
    { duration: 460, name: 'self', attribution: [{ name: 'app-view' }] },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  probe.stop();

  const tasks = sent.filter((p) => p.t === 'longtask');
  assert.equal(tasks.length >= 1, true);
  assert.equal(tasks[0].count, 2);
  assert.equal(tasks[0].totalMs, 580);
  assert.equal(tasks[0].maxMs, 460);
  assert.equal(tasks[0].breach, true);
});

test('an idle flush window sends nothing at all', async () => {
  const sent = [];
  const probe = installRendererProbe({ send: (p) => sent.push(p), scope: fakeScope(), flushIntervalMs: 5 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  probe.stop();
  assert.deepEqual(sent, []);
});

test('stop() restores the original requestAnimationFrame', () => {
  const scope = fakeScope();
  const native = scope.requestAnimationFrame;
  const probe = installRendererProbe({ send: () => {}, scope, flushIntervalMs: 100000 });
  assert.notEqual(scope.requestAnimationFrame, native);
  probe.stop();
  assert.equal(scope.requestAnimationFrame, native);
});

test('installs cleanly in a scope with neither PerformanceObserver nor rAF', () => {
  const probe = installRendererProbe({ send: () => {}, scope: {}, flushIntervalMs: 100000 });
  assert.deepEqual(probe.installed, []);
  probe.stop();
});

// ── Capture shortcut ─────────────────────────────────────────────────────────────────────────────

test('⌃⇧D is the capture combo and nothing else is', () => {
  const base = { type: 'keyDown', key: 'd', control: true, shift: true, meta: false, alt: false };
  assert.equal(isProfileCaptureCombo(base), true);
  assert.equal(isProfileCaptureCombo({ ...base, key: 'D' }), true);
  assert.equal(isProfileCaptureCombo({ ...base, type: 'keyUp' }), false);
  assert.equal(isProfileCaptureCombo({ ...base, control: false }), false);
  assert.equal(isProfileCaptureCombo({ ...base, shift: false }), false);
  assert.equal(isProfileCaptureCombo({ ...base, meta: true }), false);
  assert.equal(isProfileCaptureCombo({ ...base, alt: true }), false);
  // Must not collide with the designer rail-preview shortcut (⌃⇧P).
  assert.equal(isProfileCaptureCombo({ ...base, key: 'p' }), false);
  assert.equal(isProfileCaptureCombo(null), false);
  assert.equal(isProfileCaptureCombo({}), false);
});
