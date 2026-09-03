'use strict';

// A Discover start that FAILS must be visible to the user.
//
// The regression this guards: the `assistant-discover` IPC handler called `start()` fire-and-forget and
// ACKed `{ ok:true, started:true }` before the run had done anything, so every `{ ok:false }` the run
// returned was discarded and the renderer's error toast could only ever fire for the handler's own
// pre-flight refusals. The handler's pre-check also tested a SHORTER state list than `start()`'s guard
// (no 'paused'), so a click from `paused` was admitted by the handler and refused inside `start()` —
// no state change, no event, no toast. The user re-scanned, nothing happened, and nothing said why.
//
// Covered here, end to end with no Electron and no DOM:
//   - the shared `startRefusal` predicate (the one list both guards read)
//   - `startDetached` resolving the "did it start?" question PROMPTLY while the scan runs on
//   - a refusal raised INSIDE `start()` reaching the renderer as a user-visible error toast
//   - the renderer's refusal copy never being empty

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const job = require('../lib/assistantJob');
const { startRefusalMessage } = require('../renderer/assistantReview');

// Hermetic like assistantJob.test.js: the jobs here inject iMessage/WhatsApp but not Apple Mail, so
// `createAssistantJob`'s `scanMail` default would read the real ~/Library/Mail. That both slows the
// run and — decisively for this file — returns live candidates, so the "unreadable chat.db → refusal"
// test (which needs an EMPTY candidate set to hit the primary-source-failure guard) instead sees a
// non-empty scan, the run gets underway, and it ACKs ok:true. Neutralize the miner so the guard is
// exercised deterministically on any machine.
require('../lib/mailCandidates').scanCandidates = () => [];

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const PRELOAD = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────

const CANDIDATE = {
  id: '1',
  source: 'imessage',
  text: 'my wife Sarah',
  handle: '+15551234567',
  date: '2025-03-01',
  is_from_me: 0,
};

/** A provider whose extraction HOLDS on `gate` so the job can be observed mid-run (extracting/paused). */
function holdingProvider(gate, { available = true, detail = '' } = {}) {
  return {
    id: 'fake',
    isAvailable: async () => ({ available, detail }),
    async extract(candidates, { pause, signal } = {}) {
      await gate;
      while (pause && pause.isPaused()) await pause.wait();
      if (signal && signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
      return candidates.map((c) => ({ id: c.id, ok: true, extraction: { family: [], birthdays: [] } }));
    },
  };
}

function makeJob(provider, { scanImessage = () => [CANDIDATE] } = {}) {
  return job.createAssistantJob({
    scanImessage,
    scanWhatsapp: () => [],
    getProvider: () => provider,
    listContacts: () => [],
    now: () => Date.parse('2025-06-01T00:00:00Z'),
  });
}

/**
 * A faithful copy of main.js's `assistant-discover` handler + the renderer's start path, so the test
 * exercises the SEAM the user's click actually travels rather than the job alone. Returns the toasts
 * the renderer would have shown.
 */
function clickDiscover(assistant, { scope = '2y' } = {}) {
  const toasts = [];
  const handler = async () => {
    if (!assistant) return { ok: false, error: 'assistant not ready' };
    const refused = job.startRefusal(assistant.getState().state);
    if (refused) return refused;
    return assistant.startDetached({ provider: 'fake', config: {}, scope, reviewMode: 'review' });
  };
  const clicked = handler().then((res) => {
    if (res && res.ok === false) {
      toasts.push({ kind: 'error', title: 'Couldn’t start Discover', body: startRefusalMessage(res) });
    }
    return res;
  });
  return { clicked, toasts };
}

/** Resolve once the job reports `state`, so tests never race the run's internal transitions. */
function whenState(assistant, state, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (assistant.getState().state === state) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`never reached '${state}'`));
      return setTimeout(poll, 5);
    };
    poll();
  });
}

// ── the shared predicate ──────────────────────────────────────────────────────────────────────────

test('startRefusal: refuses every ACTIVE state, including paused', () => {
  for (const state of ['scanning', 'extracting', 'paused', 'applying']) {
    const refused = job.startRefusal(state);
    assert.ok(refused, `expected '${state}' to refuse a new run`);
    assert.equal(refused.ok, false);
    assert.equal(refused.state, state);
    assert.ok(refused.error, 'a refusal must carry a reason the user can be told');
  }
});

test('startRefusal: admits every state a new run may start from', () => {
  for (const state of ['idle', 'ready', 'done', 'error']) {
    assert.equal(job.startRefusal(state), null, `expected '${state}' to admit a new run`);
  }
});

test('startRefusal: the handler pre-check and the job guard read the SAME list', () => {
  // The original bug WAS this drift: the handler tested scanning|extracting|applying while start()
  // also refused 'paused'. Pin the list so a future edit to one side can't reopen the gap.
  assert.deepEqual([...job.ACTIVE_RUN_STATES], ['scanning', 'extracting', 'paused', 'applying']);
});

// ── the ACK: prompt, but honest ───────────────────────────────────────────────────────────────────

test('startDetached: resolves as soon as the run is underway, NOT when the scan finishes', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const assistant = makeJob(holdingProvider(gate));

  const ack = await assistant.startDetached({ provider: 'fake' });
  assert.deepEqual(ack, { ok: true, started: true, state: 'extracting' });
  // The run is still holding inside extract() — the ACK did not wait for it.
  assert.equal(assistant.getState().state, 'extracting');

  release();
  await whenState(assistant, 'ready');
});

test('startDetached: propagates a refusal raised INSIDE start()', async () => {
  // The model going unavailable is decided inside start(), past the handler's reach — exactly the
  // class of `{ ok:false }` the old fire-and-forget call threw away.
  const assistant = makeJob(holdingProvider(Promise.resolve(), { available: false, detail: 'the model is not installed' }));
  const res = await assistant.startDetached({ provider: 'fake' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'the model is not installed');
});

test('startDetached: a provider that cannot be constructed comes back as a refusal', async () => {
  const assistant = job.createAssistantJob({
    scanImessage: () => [CANDIDATE],
    scanWhatsapp: () => [],
    getProvider: () => { throw new Error('no such provider'); },
    listContacts: () => [],
  });
  const res = await assistant.startDetached({ provider: 'nope' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'no such provider');
  assert.equal(assistant.getState().state, 'error');
});

test('startDetached: an unreadable chat.db comes back as a refusal', async () => {
  const assistant = makeJob(holdingProvider(Promise.resolve()), {
    scanImessage: () => { throw new Error('chat.db is locked'); },
  });
  const res = await assistant.startDetached({ provider: 'fake' });
  assert.equal(res.ok, false);
  assert.match(res.error, /chat\.db is locked/);
});

// ── the click: a refusal reaches the user ─────────────────────────────────────────────────────────

test('a click while the run is PAUSED refuses and toasts (the reported symptom)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const assistant = makeJob(holdingProvider(gate));

  // The run is holding inside extract(), so pausing it here is exactly the state the user's stale
  // snapshot let them click from.
  await assistant.startDetached({ provider: 'fake' });
  assert.deepEqual(assistant.pause(), { paused: true });
  assert.equal(assistant.getState().state, 'paused');

  const { clicked, toasts } = clickDiscover(assistant);
  const res = await clicked;
  assert.equal(res.ok, false, 'the re-scan click must come back refused');
  assert.equal(res.state, 'paused');
  assert.equal(toasts.length, 1, 'the refusal must be user-visible');
  assert.match(toasts[0].body, /paused/i);

  assistant.cancel();
  release();
});

test('a refusal from inside start() reaches the renderer as a user-visible error', async () => {
  // Nothing the handler can pre-check: the run gets underway and only THEN refuses. The old handler
  // ACKed ok:true here and logged the refusal to a console the user never sees.
  const assistant = makeJob(holdingProvider(Promise.resolve(), { available: false, detail: 'MLX weights are missing' }));
  const { clicked, toasts } = clickDiscover(assistant);
  const res = await clicked;

  assert.equal(res.ok, false);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, 'error');
  assert.equal(toasts[0].body, 'MLX weights are missing');
});

test('a successful click ACKs started and shows the user nothing', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const assistant = makeJob(holdingProvider(gate));

  const { clicked, toasts } = clickDiscover(assistant);
  const res = await clicked;
  assert.equal(res.ok, true);
  assert.equal(res.started, true);
  assert.deepEqual(toasts, []);

  release();
  await whenState(assistant, 'ready');
});

// ── the wiring the two above cannot see ───────────────────────────────────────────────────────────
// renderer.js and main.js are Electron-coupled with no headless-importable helper, so — as in
// assistantApplyScope.test.js — these assert on the source of the seam itself.

test('the handler ACKs the run\'s OWN result, and derives its pre-check from the shared predicate', () => {
  const start = MAIN.indexOf("ipcMain.handle('assistant-discover'");
  assert.notStrictEqual(start, -1);
  const handler = MAIN.slice(start, MAIN.indexOf('\n});\n', start));

  assert.match(handler, /assistantJob\.startRefusal\(/, 'one predicate, not a second copy of the state list');
  assert.doesNotMatch(handler, /scanning|extracting|applying/, 'the state list must not be duplicated here');
  assert.match(handler, /return assistant\.startDetached\(|const result = await assistant\.startDetached\(/,
    'the ACK must come from the run, not from optimism');
  assert.doesNotMatch(handler, /ok: true, started: true/, 'no ACK before the run has had its say');
});

test('the button\'s enabled-ness is re-checked at CLICK time, against the live state', () => {
  const start = RENDERER.indexOf('\nasync function startAssistantDiscover(');
  const body = RENDERER.slice(start, RENDERER.indexOf('\n}\n', start));

  assert.match(body, /await window\.dunbar\.assistantCanDiscover\(\)/, 'a stale snapshot must not be trusted');
  // The gate refusing means NO run started, so the click must not leave the UI mid-scan.
  const gate = body.slice(body.indexOf('assistantCanDiscover'), body.indexOf('setAssistantSettingsOpen'));
  assert.match(gate, /showToast\(\{ kind: 'error'/, 'the refusal has to be seen');
  assert.match(gate, /renderAssistantJob\(/, 'and the stale snapshot repainted');
  assert.match(gate, /return;/);
  assert.match(PRELOAD, /assistantCanDiscover: \(\) => ipcRenderer\.invoke\('assistant-can-discover'\)/);
});

test('every refusal the discover call can return earns a toast', () => {
  const start = RENDERER.indexOf('\nasync function startAssistantDiscover(');
  const body = RENDERER.slice(start, RENDERER.indexOf('\n}\n', start));
  const call = body.slice(body.indexOf('window.dunbar.assistantDiscover('));

  assert.match(call, /res && res\.ok === false/);
  assert.match(call, /assistantStartRefusalBody\(res\)/, 'with the run\'s own reason, not a generic line');
  assert.match(call, /catch \(err\)[\s\S]*showToast/, 'a thrown IPC failure is just as invisible otherwise');
});

// ── the copy ──────────────────────────────────────────────────────────────────────────────────────

test('startRefusalMessage: a paused run reads as resumable, not as a fault', () => {
  const body = startRefusalMessage({ ok: false, error: 'a Discover job is already running', state: 'paused' });
  assert.match(body, /paused/i);
  assert.match(body, /resume/i);
});

test('startRefusalMessage: leads with the run\'s own reason', () => {
  assert.equal(
    startRefusalMessage({ ok: false, error: 'the model is not available', state: 'error' }),
    'the model is not available',
  );
});

test('startRefusalMessage: never returns an empty body', () => {
  for (const refusal of [null, undefined, {}, { ok: false }, { ok: false, error: '   ' }]) {
    assert.ok(startRefusalMessage(refusal).trim().length > 0);
  }
});
