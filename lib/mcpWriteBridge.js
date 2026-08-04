'use strict';

// Bridges an MCP write tool (create_friend / update_friend in lib/mcpServer.js, running in the plain-
// Node main process) INTO the embedded app view so the REAL dunbar-app repository functions perform
// the write — preserving phone→E.164, email normalization, initials, and birthday reschedule. We do
// NOT re-implement writes as raw SQL in main.
//
// Mechanism (mirrors renderer.js `importCsvIntoApp`, but driven from MAIN): the app view is a
// <webview> guest whose webContents main captures in `app.on('web-contents-created')`. We call
// `guest.executeJavaScript('window.__dunbarCreateFriend(<json>)')` / `__dunbarUpdateFriend`; those
// hooks (dunbar-app/src/components/DesktopWriteBridge.tsx) run the repository write and RESOLVE with a
// structured result ({ ok:true, ... } | { ok:false, error }). executeJavaScript awaits the returned
// promise, so main gets the result/error back directly.
//
// Every forwarded write is wrapped in the shared writeQueue mutex so it can't interleave with a
// concurrent appdb.hydrateFromBytes (full-DB sync), which swaps the live DB handle. See lib/writeQueue.js.

const { runExclusive } = require('./writeQueue');

// Injected by main: returns the live app-view guest webContents (or null before it attaches).
let getAppViewContents = () => null;

/** Configure the bridge with a getter for the embedded app-view webContents. Called once from main. */
function configure(opts = {}) {
  if (typeof opts.getAppViewContents === 'function') getAppViewContents = opts.getAppViewContents;
}

const WINDOW_FN = {
  create: '__dunbarCreateFriend',
  update: '__dunbarUpdateFriend',
  addRelationships: '__dunbarAddRelationships',
  // Text-back / info-suggestion pipeline: apply a friend's on-device-parsed answer
  // through the REAL repository seam. `applyInfoAnswer` is the TOKEN path (request-
  // linked poll, `applyInfoRequestAnswerByToken`); `applyInfoAnswerToPerson` is the
  // TOKEN-LESS person-scoped sibling (shared vCard / free-text reply with no request
  // row, `applyInfoAnswerToPerson`). `listPendingInfoRequests` lists the pending,
  // confirmed-sent info requests the desktop matcher needs. All are installed by
  // dunbar-app `src/components/DesktopInfoAnswerBridge.tsx`.
  applyInfoAnswer: '__dunbarApplyInfoAnswer',
  applyInfoAnswerToPerson: '__dunbarApplyInfoAnswerToPerson',
  listPendingInfoRequests: '__dunbarListPendingInfoRequests',
  // Desktop Google Calendar connect: hand the tokens minted by the main-process
  // OAuth (lib/googleCalendarOauth.js) to the app view so the REAL importer
  // (`importGoogleCalendar` + token persist + background-sync registration) runs
  // INSIDE the webview against appdb — the SAME path the app's own connect uses.
  // We never re-implement the calendar import in the shell. Installed by dunbar-app
  // `src/components/DesktopCalendarConnectBridge.tsx`; input = { accessToken, refreshToken }.
  connectGoogleCalendar: '__dunbarConnectGoogleCalendar',
};

/**
 * Forward one op with `input` to the app view and return its structured result.
 * Writes ('create' | 'update' | 'addRelationships' | 'applyInfoAnswer' |
 * 'applyInfoAnswerToPerson') and the 'listPendingInfoRequests' read all go through
 * the same guest bridge and the shared mutex, so a text-back apply can't interleave
 * with a full-DB sync. Never throws: transport/readiness problems come back as
 * `{ ok:false, error }` so the caller can surface a clean message.
 *
 * @param {'create'|'update'|'addRelationships'|'applyInfoAnswer'|'applyInfoAnswerToPerson'|'listPendingInfoRequests'|'connectGoogleCalendar'} op
 * @param {object} input
 * @returns {Promise<{ ok:boolean, [k:string]:any }>}
 */
function forwardWrite(op, input) {
  return runExclusive(async () => {
    const fnName = WINDOW_FN[op];
    if (!fnName) return { ok: false, error: `unknown write op: ${op}` };

    const contents = getAppViewContents();
    if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) {
      return { ok: false, error: 'app view is not ready (open the Dunbar window and let it load first)' };
    }

    const literal = JSON.stringify(input);
    // If the hook isn't installed yet (bundle still loading / older build without the write bridge),
    // resolve to a clear error instead of `undefined` so the tool never reports a false success.
    const script =
      `(typeof window.${fnName} === 'function'` +
      ` ? window.${fnName}(${literal})` +
      ` : Promise.resolve({ ok: false, error: 'write bridge unavailable (app view not loaded or build is out of date — re-run: cd dunbar-app && npx expo export --platform web)' }))`;

    try {
      // `true` = user-gesture; awaits the returned promise and resolves with its value.
      const result = await contents.executeJavaScript(script, true);
      if (!result || typeof result !== 'object') {
        return { ok: false, error: 'no result returned from app view' };
      }
      return result;
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  });
}

module.exports = { configure, forwardWrite, WINDOW_FN };
