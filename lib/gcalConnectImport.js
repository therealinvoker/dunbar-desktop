'use strict';

// Desktop chrome "Connect Google Calendar" orchestrator — the pure, injectable glue that wires the
// EXISTING desktop OAuth to the EXISTING app-side importer, WITHOUT duplicating either.
//
// The batch-import panel's Google Calendar row is not a "check → Import" source like the others:
// connecting Google Calendar is an INTERACTIVE OAuth action that also imports on its own. So its row
// carries a dedicated "Connect" button whose click runs this flow end-to-end:
//
//   1. `connect()`      → run the loopback + PKCE Authorization-Code OAuth in the SYSTEM browser
//                         (lib/googleCalendarOauth.js `connectGoogleCalendar`) and get the tokens.
//   2. `forwardToApp()` → hand those tokens to the embedded app view, where the REAL importer runs
//                         (`__dunbarConnectGoogleCalendar` → dunbar-app `importGoogleCalendar` +
//                         `saveCalendarRefreshToken` + `registerCalendarSyncTask`) against appdb.
//
// The import itself lives in the app (it needs the app's repository/scoring), so we reuse it verbatim
// through the SAME app-view forward seam as the MCP write bridge (lib/mcpWriteBridge.js) rather than
// re-implementing a second importer in the shell.
//
// Both dependencies are injected so this is headless-testable with no Electron and no network. The
// real wiring lives in main.js's `gcal-connect-import` handler. Never throws: a user cancel / denied
// consent / timeout / a not-yet-ready app view all come back as `{ ok:false, error }` so the panel can
// degrade gracefully. Tokens are NEVER logged.

// How long to wait for the app view to run the import + resolve after we forward the tokens. The
// forward round-trips into the <webview> (webContents.executeJavaScript awaiting the app-side
// __dunbarConnectGoogleCalendar hook). If that hook is absent, hangs, or the write-queue is wedged,
// the promise would otherwise NEVER resolve — leaving the chrome row stuck on "Connecting…" forever
// (the exact bug: OAuth succeeded, `token exchange ok` logged, then nothing). Bounding it here turns
// an infinite hang into a clean { ok:false } the panel can surface + retry. A real import completes
// well within this; it's generous so a slow-but-progressing import isn't cut off.
const DEFAULT_FORWARD_TIMEOUT_MS = 90_000;

/** Extract a readable, secret-free message from a thrown value. */
function messageOf(err) {
  return err && err.message ? err.message : String(err);
}

/**
 * Race a promise against a timeout. Rejects with a readable message if `ms` elapses first. The timer
 * is always cleared once the race settles (whichever side wins), so it never outlives the call.
 */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `the Dunbar window didn’t finish importing within ${Math.round(ms / 1000)}s — it may still ` +
            'be loading. Please try again.',
        ),
      );
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Run the connect → import flow and resolve a normalized, serializable outcome.
 *
 * @param {object} deps
 * @param {() => Promise<{ accessToken?: string, refreshToken?: string, expiresIn?: number }>} deps.connect
 *   Runs the OAuth and resolves the tokens; throws on cancel/deny/timeout/error.
 * @param {(accessToken: string, refreshToken?: string) => Promise<{ ok:boolean, [k:string]:any }>} deps.forwardToApp
 *   Hands the tokens to the app view's importer hook and resolves its structured result (never throws;
 *   mirrors lib/mcpWriteBridge.forwardWrite, which returns `{ ok:false, error }` when the hook/app
 *   view isn't ready).
 * @param {number} [deps.timeoutMs] Max time to wait for `forwardToApp` before failing with a clean
 *   timeout error (defaults to DEFAULT_FORWARD_TIMEOUT_MS). Guards against an infinite "Connecting…".
 * @param {(msg: string) => void} [deps.log] Optional secret-free progress logger (main passes dlog).
 * @returns {Promise<{ ok:true, people:number, email?:string, message?:string } | { ok:false, error:string }>}
 */
async function runGcalConnectImport(deps = {}) {
  const { connect, forwardToApp, log } = deps;
  if (typeof connect !== 'function') throw new Error('runGcalConnectImport requires a connect dependency');
  if (typeof forwardToApp !== 'function') {
    throw new Error('runGcalConnectImport requires a forwardToApp dependency');
  }
  const timeoutMs =
    Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_FORWARD_TIMEOUT_MS;
  const logLine = typeof log === 'function' ? log : () => {};

  let tokens;
  try {
    tokens = await connect();
  } catch (err) {
    // A user cancel / denied consent / timeout / transport error — surface a clean, retry-oriented
    // message. The caller shows the panel's normal error copy; nothing is imported.
    return { ok: false, error: messageOf(err) };
  }

  const accessToken = tokens && typeof tokens.accessToken === 'string' ? tokens.accessToken : '';
  if (!accessToken) return { ok: false, error: 'no access token returned from Google' };
  const refreshToken =
    tokens && typeof tokens.refreshToken === 'string' && tokens.refreshToken ? tokens.refreshToken : undefined;

  // Import runs INSIDE the app view (the shared repository lives there). forwardToApp itself never
  // throws, but the round-trip into the <webview> can HANG (missing/slow app-side hook, wedged write
  // queue) — so bound it with a timeout. Without this the IPC promise never resolves and the row is
  // stuck on "Connecting…" forever. A timeout throws → caught below → clean { ok:false } to the panel.
  logLine('[cal-oauth] tokens received — importing via the Dunbar window …');
  let appResult;
  try {
    appResult = await withTimeout(forwardToApp(accessToken, refreshToken), timeoutMs);
  } catch (err) {
    logLine(`[cal-oauth] import did not complete: ${messageOf(err)}`);
    return { ok: false, error: messageOf(err) };
  }
  if (!appResult || typeof appResult !== 'object') {
    return { ok: false, error: 'no result returned from the app view' };
  }
  if (appResult.ok !== true) {
    logLine(`[cal-oauth] import failed in the Dunbar window: ${messageOf({ message: appResult.error })}`);
    return { ok: false, error: appResult.error || 'calendar import failed in the app view' };
  }

  logLine('[cal-oauth] import ok — calendar connected');
  return {
    ok: true,
    people: typeof appResult.people === 'number' ? appResult.people : 0,
    email: typeof appResult.email === 'string' ? appResult.email : undefined,
    message: typeof appResult.message === 'string' ? appResult.message : undefined,
  };
}

module.exports = { runGcalConnectImport, messageOf };
