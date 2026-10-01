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

// Upper bound on how long we await the app-view hook (webContents.executeJavaScript). A well-behaved
// hook resolves in well under a second; this is generous. Its real job is to keep a HUNG or missing
// app-side hook (e.g. the Google Calendar connect bridge that never resolved — the "stuck on
// Connecting…" bug) from wedging the shared write-queue mutex FOREVER: because this await runs inside
// runExclusive, a never-settling promise would block every subsequent forwarded write/read. On
// timeout we reject (→ caught below → { ok:false }), which lets runExclusive advance the queue.
let executeTimeoutMs = 120_000;

/**
 * Configure the bridge with a getter for the embedded app-view webContents. Called once from main.
 * `executeTimeoutMs` (optional) overrides the per-call app-view await bound (mainly for tests).
 */
function configure(opts = {}) {
  if (typeof opts.getAppViewContents === 'function') getAppViewContents = opts.getAppViewContents;
  if (Number.isFinite(opts.executeTimeoutMs) && opts.executeTimeoutMs > 0) {
    executeTimeoutMs = opts.executeTimeoutMs;
  }
}

/**
 * Race a promise against a timeout, rejecting with a readable message if it doesn't settle first. The
 * timer is always cleared once the race settles (whichever side wins), so it never outlives the call.
 */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`app view did not respond within ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const WINDOW_FN = {
  create: '__dunbarCreateFriend',
  update: '__dunbarUpdateFriend',
  // Create-or-find a named GROUP circle and add people to it (the Where "Group all as <place>" path,
  // repository `groupPeopleAs`). input = { name, personIds }. Installed by DesktopWriteBridge.tsx.
  groupPeople: '__dunbarGroupPeopleAs',
  // Record a touchpoint on each of several people — used after a circle TEXT broadcast so each
  // recipient's rhythm/last-contact updates, exactly like the app's own Message-all. The actual SEND
  // happens in main (lib/messagesSend); this only logs the reach-out. input = { ids, channel }.
  addTouchpoints: '__dunbarAddTouchpoints',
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
  // AUTOMATIC info request (desktop-initiated). Creating a request is NOT something the shell can do
  // for itself: the token must be MINTED server-side by the friend-update backend (dunbar-app
  // `src/lib/info-request-sync.ts` mintInfoRequest) before the row is written, and a row created with
  // an unminted token is precisely the "dead link" bug — the friend's answer 404s forever and the
  // request is later marked `dead`. So the shell selects WHO to ask (lib/autoInfoRequest.js) and the
  // app performs the mint + repository write + send through its own tested path.
  // input = { personId, fields, source:'auto' }. Until dunbar-app installs this hook the call resolves
  // to { ok:false, error } via the guard below, which FAILS CLOSED: no message is sent.
  createInfoRequest: '__dunbarCreateInfoRequest',
  // Contact photo/poster CHANGE → friend update (self-update poll, Capability A): write the
  // newly-encoded avatar to a matched friend AND stamp info_updated_at so it surfaces as "New and
  // Updated". input = { id, photo }. Installed by dunbar-app `src/components/DesktopWriteBridge.tsx`.
  applyContactPhoto: '__dunbarApplyContactPhoto',
  // Accept a merge/update SUGGESTION (Assistant "Recently updated"): fold a "New Friends" intake
  // contact into the existing saved contact it duplicates. input = { ids: [matchId, intakeId] }; the
  // app's `mergePeopleWithUndo` keeps the stronger row as survivor. Installed by dunbar-app
  // `src/components/DesktopWriteBridge.tsx`.
  mergePeople: '__dunbarMergePeople',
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
 * @param {'create'|'update'|'addRelationships'|'applyInfoAnswer'|'applyInfoAnswerToPerson'|'applyContactPhoto'|'listPendingInfoRequests'|'createInfoRequest'|'connectGoogleCalendar'} op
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
      // `true` = user-gesture; awaits the returned promise and resolves with its value. Bounded so a
      // hung/absent app-side hook rejects (rather than hanging inside the mutex) and the queue advances.
      const result = await withTimeout(contents.executeJavaScript(script, true), executeTimeoutMs);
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
