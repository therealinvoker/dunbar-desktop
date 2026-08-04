'use strict';

// Unit tests for lib/gcalConnectImport.js — the pure orchestrator behind the batch-import panel's
// "Connect Google Calendar" button. It composes the injected OAuth (`connect`) with the injected
// app-view forward (`forwardToApp`), and NORMALIZES every outcome into a serializable envelope the
// chrome renders. Both deps are fakes here, so this runs headless (no Electron, no network).

const test = require('node:test');
const assert = require('node:assert');

const { runGcalConnectImport } = require('../lib/gcalConnectImport');

test('gcalConnectImport: connect → forward → normalized success', async () => {
  const calls = [];
  const out = await runGcalConnectImport({
    connect: async () => ({ accessToken: 'ya29.tok', refreshToken: '1//refresh', expiresIn: 3600 }),
    forwardToApp: async (accessToken, refreshToken) => {
      calls.push({ accessToken, refreshToken });
      return { ok: true, people: 4, email: 'me@example.com', message: 'Sorted 4 people from your meetings' };
    },
  });

  assert.deepStrictEqual(out, {
    ok: true,
    people: 4,
    email: 'me@example.com',
    message: 'Sorted 4 people from your meetings',
  });
  // The tokens from the OAuth are forwarded verbatim to the app importer.
  assert.deepStrictEqual(calls, [{ accessToken: 'ya29.tok', refreshToken: '1//refresh' }]);
});

test('gcalConnectImport: a user cancel / OAuth throw becomes { ok:false } and never forwards', async () => {
  let forwarded = false;
  const out = await runGcalConnectImport({
    connect: async () => {
      throw new Error('authorization access_denied');
    },
    forwardToApp: async () => {
      forwarded = true;
      return { ok: true };
    },
  });

  assert.strictEqual(out.ok, false);
  assert.match(out.error, /access_denied/);
  assert.strictEqual(forwarded, false, 'nothing is imported when the OAuth is cancelled');
});

test('gcalConnectImport: missing access token is a clean error', async () => {
  const out = await runGcalConnectImport({
    connect: async () => ({ refreshToken: '1//refresh' }),
    forwardToApp: async () => ({ ok: true }),
  });
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /no access token/i);
});

test('gcalConnectImport: omits a blank refresh token when forwarding', async () => {
  let seenRefresh = 'UNSET';
  await runGcalConnectImport({
    connect: async () => ({ accessToken: 'a', refreshToken: '' }),
    forwardToApp: async (_a, refreshToken) => {
      seenRefresh = refreshToken;
      return { ok: true, people: 0 };
    },
  });
  assert.strictEqual(seenRefresh, undefined);
});

test('gcalConnectImport: an app-view failure (hook missing / import error) is surfaced', async () => {
  const out = await runGcalConnectImport({
    connect: async () => ({ accessToken: 'a', refreshToken: 'r' }),
    forwardToApp: async () => ({ ok: false, error: 'write bridge unavailable (app view not loaded)' }),
  });
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /bridge unavailable/i);
});

test('gcalConnectImport: a nullish app-view result is a clean error (no false success)', async () => {
  const out = await runGcalConnectImport({
    connect: async () => ({ accessToken: 'a' }),
    forwardToApp: async () => null,
  });
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /no result/i);
});

test('gcalConnectImport: success with a non-numeric people count defaults to 0', async () => {
  const out = await runGcalConnectImport({
    connect: async () => ({ accessToken: 'a' }),
    forwardToApp: async () => ({ ok: true }),
  });
  assert.deepStrictEqual(out, { ok: true, people: 0, email: undefined, message: undefined });
});

test('gcalConnectImport: a forward that never resolves times out with a clean error (no infinite hang)', async () => {
  // Reproduces the "stuck on Connecting…" bug: OAuth succeeds but the app-view forward never settles.
  // With a bounded timeoutMs the orchestrator resolves { ok:false } instead of hanging forever.
  const logs = [];
  const out = await runGcalConnectImport({
    connect: async () => ({ accessToken: 'ya29.tok', refreshToken: '1//r' }),
    forwardToApp: () => new Promise(() => {}), // never resolves
    timeoutMs: 20,
    log: (msg) => logs.push(msg),
  });

  assert.strictEqual(out.ok, false);
  assert.match(out.error, /within 0s|didn’t finish importing/i);
  // We logged the "importing…" step before the wait and the non-completion after it.
  assert.ok(
    logs.some((l) => /importing via the Dunbar window/i.test(l)),
    'logs the post-token-exchange import step',
  );
});

test('gcalConnectImport: throws if required deps are missing', async () => {
  await assert.rejects(() => runGcalConnectImport({ forwardToApp: async () => ({ ok: true }) }), /connect/);
  await assert.rejects(() => runGcalConnectImport({ connect: async () => ({}) }), /forwardToApp/);
});
