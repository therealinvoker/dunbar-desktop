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

/** Extract a readable, secret-free message from a thrown value. */
function messageOf(err) {
  return err && err.message ? err.message : String(err);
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
 * @returns {Promise<{ ok:true, people:number, email?:string, message?:string } | { ok:false, error:string }>}
 */
async function runGcalConnectImport(deps = {}) {
  const { connect, forwardToApp } = deps;
  if (typeof connect !== 'function') throw new Error('runGcalConnectImport requires a connect dependency');
  if (typeof forwardToApp !== 'function') {
    throw new Error('runGcalConnectImport requires a forwardToApp dependency');
  }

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

  // Import runs INSIDE the app view (the shared repository lives there); forwardToApp never throws.
  const appResult = await forwardToApp(accessToken, refreshToken);
  if (!appResult || typeof appResult !== 'object') {
    return { ok: false, error: 'no result returned from the app view' };
  }
  if (appResult.ok !== true) {
    return { ok: false, error: appResult.error || 'calendar import failed in the app view' };
  }

  return {
    ok: true,
    people: typeof appResult.people === 'number' ? appResult.people : 0,
    email: typeof appResult.email === 'string' ? appResult.email : undefined,
    message: typeof appResult.message === 'string' ? appResult.message : undefined,
  };
}

module.exports = { runGcalConnectImport, messageOf };
