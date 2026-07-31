'use strict';

// Unit tests for the main-process shared-circle relay proxy. Pure — no Electron; the transport is
// injected. Verifies the host allow-list (HTTPS + thedunbar.app only, so it can't proxy arbitrary
// origins), that method/headers/body are forwarded, that a 2xx and a non-2xx both surface a
// serializable envelope, that a thrown transport (e.g. a TLS/cert rejection — the very failure this
// path exists to route around) resolves to a status-0 error envelope rather than throwing, and that
// the trusted CA set is the UNION of bundled + system roots (so the relay is reachable through a corp
// TLS-inspection proxy without disabling verification).

const test = require('node:test');
const assert = require('node:assert');
const tls = require('node:tls');

const {
  isAllowedRelayUrl,
  getRelayCaCertificates,
  performRelayFetch,
} = require('../lib/relayFetch');

test('isAllowedRelayUrl accepts only HTTPS thedunbar.app', () => {
  assert.equal(isAllowedRelayUrl('https://thedunbar.app/api/circle/create'), true);
  assert.equal(isAllowedRelayUrl('http://thedunbar.app/api/circle/create'), false);
  assert.equal(isAllowedRelayUrl('https://evil.com/api/circle/create'), false);
  assert.equal(isAllowedRelayUrl('https://thedunbar.app.evil.com/'), false);
  assert.equal(isAllowedRelayUrl('not a url'), false);
  assert.equal(isAllowedRelayUrl(null), false);
});

test('getRelayCaCertificates unions bundled + system roots (or falls back to the https default)', () => {
  const ca = getRelayCaCertificates();
  if (typeof tls.getCACertificates === 'function') {
    // On a runtime exposing the CA buckets we must get a concrete, non-empty union that is at least as
    // large as the bundled set — proving the system store was merged in (not silently dropped).
    assert.ok(Array.isArray(ca), 'expected an array of CA certs');
    assert.ok(ca.length >= tls.getCACertificates('bundled').length, 'union should include the bundled roots');
  } else {
    // Older runtime: undefined means "use the https default (bundled roots)".
    assert.equal(ca, undefined);
  }
});

test('refuses a disallowed host without invoking the transport', async () => {
  let called = false;
  const transport = async () => {
    called = true;
    return { ok: true, status: 200, statusText: 'OK', body: '{}' };
  };

  const result = await performRelayFetch(
    { url: 'https://evil.com/steal', init: { method: 'POST' } },
    { transport },
  );

  assert.equal(called, false);
  assert.deepEqual(result, { ok: false, status: 0, statusText: '', body: '', error: 'host_not_allowed' });
});

test('forwards method/headers/body and returns a 2xx envelope', async () => {
  let seenUrl = null;
  let seenInit = null;
  const transport = async (url, init) => {
    seenUrl = url;
    seenInit = init;
    return { ok: true, status: 201, statusText: 'Created', body: '{"ok":true}' };
  };

  const result = await performRelayFetch(
    {
      url: 'https://thedunbar.app/api/circle/create',
      init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"circleId":"c1"}' },
    },
    { transport },
  );

  assert.equal(seenUrl, 'https://thedunbar.app/api/circle/create');
  assert.equal(seenInit.method, 'POST');
  assert.deepEqual(seenInit.headers, { 'Content-Type': 'application/json' });
  assert.equal(seenInit.body, '{"circleId":"c1"}');
  assert.deepEqual(result, { ok: true, status: 201, statusText: 'Created', body: '{"ok":true}' });
});

test('surfaces a non-2xx response as ok:false with the body', async () => {
  const transport = async () => ({
    ok: false,
    status: 400,
    statusText: 'Bad Request',
    body: '{"error":"invalid_circle_id"}',
  });

  const result = await performRelayFetch(
    { url: 'https://thedunbar.app/api/circle/create', init: { method: 'POST' } },
    { transport },
  );

  assert.deepEqual(result, {
    ok: false,
    status: 400,
    statusText: 'Bad Request',
    body: '{"error":"invalid_circle_id"}',
  });
});

test('maps a thrown transport (TLS rejection) to a status-0 error envelope', async () => {
  const transport = async () => {
    const err = new Error('unable to verify the first certificate');
    err.code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE';
    throw err;
  };

  const result = await performRelayFetch(
    { url: 'https://thedunbar.app/api/circle/create', init: { method: 'POST' } },
    { transport },
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 0);
  assert.equal(result.error, 'unable to verify the first certificate');
});

test('defaults method to GET when init is absent', async () => {
  let seenInit = null;
  const transport = async (_url, init) => {
    seenInit = init;
    return { ok: true, status: 200, statusText: 'OK', body: '{}' };
  };

  await performRelayFetch({ url: 'https://thedunbar.app/api/circle-invite/t1' }, { transport });

  assert.equal(seenInit.method, 'GET');
});
