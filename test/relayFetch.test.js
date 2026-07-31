'use strict';

// Unit tests for the main-process shared-circle relay proxy. Pure — no Electron; `fetch` is injected.
// Verifies the host allow-list (HTTPS + thedunbar.app only, so it can't proxy arbitrary origins), that
// method/headers/body are forwarded, that a 2xx and a non-2xx both surface a serializable envelope, and
// that a thrown fetch (e.g. a TLS rejection — the very failure this bridge exists to route around)
// resolves to a status-0 error envelope rather than throwing.

const test = require('node:test');
const assert = require('node:assert');

const { isAllowedRelayUrl, performRelayFetch } = require('../lib/relayFetch');

test('isAllowedRelayUrl accepts only HTTPS thedunbar.app', () => {
  assert.equal(isAllowedRelayUrl('https://thedunbar.app/api/circle/create'), true);
  assert.equal(isAllowedRelayUrl('http://thedunbar.app/api/circle/create'), false);
  assert.equal(isAllowedRelayUrl('https://evil.com/api/circle/create'), false);
  assert.equal(isAllowedRelayUrl('https://thedunbar.app.evil.com/'), false);
  assert.equal(isAllowedRelayUrl('not a url'), false);
  assert.equal(isAllowedRelayUrl(null), false);
});

test('refuses a disallowed host without calling fetch', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return { ok: true, status: 200, statusText: 'OK', text: async () => '{}' };
  };

  const result = await performRelayFetch(
    { url: 'https://evil.com/steal', init: { method: 'POST' } },
    { fetchImpl },
  );

  assert.equal(called, false);
  assert.deepEqual(result, { ok: false, status: 0, statusText: '', body: '', error: 'host_not_allowed' });
});

test('forwards method/headers/body and returns a 2xx envelope', async () => {
  let seenUrl = null;
  let seenInit = null;
  const fetchImpl = async (url, init) => {
    seenUrl = url;
    seenInit = init;
    return { ok: true, status: 201, statusText: 'Created', text: async () => '{"ok":true}' };
  };

  const result = await performRelayFetch(
    {
      url: 'https://thedunbar.app/api/circle/create',
      init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"circleId":"c1"}' },
    },
    { fetchImpl },
  );

  assert.equal(seenUrl, 'https://thedunbar.app/api/circle/create');
  assert.equal(seenInit.method, 'POST');
  assert.deepEqual(seenInit.headers, { 'Content-Type': 'application/json' });
  assert.equal(seenInit.body, '{"circleId":"c1"}');
  assert.deepEqual(result, { ok: true, status: 201, statusText: 'Created', body: '{"ok":true}' });
});

test('surfaces a non-2xx response as ok:false with the body', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 400,
    statusText: 'Bad Request',
    text: async () => '{"error":"invalid_circle_id"}',
  });

  const result = await performRelayFetch(
    { url: 'https://thedunbar.app/api/circle/create', init: { method: 'POST' } },
    { fetchImpl },
  );

  assert.deepEqual(result, {
    ok: false,
    status: 400,
    statusText: 'Bad Request',
    body: '{"error":"invalid_circle_id"}',
  });
});

test('maps a thrown fetch (TLS rejection) to a status-0 error envelope', async () => {
  const fetchImpl = async () => {
    throw new Error('self-signed certificate in certificate chain');
  };

  const result = await performRelayFetch(
    { url: 'https://thedunbar.app/api/circle/create', init: { method: 'POST' } },
    { fetchImpl },
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 0);
  assert.equal(result.error, 'self-signed certificate in certificate chain');
});

test('defaults method to GET when init is absent', async () => {
  let seenInit = null;
  const fetchImpl = async (_url, init) => {
    seenInit = init;
    return { ok: true, status: 200, statusText: 'OK', text: async () => '{}' };
  };

  await performRelayFetch({ url: 'https://thedunbar.app/api/circle-invite/t1' }, { fetchImpl });

  assert.equal(seenInit.method, 'GET');
});
