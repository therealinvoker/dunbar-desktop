'use strict';

// Unit tests for the model-provider abstraction (lib/modelProviders): the registry contract, the
// Apple FM streaming JSONL reader, the shared jsonlStream ordering guarantee, and the MLX
// availability gates + runner seam. No real binaries are spawned — child_process is injected.

const test = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const providers = require('../lib/modelProviders');
const mlx = require('../lib/modelProviders/mlx');
const byo = require('../lib/modelProviders/byo');
const { streamJsonl } = require('../lib/modelProviders/jsonlStream');

// A spawnImpl that records the argv it was handed, then replays canned stdout lines. Lets the owner
// arg-plumbing tests assert `--owner` is passed through to the native helper.
function recordingSpawn(calls, lines) {
  return (bin, args) => {
    calls.push({ bin, args });
    const c = makeFakeChild({ lines });
    c.start();
    return c;
  };
}

// A fake child that emits pre-programmed stdout `lines` (optionally split into `chunks` pieces to
// exercise the newline buffer), captures stdin, and closes. `emitError` simulates a spawn failure.
function makeFakeChild({ lines = [], emitError = null, autoClose = true, chunks = 1 } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdinData = '';
  child.stdin = { write(s) { child.stdinData += s; }, end() {} };
  child.killed = false;
  child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', null)); return true; };
  child.start = () => {
    queueMicrotask(() => {
      if (emitError) { child.emit('error', emitError); return; }
      const blob = lines.join('');
      const size = Math.max(1, Math.ceil(blob.length / chunks));
      for (let i = 0; i < blob.length; i += size) {
        child.stdout.emit('data', Buffer.from(blob.slice(i, i + size)));
      }
      if (autoClose) child.emit('close', 0);
    });
  };
  return child;
}

function fakeSpawn(opts) {
  return () => { const c = makeFakeChild(opts); c.start(); return c; };
}

const line = (obj) => `${JSON.stringify(obj)}\n`;

// ------------------------------------------------------------------ registry
test('registry exposes the provider ids (incl. cloud openai/anthropic) and a default', () => {
  assert.deepStrictEqual(providers.PROVIDER_IDS, ['apple-fm', 'mlx', 'byo', 'openai', 'anthropic']);
  assert.strictEqual(providers.DEFAULT_PROVIDER_ID, 'apple-fm');
  assert.strictEqual(providers.isProviderId('mlx'), true);
  assert.strictEqual(providers.isProviderId('openai'), true);
  assert.strictEqual(providers.isProviderId('anthropic'), true);
  assert.strictEqual(providers.isProviderId('nope'), false);
});

test('getProvider returns a contract-conforming instance for each id', () => {
  for (const id of providers.PROVIDER_IDS) {
    const p = providers.getProvider(id, {});
    assert.strictEqual(p.id, id);
    assert.strictEqual(typeof p.isAvailable, 'function');
    assert.strictEqual(typeof p.extract, 'function');
  }
});

test('getProvider throws on an unknown id', () => {
  assert.throws(() => providers.getProvider('bogus'), /Unknown model provider 'bogus'/);
});

// ------------------------------------------------------------------ Apple FM provider
test('appleFm.isAvailable passes through the fmHelper availability shape', async () => {
  const p = providers.getProvider('apple-fm', {
    checkAvailability: async () => ({ available: true, reason: null, detail: 'ready', enableSteps: null }),
  });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, true);
  assert.strictEqual(avail.detail, 'ready');
});

test('appleFm.extract streams one guard-shaped result per candidate, in input order', async () => {
  const candidates = [
    { id: '1', text: "my wife Sarah's birthday is March 3" },
    { id: '2', text: 'nothing relevant here' },
  ];
  const p = providers.getProvider('apple-fm', {
    binaryPath: __filename,
    spawnImpl: fakeSpawn({
      chunks: 3, // split output across data events to exercise the newline buffer
      lines: [
        line({ id: '1', ok: true, extraction: { family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3' }], birthdays: [] }, ms: 12 }),
        line({ id: '2', ok: true, extraction: { family: [], birthdays: [] }, ms: 4 }),
      ],
    }),
  });
  const progress = [];

  const results = await p.extract(candidates, { onProgress: (x) => progress.push(x) });

  assert.strictEqual(results.length, 2);
  assert.deepStrictEqual(results.map((r) => r.id), ['1', '2']);
  assert.strictEqual(results[0].ok, true);
  assert.deepStrictEqual(results[0].extraction.family[0], { name: 'Sarah', relationship: 'wife', birthday: 'March 3' });
  assert.ok(Array.isArray(results[0].extraction.birthdays));
  assert.strictEqual(progress.length, 2);
  assert.strictEqual(progress[1].processed, 2);
  assert.strictEqual(progress[1].total, 2);
});

test('appleFm.extract fills missing candidate lines with ok:false / no-output', async () => {
  const candidates = [{ id: '1', text: 'a' }, { id: '2', text: 'b' }];
  const p = providers.getProvider('apple-fm', {
    binaryPath: __filename,
    spawnImpl: fakeSpawn({ lines: [line({ id: '2', ok: true, extraction: { family: [], birthdays: [] } })] }),
  });

  const results = await p.extract(candidates);

  assert.strictEqual(results[0].ok, false);
  assert.strictEqual(results[0].error, 'no-output');
  assert.strictEqual(results[1].ok, true);
});

test('appleFm.extract returns [] for no candidates without spawning', async () => {
  let spawned = false;
  const p = providers.getProvider('apple-fm', { binaryPath: __filename, spawnImpl: () => { spawned = true; } });

  const results = await p.extract([]);

  assert.deepStrictEqual(results, []);
  assert.strictEqual(spawned, false);
});

// ------------------------------------------------------------------ owner identity → prompt preamble
test('appleFm.extract passes the owner name to the helper via --owner', async () => {
  const calls = [];
  const p = providers.getProvider('apple-fm', {
    binaryPath: __filename,
    spawnImpl: recordingSpawn(calls, [line({ id: '1', ok: true, extraction: { family: [], birthdays: [] } })]),
  });

  await p.extract([{ id: '1', text: 'hi' }], { identity: { displayName: 'Ryan Holmes', handles: [] } });

  assert.deepStrictEqual(calls[0].args, ['--jsonl', '--owner', 'Ryan Holmes']);
});

test('appleFm.extract omits --owner when the owner is unknown', async () => {
  const calls = [];
  const p = providers.getProvider('apple-fm', {
    binaryPath: __filename,
    spawnImpl: recordingSpawn(calls, [line({ id: '1', ok: true, extraction: { family: [], birthdays: [] } })]),
  });

  await p.extract([{ id: '1', text: 'hi' }], {});

  assert.deepStrictEqual(calls[0].args, ['--jsonl']);
});

test('byo.ownerPreamble names the owner and is empty when unknown', () => {
  const withOwner = byo.ownerPreamble({ displayName: 'Ryan Holmes' });
  const none = byo.ownerPreamble({ displayName: '' });

  assert.match(withOwner, /account owner \(the user\) is "Ryan Holmes"/);
  assert.match(withOwner, /NEVER output a relationship whose subject is Ryan Holmes/);
  assert.strictEqual(none, '');
});

test('byo.extract folds the owner preamble into the system message', async () => {
  let sentSystem = null;
  const fetchImpl = async (_url, opts) => {
    sentSystem = JSON.parse(opts.body).messages[0].content;
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"family":[],"birthdays":[]}' } }] }) };
  };
  const p = providers.getProvider('byo', { endpoint: 'http://127.0.0.1:11434/v1', model: 'm', fetchImpl });

  await p.extract([{ id: '1', text: 'hi' }], { identity: { displayName: 'Ryan Holmes', handles: [] } });

  assert.ok(sentSystem.startsWith(byo.SYSTEM), 'system prompt is preserved');
  assert.match(sentSystem, /account owner \(the user\) is "Ryan Holmes"/);
});

// ------------------------------------------------------------------ shared streamer
test('streamJsonl rejects when the child fails to spawn', async () => {
  await assert.rejects(
    () => streamJsonl('/bin/x', ['--jsonl'], [{ id: '1', text: 'a' }], { spawnImpl: fakeSpawn({ emitError: new Error('ENOENT') }) }),
    /ENOENT/,
  );
});

test('streamJsonl writes one {id,text,is_from_me} line per candidate to stdin', async () => {
  let captured = null;
  const spawnImpl = () => {
    const c = makeFakeChild({
      lines: [
        line({ id: '1', ok: true, extraction: { family: [], birthdays: [] } }),
        line({ id: '2', ok: true, extraction: { family: [], birthdays: [] } }),
      ],
    });
    const origEnd = c.stdin.end;
    c.stdin.end = () => { captured = c.stdinData; origEnd(); };
    c.start();
    return c;
  };

  // is_from_me gives the extractor speaker context; it defaults to null when a candidate omits it.
  await streamJsonl('/bin/x', ['--jsonl'], [
    { id: '1', text: 'hello', is_from_me: 1 },
    { id: '2', text: 'hi' },
  ], { spawnImpl });

  assert.strictEqual(
    captured,
    `${JSON.stringify({ id: '1', text: 'hello', is_from_me: 1 })}\n`
    + `${JSON.stringify({ id: '2', text: 'hi', is_from_me: null })}\n`,
  );
});

// ------------------------------------------------------------------ EPIPE-safe cancel
// A fake child whose stdin is a real EventEmitter so we can simulate the OS tearing the pipe down
// under in-flight writes when the child is killed on cancel (the source of the "write EPIPE" bug).
function makeCancelChild({ writeReturns = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const stdin = new EventEmitter();
  stdin.writable = true;
  stdin.destroyed = false;
  stdin.written = '';
  stdin.writes = 0;
  stdin.write = (s) => { stdin.writes += 1; stdin.written += s; return writeReturns; };
  stdin.end = () => { stdin.destroyed = true; };
  child.stdin = stdin;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    // Kill tears down stdin; a pending/next write flush surfaces as an async 'error' (EPIPE) on it.
    stdin.destroyed = true;
    stdin.writable = false;
    queueMicrotask(() => {
      stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      child.emit('close', null);
    });
    return true;
  };
  return child;
}

test('streamJsonl swallows the EPIPE from a child killed mid-write (cancel) — resolves, never throws', async () => {
  const controller = new AbortController();
  const child = makeCancelChild({ writeReturns: true });
  const candidates = Array.from({ length: 5 }, (_, i) => ({ id: String(i), text: `t${i}` }));

  const pending = streamJsonl('/bin/x', ['--jsonl'], candidates, {
    spawnImpl: () => child,
    signal: controller.signal,
  });
  controller.abort(); // kill the child while its stdin is (about to be) torn down

  const results = await pending; // must RESOLVE (with no-output rows), not reject on EPIPE

  assert.strictEqual(results.length, 5);
  assert.ok(results.every((r) => r.ok === false && r.error === 'no-output'));
});

test('streamJsonl stops the write loop promptly on cancel (async iteration aborts, no full flush)', async () => {
  const controller = new AbortController();
  const child = makeCancelChild({ writeReturns: false }); // backpressure → the loop awaits between lines
  const candidates = Array.from({ length: 100 }, (_, i) => ({ id: String(i), text: 't' }));

  const pending = streamJsonl('/bin/x', ['--jsonl'], candidates, {
    spawnImpl: () => child,
    signal: controller.signal,
  });
  controller.abort(); // cancel after the first (backpressured) write, before the loop drains

  const results = await pending;

  assert.strictEqual(results.length, 100);
  assert.ok(child.stdin.writes < 100, `writing stopped early on cancel (wrote ${child.stdin.writes}/100)`);
});

test('streamJsonl never rejects when stdin emits a stray EPIPE during a normal run', async () => {
  const child = makeFakeChild({
    lines: [line({ id: '1', ok: true, extraction: { family: [], birthdays: [] } })],
    autoClose: false,
  });
  // Give this fake an EventEmitter stdin so a stray 'error' has a home (mirrors a real child_process).
  const stdin = new EventEmitter();
  stdin.writable = true; stdin.destroyed = false;
  stdin.write = () => true;
  stdin.end = () => { stdin.destroyed = true; };
  child.stdin = stdin;
  const spawnImpl = () => { child.start(); return child; };

  const pending = streamJsonl('/bin/x', ['--jsonl'], [{ id: '1', text: 'a' }], { spawnImpl });
  // A stray pipe error must be absorbed, not crash the run; the close then resolves the results.
  stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  queueMicrotask(() => child.emit('close', 0));

  const results = await pending;

  assert.strictEqual(results[0].ok, true);
});

// ------------------------------------------------------------------ pause/resume feed gate
const { createFeedGate } = require('../lib/assistantJob');

// A fake child with an EventEmitter stdin that tracks writes and closes on demand — enough to observe
// that the feed loop suspends while paused and continues after resume.
function makeFeedChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const stdin = new EventEmitter();
  stdin.writable = true;
  stdin.destroyed = false;
  stdin.writes = 0;
  stdin.written = '';
  stdin.write = (s) => { stdin.writes += 1; stdin.written += s; return true; };
  stdin.end = () => { stdin.destroyed = true; };
  child.stdin = stdin;
  child.kill = () => { stdin.destroyed = true; stdin.writable = false; queueMicrotask(() => child.emit('close', null)); return true; };
  return child;
}

const flush = () => new Promise((r) => setImmediate(r));

test('streamJsonl suspends the feed while paused and continues writing on resume', async () => {
  const child = makeFeedChild();
  const gate = createFeedGate();
  gate.pause(); // paused before the run starts → the first iteration parks at the pause gate

  const candidates = [{ id: '0', text: 'a' }, { id: '1', text: 'b' }, { id: '2', text: 'c' }];
  const pending = streamJsonl('/bin/x', ['--jsonl'], candidates, { spawnImpl: () => child, pause: gate });

  await flush();
  assert.strictEqual(child.stdin.writes, 0, 'no lines fed while paused (helper left idle, not killed)');

  gate.resume();
  await flush();
  assert.strictEqual(child.stdin.writes, 3, 'all lines fed after resume — nothing re-spawned or lost');

  child.emit('close', 0);
  const results = await pending;
  assert.strictEqual(results.length, 3);
});

test('streamJsonl cancel WHILE paused resolves cleanly (no throw / EPIPE), no further writes', async () => {
  const controller = new AbortController();
  const child = makeFeedChild();
  const gate = createFeedGate();
  gate.pause();

  const candidates = [{ id: '0', text: 'a' }, { id: '1', text: 'b' }];
  const pending = streamJsonl('/bin/x', ['--jsonl'], candidates, {
    spawnImpl: () => child, signal: controller.signal, pause: gate,
  });
  await flush();
  assert.strictEqual(child.stdin.writes, 0);

  controller.abort(); // onAbort releases the paused feed loop, ends stdin, kills the child
  const results = await pending; // must RESOLVE, never reject on a torn-down pipe

  assert.strictEqual(results.length, 2);
  assert.strictEqual(child.stdin.writes, 0, 'a paused→cancelled run never writes to the killed helper');
});

// ------------------------------------------------------------------ MLX provider
test('mlx.isAvailable reports weights-missing (downloadable) when weights are absent', async () => {
  const p = providers.getProvider('mlx', {
    modelDir: '/tmp/nope',
    runnerPath: __filename,
    isModelDownloaded: async () => false,
  });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, false);
  assert.strictEqual(avail.reason, 'weights-missing');
  assert.strictEqual(avail.downloadable, true);
});

test('mlx.isAvailable reports runner-missing when weights exist but the runner is absent', async () => {
  const p = providers.getProvider('mlx', {
    modelDir: '/tmp/present',
    runnerPath: '/no/such/mlx-runner',
    isModelDownloaded: async () => true,
  });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, false);
  assert.strictEqual(avail.reason, 'runner-missing');
  assert.strictEqual(avail.downloadable, false);
});

test('mlx.isAvailable is available when both weights and runner are present', async () => {
  const p = providers.getProvider('mlx', {
    modelDir: '/tmp/present',
    runnerPath: __filename,
    isModelDownloaded: async () => true,
  });

  const avail = await p.isAvailable();

  assert.strictEqual(avail.available, true);
  assert.strictEqual(avail.weightsPresent, true);
  assert.strictEqual(avail.runnerPresent, true);
});

test('mlx.extract throws a clear error when weights are missing', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dunbar-mlx-x-'));
  const p = providers.getProvider('mlx', { modelDir: dir, runnerPath: __filename });

  await assert.rejects(() => p.extract([{ id: '1', text: 'a' }]), /weights are not present/);
});

test('mlx.extract throws the documented runner-seam error when the runner is missing', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dunbar-mlx-y-'));
  await fsp.writeFile(path.join(dir, 'config.json'), '{}');
  const p = providers.getProvider('mlx', { modelDir: dir, runnerPath: '/no/such/mlx-runner' });

  await assert.rejects(() => p.extract([{ id: '1', text: 'a' }]), /MLX runner not found/);
});

test('mlx.extract streams through the runner when both weights and runner are present', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dunbar-mlx-z-'));
  await fsp.writeFile(path.join(dir, 'config.json'), '{}');
  const p = providers.getProvider('mlx', {
    modelDir: dir,
    runnerPath: __filename, // exists → passes the fileExists gate
    spawnImpl: fakeSpawn({ lines: [line({ id: '1', ok: true, extraction: { family: [{ name: 'Amy', relationship: 'sister' }], birthdays: [] } })] }),
  });

  const results = await p.extract([{ id: '1', text: 'my sister Amy' }]);

  assert.strictEqual(results[0].ok, true);
  assert.strictEqual(results[0].extraction.family[0].name, 'Amy');
});

test('mlx resolveRunnerPath points at the staged dev runner when not packaged', () => {
  const resolved = mlx.resolveRunnerPath({ packaged: false });

  assert.ok(resolved.endsWith(path.join('native', 'mlx-runner', 'dist', 'mlx-runner')));
});
