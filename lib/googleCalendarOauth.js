'use strict';

// Desktop (Electron) Google Calendar OAuth — Authorization Code + PKCE (S256) over a loopback listener.
//
// WHY THIS EXISTS
// The app (dunbar-app) does its Google Calendar OAuth with `expo-auth-session`, using an iOS OAuth
// client whose only registered redirect is the reversed-client-id CUSTOM SCHEME
// (`com.googleusercontent.apps.…:/oauthredirect`) opened in a native in-app browser. Inside the
// desktop shell the app is an Expo *Web* bundle running in a <webview>; there `expo-auth-session`
// (a) can't use the `native` custom-scheme redirect (it falls back to the web origin, which the iOS
// client does not permit) and (b) drives the consent screen through `window.open`, which our
// <webview> (no `allowpopups`) drops before it ever opens. So the app-side flow simply cannot run on
// desktop.
//
// The desktop-native fix is the standard "installed app" OAuth flow (RFC 8252): run the flow in the
// MAIN process, redirect to a short-lived loopback HTTP listener on 127.0.0.1:<ephemeral-port>, open
// the system browser at Google's consent screen, capture the `?code=` on the loopback redirect, then
// exchange it at the token endpoint. PKCE (S256) protects the code so no client secret needs to be
// embedded in the shipped app (a desktop client is a PUBLIC client). The result — access token +
// refresh token — is handed back to the app view, which runs its EXISTING import + token-persist path
// unchanged (`importGoogleCalendar` / `saveCalendarRefreshToken`).
//
// This module keeps the pure, unit-testable pieces (PKCE generation, auth-URL construction, redirect
// parsing, token-request shaping/exchange) separate from the Electron wiring. The orchestrator
// (`connectGoogleCalendar`) takes every side-effecting dependency (open-a-URL, fetch, the http server
// factory, clock) as an injectable so it runs headless under `node --test` with no Electron at all.
//
// SECURITY: no secret is embedded (PKCE public client). If a confidential "Desktop app" client secret
// is configured (some Google desktop clients still issue one), it is sent ONLY to Google's token
// endpoint and is NEVER logged. Tokens are never logged.

const http = require('node:http');
const crypto = require('node:crypto');

// Google's OAuth endpoints — the SAME ones the app uses (dunbar-app/src/lib/google-oauth.ts
// GOOGLE_DISCOVERY). Duplicated here (not imported) because dunbar-desktop must not depend on the
// app's TS source for a couple of constant strings.
const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

// Read-only Calendar — byte-for-byte the app's GOOGLE_CALENDAR_SCOPES so the consent screen and the
// Console verification submission match exactly what the app requests.
const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

// The DESKTOP OAuth client id. A desktop/loopback flow CANNOT reuse the app's iOS client
// (GOOGLE_IOS_CLIENT_ID) — an iOS client only permits the reversed-client-id custom scheme, not a
// loopback http redirect. It must be a Google Cloud "Desktop app" OAuth client (which implicitly
// allows any 127.0.0.1/localhost loopback redirect). We DO NOT fabricate one: it is read from the
// environment. When unset, the flow still runs end-to-end against this obvious placeholder and fails
// at Google with a clear `invalid_client`, and the report tells the user exactly what to create/set.
const DESKTOP_CLIENT_ID_ENV = 'DUNBAR_GCAL_DESKTOP_CLIENT_ID';
const DESKTOP_CLIENT_SECRET_ENV = 'DUNBAR_GCAL_DESKTOP_CLIENT_SECRET';
const PLACEHOLDER_CLIENT_ID = 'REPLACE_WITH_DESKTOP_OAUTH_CLIENT_ID.apps.googleusercontent.com';

// Give the human a couple of minutes to pick an account + grant consent before we tear the flow down.
const DEFAULT_AUTH_TIMEOUT_MS = 3 * 60 * 1000;

/** The configured desktop client id (env), or the obvious placeholder when unset. */
function getDesktopClientId(env = process.env) {
  const v = env[DESKTOP_CLIENT_ID_ENV];
  return typeof v === 'string' && v.trim() ? v.trim() : PLACEHOLDER_CLIENT_ID;
}

/** The configured desktop client secret (env), or `undefined` for a pure PKCE public client. */
function getDesktopClientSecret(env = process.env) {
  const v = env[DESKTOP_CLIENT_SECRET_ENV];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** True while the desktop client id is still the placeholder (used to warn/skip the browser open). */
function isPlaceholderClientId(clientId) {
  return !clientId || clientId === PLACEHOLDER_CLIENT_ID;
}

/** URL-safe base64 (RFC 4648 §5) with no padding — the encoding PKCE + OAuth `state` use. */
function base64UrlEncode(buffer) {
  return Buffer.from(buffer)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * A PKCE verifier/challenge pair (RFC 7636, S256). The verifier is 32 random bytes base64url-encoded
 * (43 chars, well within the 43–128 spec range); the challenge is base64url(SHA-256(verifier)).
 * `randomBytes` + `sha256` are injectable so a test can assert the exact transform deterministically.
 */
function generatePkcePair(deps = {}) {
  const randomBytes = deps.randomBytes || crypto.randomBytes;
  const sha256 = deps.sha256 || ((input) => crypto.createHash('sha256').update(input).digest());
  const codeVerifier = base64UrlEncode(randomBytes(32));
  const codeChallenge = base64UrlEncode(sha256(codeVerifier));
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

/** A random, URL-safe `state` value to bind the auth request to its redirect (CSRF defense). */
function generateState(randomBytes = crypto.randomBytes) {
  return base64UrlEncode(randomBytes(16));
}

/**
 * Build Google's consent-screen URL. Mirrors the app's request params exactly: the calendar scope,
 * `access_type=offline` + `prompt=consent select_account` (so Google RE-ISSUES a refresh token even to
 * an already-consented account, and still lets a different account be chosen), plus the PKCE challenge
 * and the loopback `redirect_uri`. `extraParams` can override/add params for tests.
 */
function buildAuthUrl(params = {}) {
  const {
    authEndpoint = GOOGLE_AUTH_ENDPOINT,
    clientId,
    redirectUri,
    scopes = [GOOGLE_CALENDAR_SCOPE],
    codeChallenge,
    state,
    extraParams = {},
  } = params;
  const url = new URL(authEndpoint);
  const search = {
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: Array.isArray(scopes) ? scopes.join(' ') : String(scopes),
    access_type: 'offline',
    prompt: 'consent select_account',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    ...(state ? { state } : {}),
    ...extraParams,
  };
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

/**
 * Parse a loopback redirect URL into `{ code, state, error }`. Google appends the result to the
 * `redirect_uri` as a query string (`?code=…&state=…` on success, `?error=access_denied&…` on a
 * user cancel/denial). Never throws — a malformed/nullish input comes back as `{ error }`.
 */
function parseAuthorizationResponse(rawUrl, base = 'http://127.0.0.1') {
  let parsed;
  try {
    // `rawUrl` from an http request is usually a path+query ("/?code=…"); resolve against a base.
    parsed = new URL(String(rawUrl), base);
  } catch {
    return { code: undefined, state: undefined, error: 'invalid_redirect_url' };
  }
  const q = parsed.searchParams;
  const error = q.get('error') || undefined;
  const code = q.get('code') || undefined;
  const state = q.get('state') || undefined;
  if (error) return { code: undefined, state, error };
  if (!code) return { code: undefined, state, error: 'missing_code' };
  return { code, state, error: undefined };
}

/**
 * Shape the token-exchange POST body (application/x-www-form-urlencoded). PKCE public clients send the
 * `code_verifier` and NO secret; a confidential desktop client additionally sends `client_secret`.
 * Returned as a string so the caller sets `Content-Type: application/x-www-form-urlencoded`.
 */
function buildTokenRequestBody(params = {}) {
  const { clientId, clientSecret, code, redirectUri, codeVerifier } = params;
  const body = new URLSearchParams();
  body.set('client_id', clientId);
  body.set('code', code);
  body.set('code_verifier', codeVerifier);
  body.set('grant_type', 'authorization_code');
  body.set('redirect_uri', redirectUri);
  if (clientSecret) body.set('client_secret', clientSecret);
  return body.toString();
}

/** Normalize Google's token JSON into the camelCase shape the desktop→app handoff uses. */
function normalizeTokenResponse(json = {}) {
  return {
    accessToken: typeof json.access_token === 'string' ? json.access_token : undefined,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : undefined,
    expiresIn: typeof json.expires_in === 'number' ? json.expires_in : undefined,
    scope: typeof json.scope === 'string' ? json.scope : undefined,
    tokenType: typeof json.token_type === 'string' ? json.token_type : undefined,
  };
}

/**
 * Exchange an authorization `code` for tokens at Google's token endpoint. `fetchImpl` is injectable
 * (defaults to the global `fetch`) so tests run with no network. Throws a readable, SECRET-FREE error
 * on a non-2xx (surfacing Google's `error`/`error_description`, e.g. `invalid_client`) or a transport
 * failure. Resolves `{ accessToken, refreshToken, expiresIn, scope, tokenType }` on success.
 */
async function exchangeCodeForTokens(params = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation available');
  const {
    tokenEndpoint = GOOGLE_TOKEN_ENDPOINT,
    clientId,
    clientSecret,
    code,
    redirectUri,
    codeVerifier,
  } = params;
  const body = buildTokenRequestBody({ clientId, clientSecret, code, redirectUri, codeVerifier });
  const res = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
  });
  let json = {};
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  if (!res.ok) {
    // Google returns { error, error_description } — never any secret. Safe to surface.
    const detail = json && json.error ? `${json.error}${json.error_description ? `: ${json.error_description}` : ''}` : `HTTP ${res.status}`;
    throw new Error(`token exchange failed (${detail})`);
  }
  const tokens = normalizeTokenResponse(json);
  if (!tokens.accessToken) throw new Error('token exchange returned no access_token');
  return tokens;
}

/** The tiny HTML the browser tab shows after the redirect, telling the user to return to Dunbar. */
function successPageHtml() {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Dunbar</title>',
    '<style>body{font-family:-apple-system,system-ui,sans-serif;background:#111;color:#eee;',
    'display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}',
    '.card{text-align:center;max-width:28rem;padding:2rem}h1{font-size:1.25rem}p{opacity:.7}</style>',
    '</head><body><div class="card"><h1>Calendar connected</h1>',
    '<p>You can close this tab and return to Dunbar.</p></div></body></html>',
  ].join('');
}

/** The HTML shown when the user denied consent or the redirect carried an error. */
function errorPageHtml(message) {
  const safe = String(message || 'Something went wrong').replace(/[<>&]/g, '');
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Dunbar</title>',
    '<style>body{font-family:-apple-system,system-ui,sans-serif;background:#111;color:#eee;',
    'display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}',
    '.card{text-align:center;max-width:28rem;padding:2rem}h1{font-size:1.25rem}p{opacity:.7}</style>',
    '</head><body><div class="card"><h1>Couldn\u2019t connect</h1>',
    `<p>${safe}. You can close this tab and try again in Dunbar.</p></div></body></html>`,
  ].join('');
}

/**
 * Start a short-lived loopback HTTP listener on 127.0.0.1:<ephemeral-port> and resolve with the
 * running server + its chosen port + a promise that settles when the OAuth redirect arrives (or on
 * timeout). Only the FIRST navigation with a `code`/`error` is honored; other paths (e.g. favicon)
 * get a 204 so a browser prefetch can't consume the redirect. `serverFactory` defaults to node:http
 * so tests can inject a fake.
 */
function startLoopbackListener(deps = {}) {
  const serverFactory = deps.serverFactory || http.createServer;
  const timeoutMs = typeof deps.timeoutMs === 'number' ? deps.timeoutMs : DEFAULT_AUTH_TIMEOUT_MS;
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;

  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let timer = null;
    let resolveRedirect;
    let rejectRedirect;
    const redirect = new Promise((res, rej) => {
      resolveRedirect = res;
      rejectRedirect = rej;
    });

    const server = serverFactory((req, res) => {
      const result = parseAuthorizationResponse(req.url);
      // Ignore non-redirect hits (favicon, prefetch) until the real code/error arrives.
      if (!result.code && !result.error) {
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(result.error ? errorPageHtml(result.error) : successPageHtml());
      if (settled) return;
      settled = true;
      if (timer) clearTimer(timer);
      resolveRedirect(result);
    });

    server.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimer(timer);
      rejectStart(err);
    });

    // Bind to the loopback interface only, on an OS-assigned ephemeral port.
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : null;
      if (!port) {
        rejectStart(new Error('could not determine loopback port'));
        return;
      }
      timer = setTimer(() => {
        if (settled) return;
        settled = true;
        rejectRedirect(new Error('timed out waiting for Google authorization'));
      }, timeoutMs);
      resolveStart({ server, port, redirect });
    });
  });
}

/**
 * Run the full desktop Google Calendar OAuth and resolve `{ accessToken, refreshToken, expiresIn }`.
 *
 * Every side effect is injected so this is headless-testable:
 *   deps.openUrl(url)      → open the consent screen (real: shell.openExternal or a BrowserWindow)
 *   deps.fetchImpl         → token exchange transport (real: global fetch)
 *   deps.serverFactory     → http server factory (real: http.createServer)
 *   deps.env               → process.env (client id/secret)
 *   deps.randomBytes/sha256 → PKCE material
 *   deps.timeoutMs         → how long to wait for the redirect
 *   deps.log               → gated diagnostic sink (never receives secrets)
 *
 * On cancel/deny/timeout/error the loopback server is always closed and the promise rejects with a
 * clear, secret-free Error. On success the server is closed before resolving.
 */
async function connectGoogleCalendar(deps = {}) {
  const env = deps.env || process.env;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const clientId = deps.clientId || getDesktopClientId(env);
  const clientSecret = deps.clientSecret !== undefined ? deps.clientSecret : getDesktopClientSecret(env);
  const openUrl = deps.openUrl;
  if (typeof openUrl !== 'function') throw new Error('connectGoogleCalendar requires an openUrl dependency');

  if (isPlaceholderClientId(clientId)) {
    log(
      `[cal-oauth] WARNING: ${DESKTOP_CLIENT_ID_ENV} is not set — using a placeholder client id. ` +
        'Google will reject the flow with invalid_client until a Desktop OAuth client id is configured.',
    );
  }

  const pkce = generatePkcePair(deps);
  const state = generateState(deps.randomBytes);

  const { server, port, redirect } = await startLoopbackListener({
    serverFactory: deps.serverFactory,
    timeoutMs: deps.timeoutMs,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout,
  });
  // Loopback IP redirect (RFC 8252 §7.3) — Google allows any port on 127.0.0.1 for a Desktop client.
  const redirectUri = `http://127.0.0.1:${port}`;

  const closeServer = () =>
    new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });

  try {
    const authUrl = buildAuthUrl({
      clientId,
      redirectUri,
      scopes: [GOOGLE_CALENDAR_SCOPE],
      codeChallenge: pkce.codeChallenge,
      state,
    });
    log(`[cal-oauth] opening consent screen (loopback ${redirectUri}) …`);
    await openUrl(authUrl);

    const result = await redirect;
    if (result.error) throw new Error(`authorization ${result.error}`);
    if (state && result.state && result.state !== state) {
      throw new Error('authorization state mismatch');
    }
    log('[cal-oauth] authorization code received — exchanging for tokens …');

    const tokens = await exchangeCodeForTokens(
      {
        clientId,
        clientSecret,
        code: result.code,
        redirectUri,
        codeVerifier: pkce.codeVerifier,
      },
      { fetchImpl: deps.fetchImpl },
    );
    log(
      `[cal-oauth] token exchange ok (refreshToken=${tokens.refreshToken ? 'present' : 'absent'}, ` +
        `expiresIn=${tokens.expiresIn ?? 'n/a'})`,
    );
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
    };
  } finally {
    await closeServer();
  }
}

module.exports = {
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_CALENDAR_SCOPE,
  DESKTOP_CLIENT_ID_ENV,
  DESKTOP_CLIENT_SECRET_ENV,
  PLACEHOLDER_CLIENT_ID,
  DEFAULT_AUTH_TIMEOUT_MS,
  getDesktopClientId,
  getDesktopClientSecret,
  isPlaceholderClientId,
  base64UrlEncode,
  generatePkcePair,
  generateState,
  buildAuthUrl,
  parseAuthorizationResponse,
  buildTokenRequestBody,
  normalizeTokenResponse,
  exchangeCodeForTokens,
  startLoopbackListener,
  connectGoogleCalendar,
};
