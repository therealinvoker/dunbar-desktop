'use strict';

// Unit tests for lib/fmHelper — the wrapper around the native `fm-extractor` Swift helper. These
// NEVER spawn the real (hardware-gated, heavy) binary: the child_process is dependency-injected via
// `spawnImpl`, and `binaryPath` points at an existing file (this test) so the exists-check passes.
// The real binary's `--availability` output is verified out-of-band (scripts/build-fm-helper.sh).

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  DEV_BINARY,
  resolveBinaryPath,
  binaryExists,
  parseAvailability,
  firstJsonLine,
  runHelper,
  checkAvailability,
  runJsonl,
} = require('../lib/fmHelper');

// A fake child process: stdout/stderr are EventEmitters, stdin is a sink, and `kill()` resolves the
// run by emitting a terminal 'close' (so the timeout path can complete). Emissions are scheduled on a
// microtask so runHelper's listeners (attached synchronously after spawn) are in place first.
function makeFakeChild({ stdout = '', stderr = '', code = 0, emitError = null, autoClose = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {}, end() {} };
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit('close', null));
    return true;
  };
  child.start = () => {
    queueMicrotask(() => {
      if (emitError) {
        child.emit('error', emitError);
        return;
      }
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      if (autoClose) child.emit('close', code);
    });
  };
  return child;
}

function fakeSpawn(opts) {
  return () => {
    const child = makeFakeChild(opts);
    child.start();
    return child;
  };
}

const AVAILABLE_JSON = '{"available":true,"detail":"Model ready for on-device inference."}';
const UNAVAILABLE_JSON =
  '{"available":false,"reason":"appleIntelligenceNotEnabled","detail":"Not turned on.","enableSteps":"Enable in Settings."}';

test('resolveBinaryPath returns the SwiftPM dev product when not packaged', () => {
  const resolved = resolveBinaryPath({ packaged: false });

  assert.strictEqual(resolved, DEV_BINARY);
  assert.ok(resolved.endsWith(path.join('native', 'fm-helper', '.build', 'release', 'fm-extractor')));
});

test('resolveBinaryPath uses process.resourcesPath when packaged', () => {
  const original = process.resourcesPath;
  try {
    Object.defineProperty(process, 'resourcesPath', { value: '/tmp/App.app/Contents/Resources', configurable: true });

    const resolved = resolveBinaryPath({ packaged: true });

    assert.strictEqual(resolved, '/tmp/App.app/Contents/Resources/fm-helper/fm-extractor');
  } finally {
    Object.defineProperty(process, 'resourcesPath', { value: original, configurable: true });
  }
});

test('binaryExists is true for a real file and false for a missing one', () => {
  const present = binaryExists(__filename);
  const missing = binaryExists('/no/such/fm-extractor-binary');

  assert.strictEqual(present, true);
  assert.strictEqual(missing, false);
});

test('parseAvailability maps a valid available line to the canonical shape', () => {
  const parsed = parseAvailability(AVAILABLE_JSON);

  assert.deepStrictEqual(parsed, {
    available: true,
    reason: null,
    detail: 'Model ready for on-device inference.',
    enableSteps: null,
  });
});

test('parseAvailability carries reason/detail/enableSteps for an unavailable line', () => {
  const parsed = parseAvailability(UNAVAILABLE_JSON);

  assert.deepStrictEqual(parsed, {
    available: false,
    reason: 'appleIntelligenceNotEnabled',
    detail: 'Not turned on.',
    enableSteps: 'Enable in Settings.',
  });
});

test('parseAvailability returns null for bad JSON or a missing available flag', () => {
  const notJson = parseAvailability('not json');
  const noFlag = parseAvailability('{"detail":"x"}');

  assert.strictEqual(notJson, null);
  assert.strictEqual(noFlag, null);
});

test('firstJsonLine skips stderr-style log lines and returns the first JSON line', () => {
  const picked = firstJsonLine('[fm] some log\n\n' + AVAILABLE_JSON + '\n');

  assert.strictEqual(picked, AVAILABLE_JSON);
});

test('runHelper collects stdout and resolves with the exit code', async () => {
  const result = await runHelper(['--availability'], {
    binaryPath: __filename,
    spawnImpl: fakeSpawn({ stdout: AVAILABLE_JSON, code: 0 }),
  });

  assert.strictEqual(result.code, 0);
  assert.strictEqual(result.timedOut, false);
  assert.strictEqual(result.stdout, AVAILABLE_JSON);
});

test('checkAvailability returns helper-missing when the binary is absent', async () => {
  const res = await checkAvailability({ binaryPath: '/no/such/fm-extractor' });

  assert.strictEqual(res.available, false);
  assert.strictEqual(res.reason, 'helper-missing');
  assert.ok(typeof res.detail === 'string' && res.detail.length > 0);
});

test('checkAvailability parses an available result from the helper', async () => {
  const res = await checkAvailability({
    binaryPath: __filename,
    spawnImpl: fakeSpawn({ stdout: AVAILABLE_JSON, code: 0 }),
  });

  assert.strictEqual(res.available, true);
  assert.strictEqual(res.detail, 'Model ready for on-device inference.');
});

test('checkAvailability surfaces an unavailable reason from the helper', async () => {
  const res = await checkAvailability({
    binaryPath: __filename,
    spawnImpl: fakeSpawn({ stdout: UNAVAILABLE_JSON, code: 0 }),
  });

  assert.strictEqual(res.available, false);
  assert.strictEqual(res.reason, 'appleIntelligenceNotEnabled');
  assert.strictEqual(res.enableSteps, 'Enable in Settings.');
});

test('checkAvailability maps unparseable output to bad-output', async () => {
  const res = await checkAvailability({
    binaryPath: __filename,
    spawnImpl: fakeSpawn({ stdout: 'garbage, not json', code: 0 }),
  });

  assert.strictEqual(res.available, false);
  assert.strictEqual(res.reason, 'bad-output');
});

test('checkAvailability maps a spawn error to spawn-error', async () => {
  const res = await checkAvailability({
    binaryPath: __filename,
    spawnImpl: fakeSpawn({ emitError: new Error('EACCES') }),
  });

  assert.strictEqual(res.available, false);
  assert.strictEqual(res.reason, 'spawn-error');
  assert.ok(res.detail.includes('EACCES'));
});

test('checkAvailability maps a hung helper to timeout', async () => {
  const res = await checkAvailability({
    binaryPath: __filename,
    timeoutMs: 20,
    spawnImpl: fakeSpawn({ stdout: AVAILABLE_JSON, autoClose: false }),
  });

  assert.strictEqual(res.available, false);
  assert.strictEqual(res.reason, 'timeout');
});

test('runJsonl is an unimplemented WS-E seam that throws clearly', async () => {
  await assert.rejects(() => runJsonl(), /not implemented yet.*WS-E/s);
});
