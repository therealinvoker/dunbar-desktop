'use strict';

// Unit tests for the desktop Google Calendar OAuth helper. Pure — no Electron, no network: PKCE
// material, redirect parsing, token-request shaping and token exchange are all deterministic with
// injected crypto/fetch. A final headless test drives the full orchestrator against a REAL loopback
// listener (node:http) with a fake browser (fires the redirect) and a mocked fetch, so the
// loopback → code-capture → token-exchange wiring is covered end-to-end without Electron.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');

const {
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_CALENDAR_SCOPE,
  PLACEHOLDER_CLIENT_ID,
  getDesktopClientId,
  getDesktopClientSecret,
  isPlaceholderClientId,
  base64UrlEncode,
  generatePkcePair,
  buildAuthUrl,
  parseAuthorizationResponse,
  buildTokenRequestBody,
  normalizeTokenResponse,
  exchangeCodeForTokens,
  connectGoogleCalendar,
} = require('../lib/googleCalendarOauth');

test('base64UrlEncode produces URL-safe, unpadded output', () => {
  const encoded = base64UrlEncode(Buffer.from([251, 255, 191, 0]));

  assert.equal(/[+/=]/.test(encoded), false);
  assert.equal(encoded, '-_-_AA');
});

test('generatePkcePair derives an S256 challenge from the verifier', () => {
  // Deterministic bytes so the transform is fully asserted (challenge = base64url(sha256(verifier))).
  const fixedBytes = Buffer.alloc(32, 7);
  const pair = generatePkcePair({ randomBytes: () => fixedBytes });

  const expectedVerifier = base64UrlEncode(fixedBytes);
  const expectedChallenge = base64UrlEncode(crypto.createHash('sha256').update(expectedVerifier).digest());

  assert.equal(pair.codeVerifier, expectedVerifier);
  assert.equal(pair.codeChallenge, expectedChallenge);
  assert.equal(pair.codeChallengeMethod, 'S256');
});

test('generatePkcePair is random by default (distinct verifiers)', () => {
  const a = generatePkcePair();
  const b = generatePkcePair();

  assert.notEqual(a.codeVerifier, b.codeVerifier);
});

test('buildAuthUrl mirrors the app OAuth params (offline + consent select_account + PKCE)', () => {
  const url = new URL(
    buildAuthUrl({
      clientId: 'client-123',
      redirectUri: 'http://127.0.0.1:54321',
      codeChallenge: 'challenge-abc',
      state: 'state-xyz',
    }),
  );

  assert.equal(`${url.origin}${url.pathname}`, GOOGLE_AUTH_ENDPOINT);
  assert.equal(url.searchParams.get('client_id'), 'client-123');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:54321');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), GOOGLE_CALENDAR_SCOPE);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent select_account');
  assert.equal(url.searchParams.get('code_challenge'), 'challenge-abc');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('state'), 'state-xyz');
});

test('parseAuthorizationResponse extracts code + state from a loopback redirect path', () => {
  const result = parseAuthorizationResponse('/?code=auth-code-1&state=st-1&scope=cal');

  assert.deepEqual(result, { code: 'auth-code-1', state: 'st-1', error: undefined });
});

test('parseAuthorizationResponse surfaces a user-denied error', () => {
  const result = parseAuthorizationResponse('/?error=access_denied&state=st-1');

  assert.equal(result.error, 'access_denied');
  assert.equal(result.code, undefined);
  assert.equal(result.state, 'st-1');
});

test('parseAuthorizationResponse flags a redirect with neither code nor error', () => {
  const result = parseAuthorizationResponse('/favicon.ico');

  assert.equal(result.code, undefined);
  assert.equal(result.error, 'missing_code');
});

test('parseAuthorizationResponse never throws on garbage input', () => {
  // Resolved against the loopback base, so it degrades to an error envelope rather than throwing.
  const result = parseAuthorizationResponse(null);

  assert.equal(result.code, undefined);
  assert.ok(result.error, 'expected an error envelope, not a throw');
});

test('buildTokenRequestBody sends code_verifier and omits secret for a public (PKCE) client', () => {
  const body = new URLSearchParams(
    buildTokenRequestBody({
      clientId: 'client-123',
      code: 'auth-code-1',
      redirectUri: 'http://127.0.0.1:54321',
      codeVerifier: 'verifier-1',
    }),
  );

  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('client_id'), 'client-123');
  assert.equal(body.get('code'), 'auth-code-1');
  assert.equal(body.get('code_verifier'), 'verifier-1');
  assert.equal(body.get('redirect_uri'), 'http://127.0.0.1:54321');
  assert.equal(body.has('client_secret'), false);
});

test('buildTokenRequestBody includes client_secret only when configured', () => {
  const body = new URLSearchParams(
    buildTokenRequestBody({
      clientId: 'client-123',
      clientSecret: 'sekret',
      code: 'auth-code-1',
      redirectUri: 'http://127.0.0.1:54321',
      codeVerifier: 'verifier-1',
    }),
  );

  assert.equal(body.get('client_secret'), 'sekret');
});

test('normalizeTokenResponse maps snake_case to the desktop handoff shape', () => {
  const tokens = normalizeTokenResponse({
    access_token: 'at',
    refresh_token: 'rt',
    expires_in: 3599,
    scope: GOOGLE_CALENDAR_SCOPE,
    token_type: 'Bearer',
  });

  assert.deepEqual(tokens, {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresIn: 3599,
    scope: GOOGLE_CALENDAR_SCOPE,
    tokenType: 'Bearer',
  });
});

test('exchangeCodeForTokens POSTs form-encoded to the token endpoint and returns tokens', async () => {
  let seenUrl = null;
  let seenInit = null;
  const fetchImpl = async (url, init) => {
    seenUrl = url;
    seenInit = init;
    return {
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 3599 }),
    };
  };

  const tokens = await exchangeCodeForTokens(
    { clientId: 'client-123', code: 'auth-code-1', redirectUri: 'http://127.0.0.1:1', codeVerifier: 'v' },
    { fetchImpl },
  );

  assert.equal(seenUrl, GOOGLE_TOKEN_ENDPOINT);
  assert.equal(seenInit.method, 'POST');
  assert.equal(seenInit.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(new URLSearchParams(seenInit.body).get('code'), 'auth-code-1');
  assert.deepEqual(tokens, { accessToken: 'at', refreshToken: 'rt', expiresIn: 3599, scope: undefined, tokenType: undefined });
});

test('exchangeCodeForTokens throws a secret-free error on a non-2xx', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: 'invalid_client', error_description: 'Unauthorized' }),
  });

  await assert.rejects(
    () =>
      exchangeCodeForTokens(
        { clientId: 'x', code: 'c', redirectUri: 'http://127.0.0.1:1', codeVerifier: 'v' },
        { fetchImpl },
      ),
    /invalid_client/,
  );
});

test('getDesktopClientId / secret read env, with a placeholder fallback', () => {
  assert.equal(getDesktopClientId({}), PLACEHOLDER_CLIENT_ID);
  assert.equal(isPlaceholderClientId(getDesktopClientId({})), true);
  assert.equal(getDesktopClientId({ DUNBAR_GCAL_DESKTOP_CLIENT_ID: 'real.apps.googleusercontent.com' }), 'real.apps.googleusercontent.com');
  assert.equal(getDesktopClientSecret({}), undefined);
  assert.equal(getDesktopClientSecret({ DUNBAR_GCAL_DESKTOP_CLIENT_SECRET: 's' }), 's');
});

test('connectGoogleCalendar drives loopback → code capture → token exchange end-to-end', async () => {
  // Fake "browser": when main opens the auth URL, immediately hit the loopback redirect with a code,
  // exactly as Google would after consent. We read the real ephemeral port from the auth URL's
  // redirect_uri so the request lands on the actual listener.
  const openUrl = async (authUrl) => {
    const redirectUri = new URL(authUrl).searchParams.get('redirect_uri');
    const state = new URL(authUrl).searchParams.get('state');
    await new Promise((resolve, reject) => {
      const req = http.get(`${redirectUri}/?code=captured-code&state=${state}`, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
    });
  };

  let exchangedBody = null;
  const fetchImpl = async (_url, init) => {
    exchangedBody = new URLSearchParams(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 }),
    };
  };

  const result = await connectGoogleCalendar({
    openUrl,
    fetchImpl,
    env: { DUNBAR_GCAL_DESKTOP_CLIENT_ID: 'client-xyz.apps.googleusercontent.com' },
    timeoutMs: 5000,
  });

  assert.deepEqual(result, { accessToken: 'AT', refreshToken: 'RT', expiresIn: 3600 });
  assert.equal(exchangedBody.get('code'), 'captured-code');
  assert.equal(exchangedBody.get('client_id'), 'client-xyz.apps.googleusercontent.com');
  assert.ok(exchangedBody.get('code_verifier'), 'code_verifier must be sent for PKCE');
});

test('connectGoogleCalendar rejects (and closes the listener) on a denied consent', async () => {
  const openUrl = async (authUrl) => {
    const redirectUri = new URL(authUrl).searchParams.get('redirect_uri');
    await new Promise((resolve, reject) => {
      const req = http.get(`${redirectUri}/?error=access_denied`, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
    });
  };

  await assert.rejects(
    () => connectGoogleCalendar({ openUrl, fetchImpl: async () => ({ ok: true, json: async () => ({}) }), timeoutMs: 5000 }),
    /access_denied/,
  );
});
