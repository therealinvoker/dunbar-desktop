'use strict';

// Unit tests for lib/diagnostics/profiler.js — the CDP / node:inspector orchestration behind
// `.cpuprofile` capture.
//
// What matters here is the PROTOCOL SEQUENCE and the cleanup contract. A capture that forgets to stop
// the profiler leaves V8 sampling forever (making the CPU problem worse), and one that detaches a
// debugger session it did not open would close the user's DevTools window mid-investigation. Both are
// asserted against a fake debugger, so no Electron is needed.

const test = require('node:test');
const assert = require('node:assert/strict');

const { captureRendererProfile, captureMainProfile } = require('../lib/diagnostics/profiler');

/** A minimal DevTools-Protocol profile: exactly the shape Chrome DevTools' "Load profile" expects. */
function fakeProfile() {
  return {
    nodes: [{ id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2] }],
    startTime: 0,
    endTime: 1000,
    samples: [1, 1, 1],
    timeDeltas: [0, 100, 100],
  };
}

function fakeDebugger({ attached = false, failOn = null } = {}) {
  const calls = [];
  let isAttached = attached;
  return {
    calls,
    isAttached: () => isAttached,
    attach(version) {
      calls.push(['attach', version]);
      isAttached = true;
    },
    detach() {
      calls.push(['detach']);
      isAttached = false;
    },
    async sendCommand(method, params) {
      calls.push([method, params]);
      if (failOn === method) throw new Error(`CDP failure in ${method}`);
      if (method === 'Profiler.stop') return { profile: fakeProfile() };
      return {};
    },
  };
}

const noSleep = async () => {};

test('captures a renderer profile through the Profiler domain in the right order', async () => {
  const dbg = fakeDebugger();
  const result = await captureRendererProfile(dbg, { durationMs: 10, sleep: noSleep });

  assert.equal(result.ok, true);
  assert.equal(result.samples, 3);
  assert.deepEqual(
    dbg.calls.map((c) => c[0]),
    ['attach', 'Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start', 'Profiler.stop', 'Profiler.disable', 'detach'],
  );
});

test('the captured JSON is a valid, DevTools-shaped .cpuprofile', async () => {
  const result = await captureRendererProfile(fakeDebugger(), { durationMs: 10, sleep: noSleep });
  const parsed = JSON.parse(result.json);
  for (const key of ['nodes', 'samples', 'timeDeltas', 'startTime', 'endTime']) {
    assert.ok(key in parsed, `a .cpuprofile must carry "${key}"`);
  }
  assert.ok(Array.isArray(parsed.nodes) && parsed.nodes[0].callFrame, 'nodes must carry call frames');
});

test('does not detach a debugger session it did not open (an open DevTools keeps working)', async () => {
  const dbg = fakeDebugger({ attached: true });
  await captureRendererProfile(dbg, { durationMs: 10, sleep: noSleep });
  assert.ok(!dbg.calls.some((c) => c[0] === 'attach'), 'must not re-attach');
  assert.ok(!dbg.calls.some((c) => c[0] === 'detach'), 'must not steal an existing session');
});

test('a mid-capture failure still detaches and reports rather than throwing', async () => {
  const dbg = fakeDebugger({ failOn: 'Profiler.start' });
  const result = await captureRendererProfile(dbg, { durationMs: 10, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.match(result.error, /Profiler\.start/);
  assert.ok(dbg.calls.some((c) => c[0] === 'detach'), 'cleanup must still run');
});

test('a stop that returns nothing usable is reported, not written as a corrupt profile', async () => {
  const dbg = fakeDebugger();
  dbg.sendCommand = async (method) => (method === 'Profiler.stop' ? {} : {});
  const result = await captureRendererProfile(dbg, { durationMs: 10, sleep: noSleep });
  assert.equal(result.ok, false);
  assert.match(result.error, /no profile/);
});

test('waits for the full requested duration before stopping', async () => {
  const slept = [];
  await captureRendererProfile(fakeDebugger(), {
    durationMs: 7500,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  assert.deepEqual(slept, [7500]);
});

test('the main-process path drives node:inspector and always disconnects', async () => {
  const calls = [];
  let disconnected = false;
  const createSession = () => ({
    connect: () => calls.push(['connect']),
    post: (method, params, cb) => {
      calls.push([method, params]);
      cb(null, method === 'Profiler.stop' ? { profile: fakeProfile() } : {});
    },
    disconnect: () => {
      disconnected = true;
    },
  });

  const result = await captureMainProfile({ durationMs: 10, sleep: noSleep, createSession });
  assert.equal(result.ok, true);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['connect', 'Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start', 'Profiler.stop'],
  );
  assert.equal(disconnected, true);
});

test('a main-process inspector error is reported, not thrown', async () => {
  const createSession = () => ({
    connect: () => {},
    post: (_method, _params, cb) => cb(new Error('inspector unavailable')),
    disconnect: () => {},
  });
  const result = await captureMainProfile({ durationMs: 10, sleep: noSleep, createSession });
  assert.equal(result.ok, false);
  assert.match(result.error, /inspector unavailable/);
});
