'use strict';

// Electron main process. Owns the window and the privileged work (reading local message DBs,
// merging, writing the CSV, running the LAN handoff). The renderer never touches Node/fs directly —
// it talks to us over a tiny, allow-listed IPC surface exposed through preload.js.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

// Load local, gitignored secret files into process.env BEFORE anything reads them, so `npm start`
// works without the caller sourcing .env.notary first. Only fills keys that aren't already set
// (an explicit `KEY=… npm start` still wins); missing files are ignored. Chiefly powers the desktop
// Google Calendar OAuth client id/secret (DUNBAR_GCAL_DESKTOP_*) and is a no-op in packaged builds.
const { loadLocalEnv } = require('./lib/loadLocalEnv');
loadLocalEnv([
  path.join(__dirname, '.env.notary'),
  path.join(__dirname, '.env.gcal'),
  // SENTRY_DSN for crash/error reporting (see lib/errorReport/). A DSN is a public,
  // write-only credential, but keeping it out of the repo means the checkout carries
  // no account binding — and an unset DSN leaves the whole reporter inert.
  path.join(__dirname, '.env.diagnostics'),
]);

const { app, BrowserWindow, dialog, ipcMain, shell, nativeTheme, nativeImage, Menu, clipboard } = require('electron');
const QRCode = require('qrcode');
const { autoUpdater } = require('electron-updater');
const { resolveNotesText, releasesUrlFor } = require('./lib/releaseNotes');

// ── macOS app identity (runtime half) ─────────────────────────────────────────────────────────────
// Name the app "Dunbar" as EARLY as possible — before app.whenReady() and before any Dock/menu use —
// so app.name, the macOS menu-bar app menu, notification banners, and the About panel all read
// "Dunbar" instead of "Electron". (package.json `productName` already makes app.getName() return
// "Dunbar" in dev; this is belt-and-suspenders and documents intent.)
//
// KNOWN DEV LIMITATION: under plain `electron .`, the DOCK TILE label is taken from the RUNNING
// bundle's Info.plist (node_modules/electron/dist/Electron.app → CFBundleName "Electron"), which no
// runtime call can change. The Dock only reads "Dunbar" from the PACKAGED bundle, whose CFBundleName/
// CFBundleDisplayName are set by electron-builder's `productName` (see the "build" block in
// package.json). So: dev Dock may still say "Electron"; the packaged Dunbar.app says "Dunbar".
app.setName('Dunbar');

// ── macOS deep linking: `dunbar://` scheme registration + single-instance lock ────────────────────
// Make this app the OS handler for the `dunbar://` custom scheme so the website's circle-invite page
// can hand off to it (`dunbar://circle-invite?token=<token>`, or the path form). This is the RUNTIME
// half — it covers dev (`electron .`, where it registers the running Electron binary, which is
// expected) and complements the PACKAGED declaration in electron-builder.cjs (`protocols` →
// CFBundleURLTypes). Guarded so a registration failure never blocks launch.
try {
  if (!app.isDefaultProtocolClient('dunbar')) {
    const ok = app.setAsDefaultProtocolClient('dunbar');
    console.log(`[deeplink] setAsDefaultProtocolClient('dunbar') -> ${ok}`);
  }
} catch (err) {
  console.warn(`[deeplink] could not register the dunbar:// scheme: ${err && err.message ? err.message : err}`);
}

// Single-instance lock: a `dunbar://` link (or a re-launch) must reach the ALREADY-RUNNING Dunbar
// rather than spawn a second copy that would fight over the single userData DB and the LAN/mDNS
// servers. This is appropriate here — Dunbar is a normal double-clickable macOS app that owns exactly
// one DB + set of servers, so a second live instance is never wanted. The loser hands its argv (which
// on Windows/Linux carries the URL; macOS delivers it via `open-url` instead) to the winner through
// `second-instance`, then quits. A top-level `return` stops the rest of this module from booting in
// the losing process.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  console.log('[deeplink] another Dunbar instance holds the single-instance lock — quitting this one');
  app.quit();
  return;
}

// macOS delivers custom-scheme opens (BOTH cold start and while already running) through `open-url`.
// Registered here at top level so a cold-start URL that arrives before `whenReady` is still caught;
// handleDeepLink buffers it until the embedded app view is ready to receive the route.
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});

// A second launch (e.g. the user re-opens a `dunbar://` link) forwards its argv here so the FIRST
// instance handles it. Harmless on macOS (where `open-url` is the real path) but covers the edge
// cases / other platforms: raise the window and route any `dunbar://` URL found on argv.
app.on('second-instance', (_event, argv) => {
  raiseMainWindow();
  const urlArg = Array.isArray(argv)
    ? argv.find((a) => typeof a === 'string' && a.toLowerCase().startsWith('dunbar://'))
    : null;
  if (urlArg) handleDeepLink(urlArg);
});

// Dunbar app-tile icon (opaque background) reused for the dock, window, and packaged bundle.
const ICON_PNG = path.join(__dirname, 'assets', 'icon.png');

// ONE native SQLite build per process. `dunbar-helper` is symlinked in (as the `dunbar-app` package),
// so its own `require('better-sqlite3')` would resolve to `dunbar-helper/node_modules/better-sqlite3`
// — a second build of the addon alongside the one we load here for the app database. Two builds share
// a module registry but not an Environment, and a `Statement` finalized against the torn-down one
// aborts the process (`Assertion failed: (env) != nullptr` in `~Statement`, killing the app seconds
// after boot). Hand the helper OUR instance before anything opens a database; it then never loads its
// own copy. Must stay above the requires below, which pull in the helper's readers.
require('dunbar-app/src/sqlite').setSqliteDriver(require('better-sqlite3'));

const helper = require('./lib/helper');
const {
  FDA_SETTINGS_URL,
  FDA_SETTINGS_FALLBACK_URL,
  fdaDecision,
  probeFullDiskAccess,
} = require('./lib/fda');
// Once-per-launch latches for the two desktop ACTIVATION milestones (FDA granted, first thread read)
// that complete the funnel the pairing funnel couldn't measure. Emitted via captureAppViewEvent below.
const activationFunnel = require('./lib/activationFunnel');
const appdb = require('./lib/appdb');
const fmHelper = require('./lib/fmHelper');
const modelProviders = require('./lib/modelProviders');
const modelDownload = require('./lib/modelDownload');
const aiKeyScan = require('./lib/aiKeyScan');
const assistantJob = require('./lib/assistantJob');
const mailCandidates = require('./lib/mailCandidates');
const mailCoverage = require('./lib/mailCoverage');
const mailTouchpoints = require('./lib/mailTouchpoints');
const personSearch = require('./lib/personSearch');

// Synced `settings` key for the Connections ▸ Mail opt-in. 'true' → the Apple Mail body miner runs
// during Discover; anything else (default) → it contributes nothing. Persisted like every other
// Assistant setting (assistant-get/set-settings) so it also syncs to the phone.
const MAIL_ENABLED_SETTING = 'assistant_mail_enabled';
// Records that the user has APPLIED email-derived last-contacted touchpoints at least once (set true
// by mail-touchpoints-apply). Purely informational for the UI — it does NOT auto-run anything: the
// scan + write happen ONLY when the user explicitly triggers preview/apply. Off by default.
const MAIL_TOUCHPOINTS_ENABLED_SETTING = 'mail_touchpoints_enabled';
const messages = require('./lib/messages');
const messagesSend = require('./lib/messagesSend');
const mailSend = require('./lib/mailSend');
const mailAccounts = require('./lib/mailAccounts');
const outboundTarget = require('./lib/outboundTarget');
const circleBroadcast = require('./lib/circleBroadcast');
const whatsappSend = require('./lib/whatsappSend');
const { startAppServer } = require('./lib/appServer');
const dbSync = require('./lib/dbSync');
const dbServe = require('./lib/dbServe');
const mdns = require('./lib/mdnsAdvertise');
const syncPort = require('./lib/syncPort');
const { initDesktopNudges } = require('./lib/notifications');
const { initSelfUpdatePoll, buildHandleIndex, resolvePersonId } = require('./lib/selfUpdatePoll');
const callHistory = require('./lib/callHistory');
const linkedinImport = require('./lib/linkedinImport');
const linkedinGeoScrape = require('./lib/linkedinGeoScrape');
const syncNotify = require('./lib/syncNotify');
const mcpServer = require('./lib/mcpServer');
const mcpClientConfig = require('./lib/mcpClientConfig');
const mcpWriteBridge = require('./lib/mcpWriteBridge');
const agentChatEngine = require('./lib/agentChat/engine');
const agentChatProtocol = require('./lib/agentChat/protocol');
const agentChatStoreFactory = require('./lib/agentChat/store');
const infoReplySweep = require('./lib/infoReplySweep');
const infoAnswerModel = require('./lib/infoAnswerModel');
const infoExtractCache = require('./lib/infoExtractCache');
const vcardSweep = require('./lib/vcardSweep');
const infoHandledSignature = require('./lib/infoHandledSignature');
const { filterProposalsForReview } = require('./lib/infoProposalFilter');
const autoInfoRequest = require('./lib/autoInfoRequest');
const inboxUnread = require('./lib/inboxUnread');
const infoAckMessage = require('./lib/infoAckMessage');
const autoRequestScheduler = require('./lib/autoRequestScheduler');
const autoApplyInfoAnswers = require('./lib/autoApplyInfoAnswers');
const { runExclusive } = require('./lib/writeQueue');
const phoneBackup = require('./lib/phoneBackup');
const { nowMs: perfNowMs, formatMs: perfFormatMs, createPhaseRecorder } = require('./lib/syncPhaseTimer');
const { APP_STORE_URL } = require('./lib/appStore');
const { pairedFromSnapshotNames } = require('./lib/pairingState');
const windowState = require('./lib/windowState');
const { isRailPreviewCombo } = require('./lib/railPreviewShortcut');
const { isMailComposeUrl } = require('./lib/mailCompose');
const { isExternalHttpUrl } = require('./lib/externalUrl');
const { performRelayFetch } = require('./lib/relayFetch');
const { forwardGeocode } = require('./lib/forwardGeocode');
const { reverseGeocode } = require('./lib/reverseGeocode');
const googleCalendarOauth = require('./lib/googleCalendarOauth');
const { runGcalConnectImport } = require('./lib/gcalConnectImport');
const { summarizeCalendarConnection } = require('./lib/calendarConnectedState');
const contactsWrite = require('./lib/contactsWrite');
const contactsWritebackState = require('./lib/contactsWritebackState');
const contactsWriteback = require('./lib/contactsWriteback');
const { listAddressBookPeople, readAddressBookCardById } = require('dunbar-app/src/contacts');
const { createAutoWriteback } = require('./lib/autoWriteback');
const { isDebugEnabled } = require('./lib/debugFlag');
const { resolveAppViewScheme, colorSchemeSignalScript } = require('./lib/appViewTheme');
const { parseDeepLink, routeForDeepLink } = require('./lib/deepLink');

// ── Performance diagnostics (opt-in: DUNBAR_PROFILE=1) ────────────────────────────────────────────
// Records per-process CPU/memory, IPC + DB + write-bridge rates, app-view long tasks, and captures V8
// `.cpuprofile`s (⌃⇧D, or automatically on a sustained CPU spike) into
// ~/Library/Application Support/Dunbar/diagnostics/. Read a session back with
// `node scripts/diagnose.mjs`. See lib/diagnostics/index.js for the full rationale.
//
// installEarly() MUST run here — before the first ipcMain registration — because the IPC counter works
// by patching registration. It is a hard no-op when DUNBAR_PROFILE is unset: nothing is patched, no
// timers exist, and normal launches are unaffected.
const diagnostics = require('./lib/diagnostics');
diagnostics.installEarly();

// ── Crash/error REPORTING (distinct from the local profiler above) ────────────────────────────────
// The profiler on the line above is opt-in, local, and writes to disk. This is the thing that
// TRANSMITS: main-process exceptions and unhandled rejections go to Sentry so a fault on someone
// else's Mac is visible at all, instead of dying in a console nobody reads.
//
// It is gated four ways and is a hard no-op unless every gate passes: a `SENTRY_DSN` must be set
// (unset ⇒ inert, which is the state this repository ships in), the user must not have opted out
// (Settings ▸ Privacy ▸ Diagnostics, ON by default, read from the SYNCED `settings` row on every
// report so a toggle takes effect immediately), the payload is assembled by an allowlist, and every
// free-form string is scrubbed. See lib/errorReport/index.js for why there is no `@sentry/electron`.
const { createErrorReporter } = require('./lib/errorReport');
const errorReporter = createErrorReporter({
  dsn: process.env.SENTRY_DSN || '',
  // Read per report, not cached: see the note on `isEnabled`.
  getSetting: (key) => appdb.getSetting(key),
  appVersion: app.getVersion(),
  electronVersion: process.versions.electron,
  // The macOS RELEASE version ('15.6'), not the build — enough to answer "only on 26?", shared by
  // millions of Macs, and what the public privacy page says a report carries.
  osVersion: process.getSystemVersion(),
  isPackaged: app.isPackaged,
  // The SAME anonymous id the app mints for its PostHog events, read out of the synced settings
  // table rather than invented here — one anonymous install id, never an account identity.
  installId: () => appdb.getSetting('anon_id'),
  // Primed on the first report only: the actual person names in this database, so the scrubber can
  // delete them by exact match rather than by heuristic. Used ONLY to recognize themselves — this
  // call is what keeps names OUT of a report, not what puts them in.
  getRedactionNames: () => appdb.listPeopleForSearch().map((p) => p.name),
  log: (line) => dlog(line),
});

// Verbose assistant/sweep diagnostics ([assistant]/[textback]/[vcard]) are gated behind DUNBAR_DEBUG
// (see lib/debugFlag.js) so a normal `npm start` stays quiet. When the flag is off, dlog is a no-op;
// launching with `DUNBAR_DEBUG=1 npm start` restores the full diagnostic output. The diag plumbing
// (the onDiag sinks) stays intact — only the console sink is gated. Genuine error logging
// (console.warn/console.error, and the sweep-error catch lines) is intentionally NOT gated.
function dlog(...args) {
  if (isDebugEnabled()) console.log(...args);
}

/** Where pre-hydrate phone snapshots live: ~/Library/Application Support/Dunbar/backups. */
function phoneBackupDir() {
  return path.join(app.getPath('userData'), 'backups');
}

/** Serialize any thrown value (Error or not) into a readable string with stack when available. */
function describeError(err) {
  if (err instanceof Error) return `${err.name}: ${err.message}\n${err.stack || ''}`;
  try {
    return `non-Error thrown: ${String(err)} :: ${JSON.stringify(err)}`;
  } catch {
    return `non-Error thrown: ${String(err)}`;
  }
}

/** Truncate a token for logs so the full secret never lands in a terminal/log capture. */
function tokenTag(t) {
  return typeof t === 'string' && t.length >= 8 ? `${t.slice(0, 4)}…${t.slice(-2)}` : '(none)';
}

/**
 * Log an UNMISTAKABLE instance identity under `[sync]` so a terminal capture proves WHICH Dunbar
 * served the QR: dev (`npm start`, packaged=false) vs an installed production `Dunbar.app`
 * (packaged=true), the exact `userData`/DB file, and the live people count. If the QR was scanned from
 * the prod app, its identity line (different userData + people count) makes that obvious.
 */
function logSyncIdentity(context) {
  const userData = app.getPath('userData');
  const dbPath = path.join(userData, 'dunbar.db');
  let peopleNote = '(count unavailable)';
  try {
    const c = appdb.summarize();
    peopleNote = `people=${c.people} circles=${c.circles} touchpoints=${c.touchpoints}`;
  } catch {
    // appdb not ready yet — still log the paths, which are the part that disambiguates instances.
  }
  console.log(
    `[sync] instance identity (${context}): packaged=${app.isPackaged} · userData=${userData} · db=${dbPath} · ${peopleNote}`,
  );
}

/**
 * DESKTOP-as-PEER convergence pull (the phone scanned this Mac's QR). The phone (merger) merged the
 * union, called our `/sync-converge`, and handed back its OWN coords — pull the phone's now-merged
 * `/db.sqlite` and hydrate this Mac so BOTH devices land on the union. Every step logs under `[sync]`
 * so a failed pull (ECONNREFUSED / socket hang up / timeout / bad bytes) is VISIBLE instead of being
 * swallowed into `{error:true}`. Shared by the dedicated overlay + the reusable Connect-sources QR.
 */
/**
 * Push a composed sync-completion message to the renderer's always-visible TOAST (the primary channel).
 * Returns whether it actually reached a live renderer — the caller feeds that to
 * `notifySyncCompletion` so a failed hand-off falls back to a native banner instead of going silent.
 */
function pushSyncToast(payload) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.webContents.send('sync-devices-converged', payload);
    return true;
  } catch (err) {
    console.warn(`[sync] toast dispatch failed: ${describeError(err)}`);
    return false;
  }
}

/**
 * Push a throttled transfer-progress tick to the renderer so the Sync overlay + toast can show a
 * determinate bar while the Mac pulls the phone's DB. Best-effort — a missing/destroyed window (the
 * converge can run with the window closed) is a silent no-op; the completion toast is the source of
 * truth. Payload is the pure {@link syncNotify.formatSyncProgress} shape.
 */
function pushSyncProgress(progress) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('sync-devices-progress', progress);
  } catch (err) {
    console.warn(`[sync] progress dispatch failed: ${describeError(err)}`);
  }
}

/**
 * Fire a native OS banner for a completed/failed sync as the SECONDARY channel: only when the user
 * can't see the in-window toast — window hidden/minimized/unfocused/gone, or the toast never reached
 * the renderer (see `syncNotify.shouldNotifyNatively`). On a focused window the toast alone speaks, so
 * the two channels never say the same thing at the same time. Clicking the banner raises/focuses the
 * window (mirrors lib/notifications), where the toast is still waiting. Best-effort: notifications may
 * be unsupported or permission-denied, which must never break the sync.
 */
function notifySyncCompletion(message, options) {
  try {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    if (!syncNotify.shouldNotifyNatively(win, options)) return;
    const { Notification } = require('electron');
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    // `text` is the headline plus any pluggable detail lines flattened onto the banner's single line.
    const n = new Notification({ title: message.title, body: message.text || message.body, silent: false });
    n.on('click', () => {
      const w = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      if (!w) return;
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    });
    n.show();
  } catch (err) {
    console.warn(`[sync] completion notification failed: ${describeError(err)}`);
  }
}

/**
 * How many inbound hydrations are currently replacing the database. Non-zero means the canonical handle
 * is being (or is about to be) swapped, so the background Assistant scheduler must not start a pass —
 * see `hydratePhoneDbBytes` and `autoAssistantScheduler`.
 */
let hydrationDepth = 0;

/**
 * Backup → hydrate → success toast for a received phone DB, shared by the converge PULL
 * ({@link runDesktopConverge}) and the durable PUSH ({@link runDesktopPush}). Computes before/after
 * counts + the circle-assignment signature, saves the pre-hydrate backup, swaps the DB under the write
 * mutex, re-applies the chrome theme, and reports the success message. THROWS on hydrate failure so the
 * caller shows the single failure toast for the sync. `logLabel` keeps each entry-point's log wording.
 *
 * `perf` is an OPTIONAL phase recorder (lib/syncPhaseTimer). The PUSH path passes one because every
 * step below sits inside the window the phone is timing, so "which of backup / parse / merge / commit
 * actually costs the seconds" is only answerable from in here. Measurement only — with no recorder the
 * function behaves exactly as before.
 */
async function hydratePhoneDbBytes(bytes, logLabel, perf = null) {
  const mark = (name, ms) => {
    if (perf) perf.mark(name, ms);
  };
  const timed = (name, fn) => {
    if (!perf) return fn();
    const startedAt = perfNowMs();
    try {
      return fn();
    } finally {
      mark(name, perfNowMs() - startedAt);
    }
  };
  let before = { people: 0, circles: 0, touchpoints: 0 };
  // Cheap circle-assignment checksum BEFORE hydrating. Compared to the post-hydrate value, it tells a
  // circle-reassignment-only sync (no row counts moved) apart from a genuine no-op — see syncNotify's
  // "Circles synced" copy. Defaults to 0 so a read failure just degrades to "no circle change".
  let beforeCircleSig = 0;
  timed('beforeCounts', () => {
    try {
      before = appdb.summarize();
      beforeCircleSig = appdb.circleAssignmentSignature();
    } catch {
      // fall through with zeros — the hydrate log below still tells the story
    }
  });
  // Capture the phone's UNTOUCHED database before any local processing sees it. hydrateFromBytes
  // below migrates + overwrites the canonical DB, and the app's later repair pass rewrites
  // last-contact dates that currently survive ONLY on the phone — this snapshot is the only way back.
  // Synchronous and self-contained: it cannot throw, so a failed backup never blocks the sync.
  phoneBackup.savePhoneSnapshot({ dir: phoneBackupDir(), bytes, onPhase: mark });
  // Serialize the handle swap against any in-flight MCP write (shared mutex) so the sync can't swap
  // the DB mid-write.
  //
  // `hydrationDepth` additionally holds the background scheduler OFF for the whole replacement window.
  // The write mutex alone isn't enough for that: a scheduled pass does provider probes and network
  // sends outside any mutex, so it could have read its candidate list from the handle that is about to
  // be discarded. A depth COUNTER rather than a boolean because converge and push can overlap in
  // principle, and the flag must not be cleared by whichever finishes first.
  hydrationDepth += 1;
  let counts;
  const mutexStartedAt = perfNowMs();
  try {
    counts = await runExclusive(() => {
      // Time spent WAITING for the write mutex rather than hydrating — a push that queues behind an
      // in-flight MCP write pays it, and it would otherwise be indistinguishable from a slow hydrate.
      mark('mutexWait', perfNowMs() - mutexStartedAt);
      return appdb.hydrateFromBytes(bytes, { onPhase: mark });
    });
  } finally {
    hydrationDepth -= 1;
  }
  // A sync can replace `theme_pref`, so re-match the chrome to whatever the merged DB now carries.
  timed('theme', () => applyChromeThemeFromDb());
  // Re-read the circle-assignment checksum on the freshly hydrated DB. A difference with no row-count
  // delta is exactly the "someone moved circles" case; syncNotify gates the "Circles synced" copy on
  // there being no count delta, so this signal can't mislabel an ordinary additive sync.
  let afterCircleSig = beforeCircleSig;
  timed('afterCircleSig', () => {
    try {
      afterCircleSig = appdb.circleAssignmentSignature();
    } catch {
      // keep afterCircleSig == beforeCircleSig → treated as "no circle change"
    }
  });
  const circlesChanged = afterCircleSig !== beforeCircleSig;
  console.log(
    `[sync] ${logLabel} hydrate OK · people ${before.people}→${counts.people} · circles ${before.circles}→${counts.circles} · touchpoints ${before.touchpoints}→${counts.touchpoints} · settings ${counts.settings} · circleSig ${circlesChanged ? 'changed' : 'unchanged'}`,
  );
  // Success confirmation that reports what actually changed (before → after). The renderer toast is the
  // primary channel; the native banner only follows when the window isn't in front. `details` is the
  // extension point for future circle-merge reporting (see git history) — empty for now.
  const details = [];
  const success = syncNotify.buildSyncSuccessMessage(before, counts, details, { circlesChanged });
  // ONLY ANNOUNCE a completed sync when it's worth the user's attention: it CHANGED something (a row
  // count moved, or people were reassigned between circles), OR the user is actively pairing (so even a
  // zero-delta re-pair still confirms the pair worked). A routine background reconcile — the phone
  // calls home on every foreground — that changed nothing stays SILENT: no toast, no native banner.
  // This is what stops the "Already up to date · N people" noise firing on every phone foreground.
  // Failures are NEVER gated here — the callers' catch blocks always surface them.
  const changed = syncNotify.hasSyncDelta(before, counts) || circlesChanged;
  timed('notify', () => {
    if (changed || isPairingSessionActive()) {
      const toastDelivered = pushSyncToast({ counts, before, summary: success.body, message: success });
      notifySyncCompletion(success, { toastDelivered });
    } else {
      console.log(`[sync] ${logLabel} completed with no changes outside a pairing — staying silent`);
    }
  });
  // Desktop pairing funnel (success): a phone DB hydrated WHILE the user is actively pairing (they
  // opened the Pair-devices overlay in the last few minutes) is the "paired" moment. Gated on the same
  // `isPairingSessionActive()` the toast uses, so routine background reconciles — the phone calls home
  // on every foreground — never count as a pairing. Forwarded through the app view's consent-gated
  // pipeline (a no-op if analytics are off); best-effort, never blocks the sync.
  if (isPairingSessionActive()) {
    captureAppViewEvent('desktop_paired', { direction: logLabel, changed });
  }
  // PRIMARY TRIGGER for the automatic Assistant pass: a sync just brought people to this Mac, which is
  // exactly the "I added someone on my phone while I was out, then got home" case. Fires only on a
  // people INCREASE — the phone calls home on every foreground and a zero-delta reconcile has nothing
  // new to act on; the backstop timer covers the rare sync that adds and removes in equal measure.
  //
  // NOT awaited: the `/sync-push` handler answers the phone with this function's result, and the phone
  // must not wait on a provider probe and a send batch. `hydrationDepth` is already back to zero here,
  // so the scheduler's own guard lets the pass through.
  if (autoAssistantScheduler && counts.people > before.people) {
    autoAssistantScheduler
      .notifySyncHydrated({ newPeople: counts.people - before.people })
      .catch((err) => console.warn(`[auto-sched] post-sync pass failed: ${describeError(err)}`));
  }
  return counts;
}

/**
 * One `[sync] push PERF hydrate` line per push: the Mac-side breakdown of everything
 * {@link hydratePhoneDbBytes} did while the phone was still waiting. MEASUREMENT ONLY.
 *
 * Read it against the `[sync] push PERF` line lib/dbServe.js emits for the same push — that one covers
 * receive and ack, this one covers what happened in between, and `total` here should match its
 * `hydrate` phase. `unattributed` is whatever fell between the timed steps; a large value means the
 * split is missing something real.
 */
function logHydratePerf(perf, note) {
  const total = perf.elapsed();
  console.log(
    `[sync] push PERF hydrate · total ${perfFormatMs(total)} · ${perf.format()} · unattributed ${perfFormatMs(total - perf.sum())}${note ? ` · ${note}` : ''}`,
  );
}

/**
 * Durable RETURN-LEG entry point: hydrate a phone DB the phone PUSHED to us (`POST /sync-push`). Wraps
 * {@link hydratePhoneDbBytes} with a START log + non-fatal failure toast (mirroring runDesktopConverge's
 * catch), and resolves `{ ok, contributions }` so the `/sync-push` handler (lib/dbServe.js) can answer
 * the phone with the real outcome AND — on success — this desktop's just-merged pooled
 * `shared_circle_contributions` (see `appdb.readSharedCircleContributionsWire`). That return payload is
 * the missing piece that lets the desktop's LARGER merged contribution set (rows from other
 * contributors the pushing phone never had) reach the phone; previously the ack was a bare
 * `{ok:true}` and nothing propagated back down. The bytes are the phone's ALREADY-merged union, so
 * this is a straight hydrate — no fetch, no pull.
 */
async function runDesktopPush(bytes, mergerLabel) {
  console.log(`[sync] push START (reusable-push) from ${mergerLabel} · received ${bytes.length} bytes`);
  // Desktop pairing funnel (attempt): a phone actually reached this Mac and started transferring while
  // the user is pairing. Gated so a routine call-home push outside a pairing session doesn't count.
  if (isPairingSessionActive()) {
    captureAppViewEvent('desktop_pair_sync_started', { direction: 'push' });
  }
  // MEASUREMENT ONLY. Everything this function does happens while the phone's `PERF sync upload` timer
  // is still running, so this breakdown is the Mac's half of that number — see lib/syncPhaseTimer.js
  // and the `[sync] push PERF` line lib/dbServe.js emits for the transport half.
  const perf = createPhaseRecorder();
  try {
    await hydratePhoneDbBytes(bytes, 'push', perf);
    const contributions = perf.time('contribRead', () => appdb.readSharedCircleContributionsWire());
    logHydratePerf(perf, `${contributions.length} contribution row(s)`);
    return { ok: true, contributions };
  } catch (err) {
    logHydratePerf(perf, 'hydrate FAILED');
    console.error(
      `[sync] push FAILED from ${mergerLabel} · code=${(err && err.code) || 'n/a'} · ${describeError(err)}`,
    );
    const failure = syncNotify.buildSyncFailureMessage(err);
    const toastDelivered = pushSyncToast({ error: true, reason: failure.body, message: failure });
    notifySyncCompletion(failure, { toastDelivered });
    // Desktop pairing funnel (drop-off): a push that failed while the user was pairing. The coarse
    // error code (never the user-facing message body) is enough to tell a Wi-Fi/timeout drop from a
    // refused/bad-bytes one without carrying anything identifying.
    if (isPairingSessionActive()) {
      captureAppViewEvent('desktop_pair_failed', { direction: 'push', code: (err && err.code) || null });
    }
    return { ok: false };
  }
}

async function runDesktopConverge(merger, source) {
  let before = { people: 0, circles: 0, touchpoints: 0 };
  try {
    before = appdb.summarize();
  } catch {
    // fall through with zeros — the fetch/hydrate logs below still tell the story
  }
  console.log(
    `[sync] converge START (${source}) merger=${merger.host}:${merger.port} ctoken=${tokenTag(merger.token)} · before people=${before.people} circles=${before.circles} touchpoints=${before.touchpoints}`,
  );
  // Desktop pairing funnel (attempt): the Mac is pulling the phone's DB to converge while the user is
  // pairing. Gated on an active pairing session so the reusable Connect-sources QR's background
  // converges don't inflate the funnel's attempt step.
  if (isPairingSessionActive()) {
    captureAppViewEvent('desktop_pair_sync_started', { direction: 'converge', source });
  }
  try {
    console.log(`[sync] converge fetchFullDb http://${merger.host}:${merger.port}/db.sqlite?token=${tokenTag(merger.token)}`);
    // Throttle byte progress (first tick, every ~5%, and the terminal 100%) and forward it to the
    // renderer's overlay bar + toast so a multi-MB pull is visibly working instead of a static line.
    const emitProgress = syncNotify.createSyncProgressThrottle();
    const bytes = await dbSync.fetchFullDb({
      host: merger.host,
      port: merger.port,
      token: merger.token,
      // RESILIENT converge pull: iOS can suspend the phone's LAN server mid-transfer (the observed
      // stall at ~12/17 MB → inactivity timeout). Re-pull the whole (consistent) snapshot on a
      // transient stall instead of failing the converge outright; a definitive 403/non-2xx/non-SQLite
      // answer still fails fast. The desktop→phone direction already applied on the phone independently,
      // so this leg is a best-effort catch-up — but retrying makes it usually succeed.
      attempts: dbSync.DEFAULT_FETCH_ATTEMPTS,
      onProgress: (received, total) => {
        const tick = emitProgress(received, total);
        if (tick) pushSyncProgress(tick);
      },
    });
    console.log(`[sync] converge received ${bytes.length} bytes from ${merger.host}:${merger.port}`);
    // Shared backup → hydrate → success-toast path (identical to the durable PUSH). Throws on hydrate
    // failure, caught below to show the single failure toast for the sync.
    await hydratePhoneDbBytes(bytes, 'converge');
    // PULL-BASED CONVERGE RETURN-LEG: this Mac just merged shared_circle_contributions at the SQLite
    // level (row-level LWW — see appdb.hydrateFromBytes) into a set the phone never saw (it only served
    // its PRE-merge bytes for us to pull). Unlike the durable `/sync-push` transport, this pull has no
    // response body of its own to carry the merged rows back — so POST them to the SAME phone LAN
    // server instance we just pulled from. Best-effort and non-fatal: this Mac's own converge already
    // succeeded above regardless of whether this leg lands.
    try {
      const contributions = appdb.readSharedCircleContributionsWire();
      if (contributions.length > 0) {
        const delivered = await dbSync.pushConvergeContributions(merger, contributions);
        console.log(
          `[sync] converge contributions return-leg → ${merger.host}:${merger.port} ${delivered ? 'delivered' : 'FAILED (non-fatal)'} · ${contributions.length} row(s)`,
        );
      }
    } catch (err) {
      console.warn(`[sync] converge contributions return-leg threw (non-fatal): ${describeError(err)}`);
    }
  } catch (err) {
    // Log the FULL error (code + message + stack) — this is exactly the line that was missing when
    // "nothing reached the desktop": a converge that ACKed but whose pull failed left no trace.
    console.error(
      `[sync] converge FAILED (${source}) merger=${merger.host}:${merger.port} · code=${(err && err.code) || 'n/a'} · ${describeError(err)}`,
    );
    // A loud, actionable failure with equal visibility — now that fetchFullDb rejects on premature
    // close/timeout, that rejection must REACH the user, not silently stall the overlay. The toast
    // persists until dismissed (see TOAST_DISMISS_MS) because the reason tells the user what to retry.
    // Circle-merge reporting can pass `details` here too (e.g. what DID land before the break).
    const failure = syncNotify.buildSyncFailureMessage(err);
    const toastDelivered = pushSyncToast({ error: true, reason: failure.body, message: failure });
    notifySyncCompletion(failure, { toastDelivered });
    // Desktop pairing funnel (drop-off): a converge pull that failed while the user was pairing —
    // the counterpart to the push failure above. Coarse error code only, never the message body.
    if (isPairingSessionActive()) {
      captureAppViewEvent('desktop_pair_failed', { direction: 'converge', code: (err && err.code) || null });
    }
  }
}

// Surface (don't swallow) main-process failures — the default handler prints "undefined: undefined"
// for non-Error throws/rejections. Log the FULL detail, then show a safe dialog with real content.
//
// The `errorReporter.report` calls are the REMOTE half of the same idea, and the reason this feature
// exists: the local console line below is only ever read on a developer's own machine, so until now a
// fault on someone else's Mac was invisible. Reporting is deliberately FIRST but cannot displace the
// local behaviour — it swallows every failure internally and returns immediately, so the console line
// and the dialog happen exactly as before whether or not a report was sent (or even attempted).
process.on('uncaughtException', (err) => {
  errorReporter.report(err, { origin: 'uncaughtException', level: 'fatal', handled: false });
  const detail = describeError(err);
  console.error('[main] uncaughtException:\n' + detail);
  try {
    dialog.showErrorBox('Dunbar Desktop error', detail || 'Unknown error (no message)');
  } catch {
    // dialog may be unavailable very early; the console log above is the source of truth.
  }
});
process.on('unhandledRejection', (reason) => {
  errorReporter.report(reason, { origin: 'unhandledRejection', handled: false });
  console.error('[main] unhandledRejection:\n' + describeError(reason));
});

// The RENDERER half. `renderer/renderer.js` runs in a sandboxed page whose crashes never reach the
// handlers above, so an exception there just leaves the UI wedged with no trace anywhere. The page
// forwards a flattened `{ name, message, stack }` over the preload bridge and main does all the
// deciding — consent, scrubbing and the per-run budget are enforced HERE, exactly as they are for a
// main-process fault, so a compromised or buggy page cannot widen what gets transmitted.
//
// `ipcMain.on` (not `handle`): the sender is a `window.onerror` handler and must not await a reply.
// The payload is treated as untrusted: an object is only ever read for those three string fields.
ipcMain.on('diagnostics-renderer-error', (_event, payload) => {
  try {
    const source = payload && typeof payload === 'object' ? payload : {};
    const err = new Error(typeof source.message === 'string' ? source.message : 'Unknown renderer error');
    if (typeof source.name === 'string' && source.name !== '') err.name = source.name;
    err.stack = typeof source.stack === 'string' ? source.stack : '';
    errorReporter.report(err, {
      origin: typeof source.origin === 'string' ? source.origin : 'renderer',
      handled: false,
    });
    // "received", not "reported": this line is the receipt for the IPC hop. Whether anything is
    // transmitted is decided inside report() by the DSN, the consent row and the budget, and it
    // logs its own '[diagnostics] reported <id>' line when it actually sends one.
    dlog('[diagnostics] renderer error received');
  } catch {
    // Reporting a crash must never be able to crash the process it reports to.
  }
});

// The Expo Web export of dunbar-app (produced by `cd ../dunbar-app && npx expo export --platform web`).
// DEV (`electron .`): the sibling repo checkout at ../dunbar-app/dist.
// PACKAGED (.app): electron-builder copies it as an extraResources entry (see package.json `build`)
// to Contents/Resources/dunbar-app/dist, i.e. process.resourcesPath/dunbar-app/dist. It lives OUTSIDE
// app.asar on purpose — it's a static web dir served over http by lib/appServer, not required Node code.
const APP_DIST_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'dunbar-app', 'dist')
  : path.join(__dirname, '..', 'dunbar-app', 'dist');
let appServer = null;

// External (non-web) URL schemes the embedded app view may try to open — the "Text" action fires
// `sms:` (via react-native-web's Linking → window.open), "Call" fires `tel:` (via window.location),
// email routes to `mailto:`, plus FaceTime/Maps. Electron's <webview>/BrowserWindow silently DROP
// navigations to these schemes (window.open is gated by setWindowOpenHandler; a `will-navigate` to a
// non-http scheme is not honored), so without this interception clicking "Text" no-ops instead of
// launching macOS Messages. We catch them and hand them to the OS via shell.openExternal.
const EXTERNAL_URL_SCHEMES = new Set([
  'sms:',
  'imessage:',
  'whatsapp:',
  'tel:',
  'facetime:',
  'facetime-audio:',
  'mailto:',
  'maps:',
  'geo:',
  // System Settings deep-links (e.g. Privacy & Security ▸ Automation) the app opens so a user can
  // grant Dunbar permission to control Messages after a denied send/reaction.
  'x-apple.systempreferences:',
]);

/** True when `url` uses an OS-handled scheme we should route through shell.openExternal. */
function isExternalScheme(url) {
  try {
    return EXTERNAL_URL_SCHEMES.has(new URL(url).protocol.toLowerCase());
  } catch {
    return false;
  }
}

/** Hand a URL to the OS (Messages / dialer / Mail / Maps / default browser), logging any failure. */
function openExternally(url) {
  shell.openExternal(url).catch((err) => {
    console.log('[appview] shell.openExternal failed for', url, ':', String(err));
  });
}

/**
 * Route OS-handled URL schemes (sms:/imessage:/tel:/facetime:/mailto:/maps:/geo:) and http(s) popups
 * from a guest webContents to the OS, so the embedded app's Text/Call/Email/Maps actions actually
 * launch the native app instead of silently no-op'ing inside the <webview>.
 *
 * WHY THE FIRST ATTEMPT MISSED: react-native-web's Linking.openURL dispatches `sms:` (and every
 * scheme except `tel:`) via `window.open(...)`, and `tel:` via `window.location = …`. But a <webview>
 * WITHOUT the `allowpopups` attribute (ours has none) silently DROPS `window.open` — it returns null
 * and `setWindowOpenHandler` is NEVER invoked. So the "Text" (sms:) button hit no hook at all. The
 * real interception now happens in preload-app.js (it overrides window.open in the guest and forwards
 * external schemes over IPC — see the `dunbar-open-external` handler). The handlers below remain as
 * defense-in-depth for the navigation-based paths (`tel:` via window.location, redirects, popups if
 * `allowpopups` is ever added). All are logged so the intercept is observable in the terminal.
 *
 * IMPORTANT: this must NOT hijack in-app navigation. The app is served from http://127.0.0.1:<port>/
 * and expo-router routes with the history API (no full navigation), so we only ever divert non-http
 * external schemes; http(s) navigations (the local app server + route loads) are left untouched.
 */
function wireExternalSchemeHandling(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (isExternalScheme(url)) {
      console.log('[dunbar] external scheme (window-open handler) ->', url);
      openExternally(url);
    } else if (isMailComposeUrl(url)) {
      // A Gmail/Outlook web-compose window.open — send it to the OS default browser (not an in-app
      // Electron window). See lib/mailCompose for the narrow allow-list.
      console.log('[dunbar] mail compose (window-open handler) -> default browser ->', url);
      openExternally(url);
    } else if (/^https?:/i.test(url)) {
      // A real external link opened in a new window/tab — send it to the default browser rather than
      // popping an in-app Electron window.
      console.log('[dunbar] http(s) popup -> default browser ->', url);
      openExternally(url);
    }
    // Never let the webview spawn its own child window; the app is single-view.
    return { action: 'deny' };
  });

  const divertExternalNavigation = (hook) => (event, url) => {
    if (isExternalScheme(url)) {
      console.log(`[dunbar] external scheme (${hook}) ->`, url);
      event.preventDefault();
      openExternally(url);
    } else if (isMailComposeUrl(url)) {
      // Only the allow-listed mail-compose URLs are diverted here; all other in-app http(s)
      // navigation (the local app server + route loads) is left untouched — we never broadly forward
      // http(s) to the browser from a navigation.
      console.log(`[dunbar] mail compose (${hook}) -> default browser ->`, url);
      event.preventDefault();
      openExternally(url);
    }
  };
  contents.on('will-navigate', divertExternalNavigation('will-navigate'));
  contents.on('will-redirect', divertExternalNavigation('will-redirect'));
  // will-frame-navigate carries the url on the event object rather than a 2nd arg.
  contents.on('will-frame-navigate', (event) =>
    divertExternalNavigation('will-frame-navigate')(event, event.url),
  );
}

/**
 * Native window chrome color, read from the shared tokens (theme.generated.json ← theme.ts) so the
 * window background matches the app's LightColors.bg / DarkColors.bg and never drifts. Falls back to
 * the known token values if the generated file is somehow missing.
 */
function themeBg() {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(__dirname, 'renderer', 'theme.generated.json'), 'utf8'));
    return nativeTheme.shouldUseDarkColors ? meta.dark.bg : meta.light.bg;
  } catch {
    return nativeTheme.shouldUseDarkColors ? '#1A1917' : '#F4EEE3';
  }
}

/**
 * Deep-link to System Settings ▸ Privacy & Security ▸ Full Disk Access. macOS cannot pop the grant
 * modal itself (FDA isn't a promptable permission), so this pane is the max achievable. Tries the
 * specific FDA anchor first, then falls back to the Privacy & Security root if that anchor fails.
 * @returns {Promise<string | null>} the URL that opened, or null if both failed.
 */
async function openFullDiskAccessPane() {
  for (const url of [FDA_SETTINGS_URL, FDA_SETTINGS_FALLBACK_URL]) {
    try {
      await shell.openExternal(url);
      return url;
    } catch {
      // Try the next (broader) URL.
    }
  }
  return null;
}

/**
 * Open the System Settings privacy pane the MCP `check_permissions` tool asked for (injected into
 * mcpServer via setPermissionsAdapter). macOS can't grant these programmatically — this just lands the
 * user on the right switch. 'accessibility' → the Accessibility pane; anything else → Full Disk Access.
 */
async function openPermissionPane(which) {
  try {
    if (which === 'accessibility') {
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
      return;
    }
    if (which === 'automation') {
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Automation');
      return;
    }
    await openFullDiskAccessPane();
  } catch (err) {
    console.warn('[mcp] openPermissionPane failed:', describeError(err));
  }
}

let mainWindow = null;
// The embedded app-view <webview> guest webContents, captured when it attaches (app.on
// 'web-contents-created'). The MCP write bridge forwards create_friend/update_friend into it via
// executeJavaScript. Null until the webview attaches / after it's destroyed.
let appViewContents = null;

/**
 * Forward a product-analytics milestone observed in the SHELL into the app view's ONE analytics
 * pipeline, by calling the `window.__dunbarCaptureEvent` hook that `DesktopAnalyticsBridge` registers
 * in the embedded app. This is how desktop-only flows (the pairing funnel) become measurable WITHOUT a
 * second, shell-side PostHog client: the app view owns the consent-gated, deduped, batched SDK, and
 * everything forwarded here inherits its global props (is_desktop:true, platform:'web', OTA identity)
 * so the desktop funnel lines up with the app's own events.
 *
 * Best-effort by construction: a null/destroyed guest, an embedded app bundle too old to expose the
 * hook (the `&&` guard), or an opted-out user (captureEvent is itself a silent no-op) all resolve to
 * "capture nothing". Never throws — a rejected executeJavaScript is swallowed — so an analytics
 * forward can never disturb the pairing/sync path it observes. `void` keeps the injected script's
 * return synchronous (captureEvent is async) so nothing crosses the boundary to be cloned.
 */
function captureAppViewEvent(event, properties = {}) {
  if (!appViewContents || appViewContents.isDestroyed()) return;
  try {
    appViewContents
      .executeJavaScript(
        `void (window.__dunbarCaptureEvent && window.__dunbarCaptureEvent(${JSON.stringify(event)}, ${JSON.stringify(properties)}));`,
      )
      .catch(() => {});
  } catch {
    // executeJavaScript can throw synchronously if the guest went away between the guard and the call.
  }
}
// The last in-app theme preference applied to the chrome (via setChromeTheme). Also used to resolve
// the color scheme forced onto the embedded app <webview> (see applyAppViewColorScheme). Undefined
// until the first setChromeTheme call, which means "follow the OS".
let currentThemePref;
// The Assistant background Discover job (WS-E). A main-process singleton so a long scan/extraction
// survives the user navigating away from the Assistant chrome view and back. Created in whenReady
// once the DB + write bridge are up; null before then.
let assistant = null;
// The desktop daily-nudge scheduler handle (native Notification + deep-link on click). Kept so we
// can dispose its timer/power listener on quit.
let desktopNudges = null;
// The desktop self-update poll (mechanism A): incrementally mines connected local sources (chat.db,
// WhatsApp) into this Mac's own DB on launch/focus/wake + a light timer + a chat.db-wal watcher. Kept
// so we can tear down its timers/watchers/power+focus listeners on quit. See lib/selfUpdatePoll.js.
let selfUpdatePoll = null;
// The currently-live single-use handoff server, if any. Kept so a second "Sync" tears down the
// first (never leak a port/server) and so we can close it on quit.
let activeServer = null;
// When the user last EXPLICITLY opened the dedicated "Pair devices" overlay (the user-initiated QR
// display, `sync-devices-serve`). It marks an ACTIVE PAIRING so a received phone DB during the window
// below announces its completion (a toast + native banner confirming the pair worked) — while a routine
// background reconcile outside the window stays SILENT. The always-on Connect-sources rail QR is
// deliberately NOT counted: it's rendered eagerly at boot (see `initRailPairingQr`), so it is not a
// reliable "the user is pairing right now" signal. 0 = no pairing overlay opened this session.
let lastPairDevicesOverlayAt = 0;
// How long after opening the Pair-devices overlay a received phone DB is still treated as part of that
// pairing (covers scan → pull → merge → converge/push, which the phone completes within seconds).
// Generous on purpose; a routine background sync outside this window announces nothing when it changed
// nothing (see `hydratePhoneDbBytes`).
const PAIRING_SESSION_WINDOW_MS = 5 * 60_000;
/** Whether a user-initiated pairing (dedicated overlay) is recent enough to still own a received sync. */
function isPairingSessionActive(now = Date.now()) {
  return lastPairDevicesOverlayAt !== 0 && now - lastPairDevicesOverlayAt < PAIRING_SESSION_WINDOW_MS;
}
// The single-use LAN server that mirrors THIS Mac's whole DB to a phone ("Mirror to my phone").
let fullDbMirrorServer = null;
// The live Bonjour/mDNS advertisement paired with `fullDbMirrorServer`, so the phone can discover this
// Mac's real reachable address/port even when the QR's baked-in IP is stale/unroutable. Torn down with
// the server. Best-effort (see lib/mdnsAdvertise): a publish failure never breaks the QR/deep-link path.
let syncAdvertisement = null;
// The ALWAYS-ON, REUSABLE "Sync devices" LAN server behind the Connect-sources QR. Unlike
// `fullDbMirrorServer` (single-use — dies after the first fetch/converge/timeout), this one stays live
// so ONE QR/token keeps working across many phone scans AND across reopening the panel. Kept separate
// from the single-use servers so opening/closing the dedicated Sync overlay never tears it down. Only
// `closeReusableSyncServer()` (on quit) ends it. SECURITY TRADEOFF (at the user's explicit request):
// this drops the single-use posture for reusability — it remains loopback/LAN-bound + token-authed.
let reusableSyncServer = null;
// The live Bonjour/mDNS advertisement paired with the ALWAYS-ON reusable sync server. Kept SEPARATE
// from `syncAdvertisement` (single-use mirror) so tearing down a mirror advert never stops the
// reusable one, and so a paired phone's call-home can rediscover this Mac's REAL address + the
// reusable server's ACTUAL bound port after any desktop restart. Held through an advertiser that keys
// the live registration on that port, so an advert can never outlive the port it names (a stale advert
// is worse than none: the phone resolves it and dials a dead socket). Best-effort (see
// lib/mdnsAdvertise): a publish failure never blocks the server. Torn down with the reusable server.
const reusableSyncAdvertiser = mdns.createSyncAdvertiser();
// The stable session token baked into the reusable QR, persisted under userData so reopening the panel
// (and app restarts) reuse the SAME token rather than minting a fresh one each time. Read/created
// lazily on first use — reading/writing our OWN userData file needs no macOS permission (no TCC "App
// Data" prompt) and touches no other app's data.
let reusableSyncToken = null;
// platform -> absolute path of the last Meta DYI archive the user picked. Held in main (not the
// renderer) so filesystem paths never leak into the page; the sync reads from here.
const pickedArchives = {};
// Absolute path of the LinkedIn export the user staged for the batch import. Held in main (like
// pickedArchives) so the filesystem path never leaks into the page; the batched `linkedin-import`
// reads from here. Null until `linkedin-pick` stages a valid file.
let pickedLinkedin = null;
// The ISOLATED LinkedIn login/search surface for the geo-search ("Friends who live in <place>")
// feature. A dedicated hidden-by-default BrowserWindow on the `persist:linkedin` partition so the
// LinkedIn SESSION COOKIES persist across launches WITHOUT Dunbar ever storing credentials — we rely
// only on that webview session. Created lazily on the first auth-open / search, reused thereafter,
// and shown only when the user must sign in or solve a CAPTCHA. Kept in main so no session/URL leaks
// into the page. Null until first use / after it's closed.
let linkedinGeoWindow = null;
// Guards the geo-search handler so only ONE user-initiated search runs at a time (never re-entrant,
// never background). A second click while a search is in flight is rejected with a clear message.
let linkedinGeoSearchInFlight = false;

/**
 * The stable, reusable Sync-devices session token. Persisted at `userData/sync-session-token` so the
 * QR is identical every time Connect sources is opened and across restarts. Permission-free: it only
 * ever reads/writes Dunbar's own userData directory. Falls back to an in-memory token if the file
 * can't be read/written (e.g. a locked disk) so the QR still works for the session.
 */
function getReusableSyncToken() {
  if (reusableSyncToken) return reusableSyncToken;
  const tokenPath = path.join(app.getPath('userData'), 'sync-session-token');
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (/^[0-9a-f]{32}$/.test(existing)) {
      reusableSyncToken = existing;
      return reusableSyncToken;
    }
  } catch {
    // no token file yet (first run) — fall through and create one
  }
  reusableSyncToken = dbServe.generateToken();
  try {
    fs.writeFileSync(tokenPath, reusableSyncToken, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // couldn't persist (harmless) — keep the in-memory token for this session
  }
  return reusableSyncToken;
}

/**
 * The last port the reusable Sync-devices server bound, persisted at `userData/sync-server-port` so the
 * server prefers the SAME port across desktop restarts. This is what keeps a paired phone's stored
 * `last_known_port` valid after a restart: without it every launch minted a fresh ephemeral port, so the
 * phone's fast path always hit a dead port and had to rely solely on mDNS to rediscover the Mac (and
 * silently no-op'd when mDNS didn't resolve). Read lazily; a missing/malformed file just means "bind
 * fresh and record it". Permission-free: only ever reads/writes Dunbar's own userData directory. The
 * read/write/validate rules live in lib/syncPort.js so they're unit-testable without Electron.
 */
function readPreferredSyncPort() {
  return syncPort.readPreferredSyncPort(app.getPath('userData'));
}

/**
 * Persist the reusable sync server's ACTUAL bound port so the next launch prefers it. Best-effort, and
 * called on EVERY successful bind rather than only on a change: skipping the write when the port
 * matched left a first run (or a run after a failed write) with no file at all, which is precisely how
 * a pairing loses its port. The log line is the breadcrumb that explains a later "phone can't reach the
 * Mac" report, so a genuine move says so in those terms.
 */
function writePreferredSyncPort(port, previousPort) {
  if (!syncPort.writePreferredSyncPort(app.getPath('userData'), port)) return;
  console.log(syncPort.describePersistedSyncPort(port, previousPort));
}

/** Tear down the reusable Sync-devices server + its mDNS advertisement (idempotent; called on quit). */
function closeReusableSyncServer() {
  stopReusableSyncAdvertisement();
  if (reusableSyncServer) {
    try {
      reusableSyncServer.stop();
    } catch {
      // already torn down
    }
    reusableSyncServer = null;
  }
}

/**
 * Ensure the ALWAYS-ON, REUSABLE "Sync devices" LAN server is running and return it. Idempotent: the
 * FIRST call starts a persistent, reusable server (non-destructive union — same `mode=syncdevices`
 * contract as before, but it NEVER tears down after a fetch/converge/timeout), keyed to the stable
 * persisted token; every later call reuses that same live server. BOTH entry points go through here —
 * the Connect-sources QR (`connect-sync-serve`) and the dedicated Sync-devices overlay
 * (`sync-devices-serve`) — so they render the SAME byte-identical QR, and opening/closing either panel
 * never invalidates the code or tears the server down. Only `closeReusableSyncServer()` (on quit) ends
 * it, or a spontaneous `done` (which drops the reference so the next call restarts it).
 *
 * Permission-free: it serves only Dunbar's own DB (appdb.exportBytes / readSnapshotJson) + LAN coords
 * + the persisted token — no Full Disk Access, no other-app data, no macOS "App Data" TCC prompt, and
 * no boot/panel-open source probe. It ALSO advertises itself over mDNS (`_dunbarsync._tcp`, TXT
 * `token`) via `startReusableSyncAdvertisement`, so a paired phone's call-home can rediscover this
 * Mac's REAL address + the server's ACTUAL (ephemeral) bound port after a desktop restart — the QR's
 * baked-in host/`hosts=` list only helps for a fresh scan, not for a phone that stored a now-stale port.
 *
 * SECURITY TRADEOFF (at the user's explicit request): a reusable QR is a longer-lived LAN bearer
 * credential granting a full-DB pull — it does not expire per-scan like the old single-use overlay code
 * did, and (with serve-at-boot + mDNS advertise) it is now an always-on, mDNS-discoverable LAN service.
 * It remains loopback/LAN-bound + token-authed — the phone's discovery only accepts an advert whose TXT
 * `token` matches the token it stored at pairing — so the blast radius stays a token holder already on
 * the same LAN.
 */
async function ensureReusableSyncServer() {
  if (!reusableSyncServer) {
    // WARM THE DIGEST CACHE BEFORE WE BIND. The cache starts empty every launch, so the first
    // `/sync-digest.json` probe of a session used to answer `digest: null` — which the phone reads as
    // "no basis for comparison" and answers with a full ~23.9MB `/sync-snapshot.json` pull of a body it
    // already had. Pulls dominate this traffic (one evening session: 287MB pulled vs 145MB pushed), so
    // this one wasted transfer per restart is worth a one-off serialize.
    //
    // BEFORE the bind, not on the first probe, and not concurrently with it. Two reasons, and the
    // ordering one is why this lives HERE rather than at the boot call site:
    //   • A probe must never trigger a serialize — that rule is the entire reason the cache exists.
    //     Warming lazily, or letting an in-flight probe await the warm, keeps the ~250ms cost and just
    //     moves it onto the latency-sensitive path (while holding the phone's socket open for it).
    //   • Doing it here makes "this server never begins listening with a cold cache" STRUCTURAL rather
    //     than a property of one call site: `startFullDbServer` below is the only thing that exposes
    //     the probe, and it cannot accept a connection until this line has returned. Warming at the
    //     serve-at-boot caller instead would leave the same gap open for whichever entry point raced it.
    // Best-effort by construction (warmSnapshotDigestCache never throws): a failed warm leaves the
    // cache empty and the first pass does exactly what it does today.
    const warmed = appdb.warmSnapshotDigestCache();
    console.log(
      `[sync] snapshot digest cache ${warmed.ok ? 'warmed' : 'NOT warmed (probe will answer null)'} in ${warmed.ms}ms`,
    );
    // Prefer the port we bound last launch so the phone's stored `last_known_port` survives a restart.
    const preferredPort = readPreferredSyncPort();
    reusableSyncServer = await dbServe.startFullDbServer({
      getBytes: () => appdb.exportBytes(),
      getSnapshotJson: () => appdb.readSnapshotJson(),
      // UNCHANGED-SYNC PROBE (`GET /sync-digest.json`). The paired phone calls home on every foreground
      // and always reaches THIS server (its stored port is the persisted reusable one, and the mDNS
      // advert below points here), so this is the one server that needs the probe: it lets an unchanged
      // pass move ~90 bytes instead of the whole ~17.7MB snapshot. Answered from a digest cache that a
      // snapshot serve, the post-hydrate refill, and the startup warm above all fill, and that ANY
      // database write invalidates (see appdb.snapshotStateStamp), so it never costs a serialize —
      // including on the first probe of a session. The single-use QR servers below deliberately omit it — they back
      // one-shot manual scans that do a full pass anyway, and 404ing there keeps the phone's fallback
      // path exercised.
      getDigestJson: () => appdb.readSnapshotDigestJson(),
      // Closed-loop converge (sync-devices mode). The reusable server lets this fire again for EACH
      // later phone scan, so one still-live QR supports many syncs — every converge runs the tested
      // full-DB pull + hydrate + progress/toast/backup path in runDesktopConverge.
      onConverge: (merger) => {
        void runDesktopConverge(merger, 'reusable-sync');
      },
      // Durable RETURN-LEG: the phone PUSHES its merged DB here (`POST /sync-push`) instead of us pulling
      // it back — an OUTBOUND transfer the phone completes before iOS can suspend it, closing the
      // reverse-direction gap where our pull got NOTHING. Hydrates via the SAME path as a pulled converge.
      // Awaited so the phone's request resolves with the real hydrate outcome; failures are non-fatal.
      onPush: (bytes, info) => runDesktopPush(bytes, (info && info.host) || 'phone'),
      token: getReusableSyncToken(),
      port: preferredPort,
      reusable: true,
    });
    // Persist the ACTUAL bound port so the NEXT launch prefers the same one — on EVERY bind, not only
    // on a change: the old "skip when unchanged" guard meant a first run whose write failed, or a file
    // deleted underneath us, never got a second chance to record the port a phone is already paired to.
    writePreferredSyncPort(reusableSyncServer.port, preferredPort);
    console.log(
      `[sync] reusable sync server listening on ${reusableSyncServer.host || '(no-lan)'}:${reusableSyncServer.port} token=${tokenTag(reusableSyncServer.token)}`,
    );
    logSyncIdentity('reusable-sync');
    // Advertise the reusable server over mDNS with its ACTUAL bound port + persisted token so the paired
    // phone's call-home can rediscover it after any restart (the ephemeral port always changes).
    startReusableSyncAdvertisement(reusableSyncServer);
    // A reusable session only ends on stop() (quit) — but if it ever does, drop the stale reference and
    // its now-orphaned mDNS advert so the next open starts (and re-advertises) a fresh one.
    reusableSyncServer.done
      .then(() => {
        reusableSyncServer = null;
        stopReusableSyncAdvertisement();
      })
      .catch(() => {});
  }
  return reusableSyncServer;
}

/** Render the QR payload the renderer needs (host/port/deepLink/qrDataUrl) from a started server. */
async function reusableSyncQrPayload(started) {
  const qrDataUrl = started.deepLink
    ? await QRCode.toDataURL(started.deepLink, { margin: 1, width: 320 })
    : null;
  return { host: started.host, port: started.port, deepLink: started.deepLink, qrDataUrl };
}

function createWindow() {
  // Restore the last-used size/position (clamped onto a currently-visible display), falling back to
  // the original centered 980×900 when there's no valid saved state. windowState never throws — a
  // read failure just yields these defaults, so window creation can't be blocked by bad persistence.
  const initialBounds = windowState.getInitialWindowOptions({
    width: 980,
    height: 900,
    minWidth: 720,
    minHeight: 680,
  });
  mainWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: 720,
    minHeight: 680,
    icon: ICON_PNG,
    // No app-name text beside the traffic lights; the in-app nav carries the wordmark instead.
    title: '',
    titleBarStyle: 'hiddenInset',
    // Frosted macOS vibrancy: the window renders a translucent material behind the content. The left
    // sidebar/chrome is semi-transparent (see renderer/styles.css) so the frost reads through, while
    // the opaque app <webview> keeps the main content solid and legible. backgroundColor MUST be
    // transparent for vibrancy to show — an opaque bg would paint over the material.
    vibrancy: 'under-window',
    visualEffectState: 'active',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // The unified shell embeds the real app view in a <webview> (its own preload-app.js gives it
      // the synchronous sql.js client). Enable the tag here; the shell wires it up in renderer.js.
      webviewTag: true,
    },
  });
  // Keep the title empty: stop the document <title> ("Dunbar") from bleeding into the title bar.
  mainWindow.webContents.on('page-title-updated', (e) => e.preventDefault());
  mainWindow.setTitle('');

  // Persist size/position going forward and re-apply the saved maximized/fullscreen state now that the
  // window exists. Best-effort: a save failure is logged inside the module, never fatal here.
  windowState.manage(mainWindow);

  // Authoritatively pin the embedded app <webview>'s preferences. The <webview preload="…"> ATTRIBUTE
  // alone does NOT reliably attach preload-app.js (the synchronous sql.js client) — Electron only
  // honors a preload set here on the embedder's will-attach-webview. Without this the app finds no
  // client, falls back to mock data, and never touches the real DB. Preload must be a plain path.
  mainWindow.webContents.on('will-attach-webview', (_event, webPreferences) => {
    webPreferences.preload = path.join(__dirname, 'preload-app.js');
    webPreferences.contextIsolation = false;
    webPreferences.sandbox = false;
    webPreferences.nodeIntegration = false;
  });

  // Also catch the designer rail-preview shortcut (⌃⇧P) when the SHELL chrome (rail/top-bar) holds
  // focus. The guest gets its own handler on attach (see web-contents-created); both funnel to the same
  // shell-renderer cycle, so a single press never double-cycles regardless of which side has focus.
  attachRailPreviewShortcut(mainWindow.webContents);

  // Name this process in the diagnostics samples and claim ⌃⇧D for a CPU-profile capture while the
  // shell has focus. No-op unless DUNBAR_PROFILE=1.
  diagnostics.attachWebContents(mainWindow.webContents, 'shell');

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Re-send the unread count once the sidebar is actually listening. The boot `refreshUnreadBadge`
  // runs in the same `whenReady` turn as `createWindow()` — i.e. BEFORE this page has parsed and
  // executed renderer.js — so its `desktop-unread-count` send arrives at a window that has not yet
  // registered `onUnreadCount`, and Electron drops it rather than queuing it. Without this re-prime
  // the Today badge stays blank until the next thing that happens to repaint it (window focus, or the
  // 30s poll tick), which is the "count shows up late" lag.
  mainWindow.webContents.once('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('desktop-unread-count', todayUnreadCount);
  });

  // Spike QA hook: DUNBAR_SNAP=/path.png captures the window a few seconds after load.
  if (process.env.DUNBAR_SNAP) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (process.env.DUNBAR_OVERLAY) {
            await mainWindow.webContents.executeJavaScript(
              'window.__dunbarOpenConnect && window.__dunbarOpenConnect()',
            );
            await new Promise((r) => setTimeout(r, 600));
          }
          fs.writeFileSync(process.env.DUNBAR_SNAP, (await mainWindow.webContents.capturePage()).toPNG());
          console.log('[snap] wrote', process.env.DUNBAR_SNAP);
        } catch (err) {
          console.log('[snap] failed', String(err));
        }
      }, 9000);
    });
  }
}

// ── Auto-update (electron-updater, packaged builds only) ──────────────────────────────────────────
// Full-bundle auto-update via the generic provider pointed at https://thedunbar.app/downloads/ (see
// electron-builder.cjs `publish`). electron-updater downloads the whole notarized .app (delivered as
// the `-mac.zip`) and REPLACES everything — including the embedded app view at
// Contents/Resources/dunbar-app/dist — so a single update ships both the desktop shell and the web app.
//
// BOOTSTRAP CAVEAT: this updater ships in 0.2.0. Anyone still on the pre-updater 0.1.0 build has no
// auto-update code, so they must re-download Dunbar.dmg from the website ONCE to reach 0.2.0. From
// 0.2.0 onward every newer version (0.2.1, 0.3.0, …) installs itself — the updater compares the
// running version against latest-mac.yml and pulls anything higher.
//
// Everything here is best-effort and NON-FATAL: a missing feed, an offline machine, or a notary
// hiccup is logged under `[update]` and never blocks launch. Checks run ONLY in packaged builds
// (guarded by app.isPackaged) so `npm start` / dev never reaches the network for updates.

// Re-check cadence for the long-running app: every 6 hours, plus an on-focus re-check that's
// debounced so bouncing between windows can't spam the feed.
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const UPDATE_FOCUS_DEBOUNCE_MS = 60 * 60 * 1000;
let updateCheckTimer = null;
let lastUpdateCheckAt = 0;
let updateDialogOpen = false;

/** Fire a single update check, remembering when so the focus path can debounce. Never throws. */
function runUpdateCheck(reason) {
  lastUpdateCheckAt = Date.now();
  console.log(`[update] checking (${reason})`);
  autoUpdater.checkForUpdates().catch((err) => {
    console.log('[update] check failed:', describeError(err));
  });
}

/**
 * Locally-bundled release notes (release-notes/generated.json), written at build time by
 * scripts/gen-release-notes.mjs. Used ONLY as a fallback when the update feed itself carries no
 * releaseNotes (see resolveNotesText). Best-effort: any read/parse failure yields null.
 */
function loadLocalReleaseNotes() {
  try {
    const p = path.join(__dirname, 'release-notes', 'generated.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    console.log('[update] could not read bundled release notes:', describeError(err));
    return null;
  }
}

/**
 * A newer version finished downloading. Ask (once) whether to restart into it now or later — never
 * force-quit. Now also shows the summarized, customer-facing "what's new" for the update (from the
 * feed's UpdateInfo.releaseNotes, else the locally-bundled generated notes) and offers a
 * "See what's new" button that opens the full release-notes page on the website.
 *   "Restart now"     → quitAndInstall().
 *   "See what's new"  → open https://thedunbar.app/releases#<version>, then re-show this dialog.
 *   "Later"           → leave the update staged (electron-updater installs it on the next quit).
 * Best-effort: a dialog failure is logged, not fatal.
 */
function promptInstallDownloadedUpdate(info) {
  if (updateDialogOpen) return;
  updateDialogOpen = true;
  const version = info && info.version ? `Dunbar ${info.version}` : 'A new version of Dunbar';
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;

  const notesText = resolveNotesText(info, loadLocalReleaseNotes());
  const baseDetail = `${version} has been downloaded. Restart to finish installing — your data is untouched.`;
  const detail = notesText ? `${baseDetail}\n\nWhat's new\n${notesText}` : baseDetail;

  // "See what's new" is only meaningful when we know the version to anchor to.
  const showNotesButton = Boolean(info && info.version);
  const buttons = showNotesButton
    ? ['Restart now', 'See what’s new', 'Later']
    : ['Restart now', 'Later'];
  const seeNotesId = showNotesButton ? 1 : -1;
  const laterId = showNotesButton ? 2 : 1;

  const opts = {
    type: 'info',
    buttons,
    defaultId: 0,
    cancelId: laterId,
    message: 'A Dunbar update is ready',
    detail,
    noLink: true,
  };
  const handle = ({ response }) => {
    updateDialogOpen = false;
    if (response === 0) {
      console.log('[update] user chose Restart now → quitAndInstall');
      // Defer so the dialog fully dismisses before the app tears down to relaunch.
      setImmediate(() => autoUpdater.quitAndInstall());
    } else if (response === seeNotesId) {
      const url = releasesUrlFor(info && info.version);
      console.log(`[update] user chose See what’s new → opening ${url}`);
      shell.openExternal(url).catch((err) => console.log('[update] openExternal failed:', describeError(err)));
      // Re-show the prompt so Restart/Later stay one click away after they read the notes.
      setImmediate(() => promptInstallDownloadedUpdate(info));
    } else {
      console.log('[update] user chose Later → update stays staged for the next quit');
    }
  };
  (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts)).then(handle).catch((err) => {
    updateDialogOpen = false;
    console.log('[update] install prompt failed:', describeError(err));
  });
}

/**
 * Wire electron-updater in a packaged build: log every lifecycle event under `[update]`, silently
 * download an available update, and — once downloaded — offer a non-blocking "Restart now / Later"
 * dialog. Re-checks on a 6-hour interval and on (debounced) window focus. No-ops entirely in dev.
 */
function initAutoUpdate() {
  if (!app.isPackaged) {
    console.log('[update] skipped (dev / not packaged)');
    return;
  }

  autoUpdater.on('checking-for-update', () => console.log('[update] checking-for-update'));
  autoUpdater.on('update-available', (info) =>
    console.log(`[update] update-available ${(info && info.version) || ''}`.trim()),
  );
  autoUpdater.on('update-not-available', (info) =>
    console.log(`[update] update-not-available (running ${(info && info.version) || app.getVersion()})`),
  );
  autoUpdater.on('error', (err) => console.log('[update] error:', describeError(err)));
  autoUpdater.on('download-progress', (p) =>
    console.log(
      `[update] download-progress ${Math.round(p.percent)}% (${Math.round((p.bytesPerSecond || 0) / 1024)} KiB/s)`,
    ),
  );
  autoUpdater.on('update-downloaded', (info) => {
    console.log(`[update] update-downloaded ${(info && info.version) || ''}`.trim());
    promptInstallDownloadedUpdate(info);
  });

  // Check shortly after launch, then on the interval + on focus (debounced).
  runUpdateCheck('startup');
  updateCheckTimer = setInterval(() => runUpdateCheck('interval'), UPDATE_CHECK_INTERVAL_MS);
  app.on('browser-window-focus', () => {
    if (Date.now() - lastUpdateCheckAt >= UPDATE_FOCUS_DEBOUNCE_MS) runUpdateCheck('focus');
  });
}

/**
 * Deep-link the embedded app view to `route` (e.g. `/(tabs)/today?focusPerson=<id>`). The real app
 * runs inside a <webview> (the guest), not the shell's top webContents, so we hand the route to the
 * renderer which dispatches the SAME `dunbar:navigate` CustomEvent the top-bar tabs use — reaching
 * the DesktopNavBridge inside dunbar-app, which calls expo-router (and Today's `focusPerson`).
 */
function navigateAppView(route) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dunbar-navigate-app', route);
  }
}

// ── macOS deep-link routing (the `dunbar://` invite handoff) ───────────────────────────────────────
// A `dunbar://circle-invite?token=…` link (parsed by lib/deepLink) must land the EMBEDDED app view on
// the join screen `/circle-invite/<token>` — the same expo-router route the mobile app uses. We reach
// it by reusing the EXISTING navigation mechanism (navigateAppView → `dunbar-navigate-app` IPC →
// renderer → `dunbar:navigate` CustomEvent → DesktopNavBridge inside dunbar-app), i.e. the very same
// bridge the top-bar tabs and the daily-nudge deep link use — no new navigation path is invented.
//
// Cold start / readiness: a link can arrive before the window, the <webview>, or (most often) the
// guest's expo-router have mounted. We BUFFER the route and flush it once the guest publishes
// `window.__dunbarPathname` (the same "router is mounted and listening" signal the panel-route reload
// replay keys off). FAIL-LOUD: a malformed link, or one we never manage to deliver, is logged (never
// silently dropped).

// The most-recent deep-link route awaiting delivery to the app view (newest wins). Null when idle.
let pendingDeepLinkRoute = null;
// Guards the readiness poll so many rapid links share a single waiter loop.
let deepLinkFlushTimer = null;

/** Bring the main window to the front (restore if minimized). No-op before the window exists. */
function raiseMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

/**
 * True once the embedded app view's guest router is mounted and listening for `dunbar:navigate`. The
 * guest publishes `window.__dunbarPathname` from a DesktopNavBridge effect, so its presence is the
 * same readiness signal `reloadAppView`'s replay uses. Any executeJavaScript failure (guest
 * torn down / mid-reload) reads as "not ready yet".
 */
async function appViewRouterMounted() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (!appViewContents || appViewContents.isDestroyed()) return false;
  try {
    return await appViewContents.executeJavaScript('(typeof window.__dunbarPathname === "string")');
  } catch {
    return false;
  }
}

/**
 * Deliver the buffered deep-link route to the app view once its guest router is ready. Polls (~150ms)
 * up to a deadline; on readiness it raises the window and drives the app view through navigateAppView
 * (the same bridge a tab click / daily nudge uses). Fail-loud: if the app view never becomes ready in
 * time the route is logged as UNDELIVERED rather than dropped in silence.
 */
function flushDeepLink() {
  if (!pendingDeepLinkRoute) return;
  if (deepLinkFlushTimer) return; // a waiter is already polling
  const deadline = Date.now() + 60000;
  const tick = async () => {
    deepLinkFlushTimer = null;
    if (!pendingDeepLinkRoute) return;
    const route = pendingDeepLinkRoute;
    if (await appViewRouterMounted()) {
      pendingDeepLinkRoute = null;
      raiseMainWindow();
      console.log(`[deeplink] app view ready — routing to ${route}`);
      navigateAppView(route);
      return;
    }
    if (Date.now() < deadline) {
      deepLinkFlushTimer = setTimeout(tick, 150);
    } else {
      console.error(
        `[deeplink] app view never became ready within 60s — deep-link route NOT delivered: ${route}`,
      );
    }
  };
  deepLinkFlushTimer = setTimeout(tick, 0);
}

/**
 * Parse + route an incoming `dunbar://…` deep link. Raises the window immediately (so the app comes
 * forward even while the view boots) and buffers the route for delivery once the app view is ready.
 * Fail-loud on a malformed/unrelated link — it is logged and ignored, never routed.
 */
function handleDeepLink(url) {
  console.log(`[deeplink] received: ${url}`);
  const parsed = parseDeepLink(url);
  if (!parsed) {
    console.warn(`[deeplink] ignored — not a recognized dunbar:// invite link: ${url}`);
    return;
  }
  const route = routeForDeepLink(parsed);
  if (!route) {
    console.error(
      `[deeplink] parsed kind=${parsed.kind} but could not build a route (token=${tokenTag(parsed.token)})`,
    );
    return;
  }
  console.log(`[deeplink] parsed kind=${parsed.kind} token=${tokenTag(parsed.token)} -> ${route}`);
  raiseMainWindow();
  pendingDeepLinkRoute = route;
  flushDeepLink();
}

/**
 * Designer rail-preview shortcut (⌃⇧P) forward. The cycle logic + `railPreviewMode` state live in the
 * SHELL renderer, but the combo has to be caught at the main process (via `before-input-event`) because
 * the app <webview> guest usually owns keyboard focus, so a plain renderer keydown never fires. Both the
 * guest and the shell webContents route here; we hand the shell renderer a single IPC nudge to run its
 * one cycle path — never main's job to know the modes.
 */
function cycleRailPreviewFromShortcut() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dunbar-cycle-rail-preview');
  }
}

/**
 * Attach the ⌃⇧P interceptor to a webContents. Claims the combo before the page sees it (⌃⇧P has no
 * text meaning, so this is safe) and forwards to the shell renderer. Used for BOTH the guest app-view
 * and the shell chrome so the shortcut works no matter which has focus.
 */
function attachRailPreviewShortcut(contents) {
  if (!contents || contents.isDestroyed()) return;
  contents.on('before-input-event', (event, input) => {
    if (!isRailPreviewCombo(input)) return;
    event.preventDefault();
    cycleRailPreviewFromShortcut();
  });
}

/** True when the Expo Web export exists so the embedded app view can be served. */
function appBuildExists() {
  return fs.existsSync(path.join(APP_DIST_DIR, 'index.html'));
}

/**
 * Start (once) the local static server for the Expo Web build (dunbar-app/dist). The unified shell
 * embeds this URL in a <webview> whose preload-app.js installs the synchronous sql.js client, so the
 * real Today/Circles/Insights/Settings/person screens run against the local database.
 * @returns {Promise<string | null>} the server URL, or null if the build is missing.
 */
async function ensureAppServer() {
  if (!appBuildExists()) return null;
  if (!appServer) {
    // Keep the app-view port STABLE across launches: the <webview>'s localStorage is origin-scoped
    // (scheme+host+port), so a fresh random port each launch would orphan desktop-only state like the
    // circle column grouping. We persist the bound port and prefer it next time.
    const portFile = path.join(app.getPath('userData'), 'app-view-port');
    let preferredPort;
    try {
      const saved = parseInt(fs.readFileSync(portFile, 'utf8').trim(), 10);
      if (Number.isInteger(saved) && saved > 0) preferredPort = saved;
    } catch {
      // no saved port yet (or unreadable/malformed) — bind fresh and record it below
    }
    appServer = await startAppServer(APP_DIST_DIR, { preferredPort });
    if (appServer.port !== preferredPort) {
      try {
        fs.writeFileSync(portFile, String(appServer.port));
      } catch {
        // best-effort: a failed write just means we may re-pick a port next launch, never fatal
      }
    }
  }
  return appServer.url;
}

function closeActiveServer() {
  if (activeServer) {
    try {
      activeServer.close();
    } catch {
      // already closing / closed
    }
    activeServer = null;
  }
}

/** Stop the current mDNS advertisement (idempotent, best-effort). */
function stopSyncAdvertisement() {
  if (syncAdvertisement) {
    try {
      syncAdvertisement.stop();
    } catch {
      // advertiser already torn down / never published
    }
    syncAdvertisement = null;
  }
}

/**
 * Begin advertising the live sync session over mDNS so the phone can discover this Mac's reachable
 * address regardless of the (possibly stale) IP baked into the QR. Advertised even when `started.host`
 * is null — that's exactly the case mDNS rescues. Best-effort; failures are logged, not fatal.
 */
function startSyncAdvertisement(started) {
  stopSyncAdvertisement();
  syncAdvertisement = mdns.advertiseSyncService({ port: started.port, token: started.token });
  if (syncAdvertisement && syncAdvertisement.error) {
    console.warn('[sync] mDNS advertising unavailable; QR/deep-link only:', syncAdvertisement.error.message);
    return;
  }
  // Report only CONFIRMED registrations as advertised. The old code logged success off the pure-JS
  // library's internal `up` event, which fired even when Apple's responder never published the service
  // — so the terminal claimed the rescue path was live while `dns-sd -B` saw nothing.
  syncAdvertisement.whenRegistered.then(({ ok, transport, detail }) => {
    if (ok) {
      console.log(
        `[sync] mDNS advertised _dunbarsync._tcp on port ${started.port} via ${transport} (registration CONFIRMED); hosts=${(started.hosts || []).join(',') || '(none)'}`,
      );
    } else {
      console.warn(
        `[sync] mDNS advert NOT confirmed for port ${started.port} (transport=${transport}): ${detail} — the phone may not discover this Mac; QR/deep-link only`,
      );
    }
  });
}

/** Stop the reusable server's mDNS advertisement (idempotent, best-effort). */
function stopReusableSyncAdvertisement() {
  reusableSyncAdvertiser.stop();
}

/**
 * Advertise the ALWAYS-ON reusable sync server over mDNS (`_dunbarsync._tcp`) so a paired phone's
 * call-home can rediscover this Mac after any desktop restart. The advert MUST carry the reusable
 * server's ACTUAL bound `port` (ephemeral, changes each launch) and its persisted `token` in the TXT
 * record: the phone's discovery (`pickSyncService` → `serviceTokenMatches` in dunbar-app's
 * full-db-wire) only accepts an advert whose TXT `token` equals the token it stored at pairing, so this
 * is what lets it resolve the current host:port instead of the stale one baked into the QR. Uses a
 * SEPARATE handle from the single-use mirror advert so their lifecycles never stomp each other.
 * Best-effort; a publish failure is logged and never blocks the server.
 */
function startReusableSyncAdvertisement(started) {
  // Keyed on the ACTUAL bound port: if the server ever re-binds elsewhere, this re-publishes so the
  // advert can never point the phone at a port nothing is listening on. Unchanged coords are a no-op,
  // so re-driving it on every bind doesn't churn the system responder.
  const { handle, changed } = reusableSyncAdvertiser.ensure({ port: started.port, token: started.token });
  if (!changed) return;
  if (handle && handle.error) {
    console.warn('[sync] reusable mDNS advertising unavailable; QR/deep-link only:', handle.error.message);
    return;
  }
  // This log line is the ONLY signal the user has that a paired phone can still find this Mac after a
  // port move, so it must reflect a REAL registration with the system responder — never a library's
  // optimistic internal state (see lib/mdnsAdvertise). An unconfirmed advert warns loudly instead.
  handle.whenRegistered.then(({ ok, transport, detail }) => {
    if (ok) {
      console.log(
        `[sync] reusable mDNS advertised _dunbarsync._tcp on port ${started.port} via ${transport} (registration CONFIRMED)`,
      );
    } else {
      console.warn(
        `[sync] reusable mDNS advert NOT confirmed for port ${started.port} (transport=${transport}): ${detail} — a paired phone will NOT be able to rediscover this Mac if its stored port goes stale; re-pair via QR if sync stops working`,
      );
    }
  });
}

function closeFullDbMirrorServer() {
  stopSyncAdvertisement();
  if (fullDbMirrorServer) {
    try {
      fullDbMirrorServer.stop();
    } catch {
      // already torn down
    }
    fullDbMirrorServer = null;
  }
}

// ── In-app MCP server (read-only) ──────────────────────────────────────────────────────────────
// Absolute path to the bundled stdio↔HTTP bridge. In dev this is ./bin/... ; in a packaged app
// __dirname is inside app.asar, so it becomes Contents/Resources/app.asar/bin/... — which is exactly
// what the Claude Desktop config launches via ELECTRON_RUN_AS_NODE (Electron keeps asar support).
const MCP_BRIDGE_PATH = path.join(__dirname, 'bin', 'dunbar-mcp-bridge.js');

/**
 * Start the MCP server iff the persisted enable setting is on (default ON — only an explicit disable
 * keeps it off). Never fatal: a failure to start MCP must not take the app down, so we log + surface
 * it and carry on. Rebuilds the app menu afterward so its MCP state/labels reflect reality.
 */
async function maybeStartMcpServer() {
  // Wire the write bridge so the (consent-gated) create_friend/update_friend tools can forward into the
  // app view. `writeBridge` is registered even when the server is off, so it's ready on later enable.
  mcpWriteBridge.configure({ getAppViewContents: () => appViewContents });
  mcpServer.setWriteBridge(mcpWriteBridge.forwardWrite);
  // Wire the permissions adapter for the check_permissions tool: FDA is probed by the server itself
  // (lib/fda is pure), but Accessibility status and opening a System Settings pane need Electron.
  mcpServer.setPermissionsAdapter({
    probeAccessibility: isAccessibilityTrusted,
    openSettings: openPermissionPane,
  });
  // Wire the message_circle sender: the SEND lives in main (lib/messagesSend), not the app bridge, so
  // the (consent-gated) MCP message_circle tool forwards to the same background-broadcast path the
  // in-app Ask-Dunbar chat uses.
  mcpServer.setMessageCircleSender((args) => runMessageCircleBroadcast(args || {}));
  if (!mcpServer.isEnabled(appdb)) return;
  try {
    const status = await mcpServer.start({ appdb, writeBridge: mcpWriteBridge.forwardWrite });
    console.log(`[mcp] server listening on ${status.url}`);
  } catch (err) {
    console.error('[mcp] failed to start:', describeError(err));
  } finally {
    buildAppMenu();
  }
}

/** Build the two copy-paste client configs (Cursor HTTP + Claude Desktop stdio) for the live server. */
function mcpConfigs(status) {
  if (!status.url) return null;
  return {
    cursor: mcpClientConfig.prettyJson(mcpClientConfig.cursorConfig({ url: status.url, token: status.token })),
    claude: mcpClientConfig.prettyJson(
      mcpClientConfig.claudeDesktopConfig({
        execPath: process.execPath,
        bridgePath: MCP_BRIDGE_PATH,
        url: status.url,
        token: status.token,
      }),
    ),
  };
}

/** Toggle the MCP server on/off, persist the choice, (re)build the menu, and return the new status. */
async function setMcpEnabled(enabled) {
  mcpServer.setEnabled(appdb, enabled);
  if (enabled) {
    try {
      await mcpServer.start({ appdb, writeBridge: mcpWriteBridge.forwardWrite });
    } catch (err) {
      console.error('[mcp] failed to start:', describeError(err));
    }
  } else {
    await mcpServer.stop();
  }
  buildAppMenu();
  return mcpServer.getStatus();
}

/** Show the MCP connection info (port + token) with buttons to copy each client config. */
function showMcpConnectionInfo() {
  const status = mcpServer.getStatus();
  if (!status.running) {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      message: 'Dunbar MCP server is off',
      detail: 'Enable it from the MCP menu to get a loopback endpoint and bearer token.',
      buttons: ['OK'],
    });
    return;
  }
  const configs = mcpConfigs(status);
  const detail =
    `Endpoint (loopback, read-only):\n${status.url}\n\n` +
    `Bearer token:\n${status.token}\n\n` +
    'Choose a config to copy to the clipboard, then paste it into your MCP client.';
  dialog
    .showMessageBox(mainWindow, {
      type: 'info',
      message: 'Dunbar MCP connection info',
      detail,
      buttons: ['Copy Cursor config', 'Copy Claude Desktop config', 'Close'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })
      .then(({ response }) => {
      if (response === 0) clipboard.writeText(configs.cursor);
      else if (response === 1) clipboard.writeText(configs.claude);
    });
}

/** Toggle the write-consent gate from the menu (persisted), then rebuild the menu to reflect it. */
function setMcpWritesEnabled(enabled) {
  mcpServer.setWritesEnabled(appdb, enabled);
  buildAppMenu();
}

/** Show the rolling in-memory log of applied MCP writes (tool, target id, per-field outcomes). */
function showMcpWriteActivity() {
  const log = mcpServer.getWriteLog();
  const detail =
    log.length === 0
      ? 'No MCP writes have been applied since launch.'
      : log
          .slice()
          .reverse()
          .map((e) => {
            const when = new Date(e.at).toLocaleString();
            const who = e.name ? `${e.name} (${e.id})` : e.id;
            const fields = (e.fields || []).join(', ') || '—';
            return `${when} · ${e.tool} · ${who}\n    ${fields}`;
          })
          .join('\n\n');
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    message: 'Recent MCP write activity',
    detail,
    buttons: ['Close'],
    noLink: true,
  });
}

// The live application menu. Built ONCE and then refreshed in place — see `buildAppMenu`.
let appMenu = null;

/**
 * Build the macOS application menu. Standard roles keep copy/paste/quit working; a dedicated "MCP"
 * menu carries the read-only server's toggle + connection-info/config-copy actions — the minimal but
 * usable settings surface (a heavy in-app settings pane would be overkill for v1).
 *
 * Built exactly once; later calls only refresh item state. This used to rebuild and re-set the whole
 * menu on every MCP state change, which destroys the live NSMenu tree — and macOS 26 walks a freshly
 * launched app's menus in the background (Apple Intelligence calls `-[NSMenu _simulateOpening:]`,
 * populating each submenu through Electron's menu delegate). Replacing the tree mid-walk left that
 * delegate on a dead menu and segfaulted the browser process seconds after launch. Item state is
 * cheap to mutate, so the tree now lives for the life of the app.
 */
function buildAppMenu() {
  if (appMenu) {
    refreshAppMenuState();
    return;
  }
  const template = [
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      label: 'MCP',
      submenu: [
        {
          id: 'mcp-enabled',
          label: 'Enable MCP Server (read-only)',
          type: 'checkbox',
          click: (item) => setMcpEnabled(item.checked),
        },
        {
          // SEPARATE write-consent gate (default ON). Distinct from the read-enable toggle above —
          // create_friend/update_friend are permitted unless this is explicitly turned off.
          id: 'mcp-writes',
          label: 'Enable Writes (add/update friends)',
          type: 'checkbox',
          click: (item) => setMcpWritesEnabled(item.checked),
        },
        { label: 'Show Recent Write Activity…', click: showMcpWriteActivity },
        { type: 'separator' },
        { id: 'mcp-connection-info', label: 'Show Connection Info…', click: showMcpConnectionInfo },
        {
          id: 'mcp-copy-cursor',
          label: 'Copy Cursor Config (HTTP)',
          click: () => copyMcpConfig('cursor'),
        },
        {
          id: 'mcp-copy-claude',
          label: 'Copy Claude Desktop Config (stdio)',
          click: () => copyMcpConfig('claude'),
        },
      ],
    },
  ];
  appMenu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(appMenu);
  refreshAppMenuState();
}

/** Mirror live MCP state (server on/off, write consent) onto the existing menu items. */
function refreshAppMenuState() {
  if (!appMenu) return;
  const running = !!mcpServer.getStatus().running;
  const apply = (id, props) => {
    const item = appMenu.getMenuItemById(id);
    if (item) Object.assign(item, props);
  };
  apply('mcp-enabled', { checked: running });
  apply('mcp-writes', { checked: mcpServer.areWritesEnabled(appdb) });
  apply('mcp-connection-info', { enabled: running });
  apply('mcp-copy-cursor', { enabled: running });
  apply('mcp-copy-claude', { enabled: running });
}

/** Copy an MCP client config, resolved at click time so it is never a stale build-time snapshot. */
function copyMcpConfig(client) {
  const configs = mcpConfigs(mcpServer.getStatus());
  if (configs && configs[client]) clipboard.writeText(configs[client]);
}

// ── Chrome theme (follows the app's in-app theme preference) ──────────────────────────────────────
// The desktop chrome (left nav + Connect/Sync overlays + toasts) is entirely theme-token driven: the
// generated renderer CSS flips its `--c-*` vars via a single `@media (prefers-color-scheme: dark)`.
// Setting `nativeTheme.themeSource` to 'light' | 'dark' | 'system' flips that media query for the
// whole app (chrome + embedded app-view) with NO CSS change. We drive it from the app's in-app theme
// preference (`theme_pref` in the shared SQLite settings table: 'system' | 'light' | 'dark') so the
// chrome matches the app content instead of only the OS scheme. The DUNBAR_THEME env var still wins
// as a QA hard-override.

/** Map an app theme preference to a valid `nativeTheme.themeSource`; anything unknown → 'system'. */
function mapThemePref(pref) {
  return pref === 'light' || pref === 'dark' ? pref : 'system';
}

/**
 * Set the chrome (and app-view) color scheme from an app theme preference, honoring the QA override.
 * `DUNBAR_THEME=light|dark` forces the scheme regardless of the app pref; otherwise the pref decides
 * ('system' follows the OS). Safe to call repeatedly — it's a plain assignment.
 */
function setChromeTheme(pref) {
  currentThemePref = pref;
  const forced = process.env.DUNBAR_THEME;
  nativeTheme.themeSource = forced === 'light' || forced === 'dark' ? forced : mapThemePref(pref);
  // The chrome follows themeSource, but the embedded app <webview>'s prefers-color-scheme is
  // unreliable in this transparent/vibrancy window (it can stick dark while the OS + chrome are
  // light). Force it explicitly to the resolved scheme so the app view tracks the same source of
  // truth the chrome does.
  applyAppViewColorScheme();
}

/**
 * Force the embedded app <webview>'s `prefers-color-scheme` to the scheme resolved from the current
 * in-app theme preference (+ the QA override + the real OS appearance). react-native-web's
 * `useColorScheme()` reads this media query, so this is what makes the app view resolve LIGHT in
 * light mode. `nativeTheme.themeSource` alone themes the native chrome but does not reliably reach a
 * guest webContents in a transparent/vibrancy window, so we drive the guest's media directly over
 * CDP. Emulation updates the guest's LIVE MediaQueryList, so the app view also reacts to OS light/
 * dark toggles (via nativeTheme's `updated` event) and in-app System/Light/Dark switches (via the
 * `set-chrome-theme` IPC). Best-effort + never throws: the guest may not be attached yet (a later
 * `dom-ready` re-applies) or a developer may hold its debugger (we skip rather than crash).
 *
 * NOTE: emulation keeps `matchMedia(...).matches` truthful but does NOT dispatch a MediaQueryList
 * `change` event, so react-native-web's `useColorScheme()` won't re-render on a LIVE switch (a reload
 * was needed). So we ALSO publish the resolved scheme into the guest (`window.__dunbarColorScheme` +
 * a `dunbar-color-scheme` event) which the app subscribes to (dunbar-app use-theme.ts), making OS +
 * in-app pref switches update the app view with no manual refresh.
 */
function applyAppViewColorScheme() {
  const contents = appViewContents;
  if (!contents || contents.isDestroyed()) return;
  // 'system' follows the OS. With themeSource left at 'system', shouldUseDarkColors reports the live
  // OS appearance; when the pref forces light/dark it reports that (and resolveAppViewScheme ignores
  // it in that case anyway), so reading it here is correct for every pref.
  const value = resolveAppViewScheme(currentThemePref, {
    osDark: nativeTheme.shouldUseDarkColors,
    forced: process.env.DUNBAR_THEME,
  });
  try {
    if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
    contents.debugger
      .sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value }],
      })
      .catch((err) => console.warn(`[appview-theme] setEmulatedMedia failed: ${describeError(err)}`));
  } catch (err) {
    // A failed attach (e.g. DevTools already owns the guest's debugger) just leaves the app view on
    // its own media query — non-fatal, and the chrome is unaffected.
    console.warn(`[appview-theme] could not force app-view color scheme: ${describeError(err)}`);
  }
  // Push the explicit signal so the app re-resolves live even though CDP media emulation fires no
  // MediaQueryList `change` event. Independent of the debugger path above, and never fatal.
  contents
    .executeJavaScript(colorSchemeSignalScript(value), true)
    .catch((err) => console.warn(`[appview-theme] color-scheme signal failed: ${describeError(err)}`));
}

/**
 * Re-read the app's persisted theme preference from the shared DB and apply it to the chrome. Used at
 * boot (once the DB is up) and after every sync `hydrateFromBytes` (a sync can change `theme_pref`).
 * Live in-app toggles arrive separately over the `set-chrome-theme` IPC. Never throws.
 */
function applyChromeThemeFromDb() {
  let pref;
  try {
    pref = appdb.getSetting('theme_pref');
  } catch {
    pref = undefined;
  }
  setChromeTheme(pref);
}

// ── Unread badge (Dock ⌘-Tab + "Today" sidebar tab) ───────────────────────────────────────────────
// Painted from MAIN so it stays live on EVERY tab — and even before the Today inbox has ever mounted.
// The embedded app view only renders Today when that tab is active, so a renderer-owned count (the old
// `setDesktopUnreadCount` path) went stale the instant you left Today. Main is now the single writer.
let unreadBadgeTimer = null;
let lastDockBadge = -1;
const UNREAD_BADGE_POLL_MS = 30 * 1000;

// ── recentDirections scan coalescing + contacts cache (Inbox-lag fix, Phase 1) ──────────────────────
// The badge refresher runs a FULL 8.3k-contact + chat.db/WhatsApp scan SYNCHRONOUSLY on the main thread
// on boot / every focus / 30s / resume. While one runs, the Today inbox's cache-first
// `messages-recent-directions` IPC can't be serviced — measured ~3.6s queued behind the boot flurry
// (boot + the focus that fires as the window appears stacking back-to-back), and ~1.2s when an interval
// / focus scan overlaps an Inbox interaction. Two cheap guards cut that main-thread occupancy without
// changing what the badge shows:
//   1) COALESCE — skip a scan whose result would be near-identical to one that JUST ran (the boot+focus
//      double-fire, rapid chrome↔webview focus). The 30s interval still guarantees freshness.
//   2) CONTACTS CACHE — the ~8.3k-row `listContactsForSearch()` is reloaded on every scan; cache it on a
//      short TTL so back-to-back scans reuse it. Contacts change rarely mid-session and the badge
//      tolerates brief staleness. (Phase 2 moves the scan itself off-thread; this trims it meanwhile.)
let lastBadgeScanAt = 0;
// Below the 30s interval, above a focus/boot burst — long enough to drop stacked triggers, short enough
// that a genuine return-to-app (focus after being away) still refreshes.
const BADGE_SCAN_COALESCE_MS = 5 * 1000;
let contactsForScanCache = null; // { at: number, list: object[] } | null
const CONTACTS_SCAN_CACHE_TTL_MS = 60 * 1000;
/** Search-contacts list for the recency scans, cached on a short TTL to spare the main thread the ~8.3k-row reload every scan. */
function getContactsForScan() {
  const now = Date.now();
  if (contactsForScanCache && now - contactsForScanCache.at < CONTACTS_SCAN_CACHE_TTL_MS) {
    return contactsForScanCache.list;
  }
  const list = appdb.listContactsForSearch();
  contactsForScanCache = { at: now, list };
  return list;
}
// Mirror of CONVERSATION_WINDOW_MS in dunbar-app's TodayStream.tsx: how far back the inbox draws
// conversations. The badge must use the SAME window as the list, or it reports unread threads too old
// to be rendered anywhere. Change both together.
const UNREAD_BADGE_WINDOW_MS = 180 * 24 * 60 * 60 * 1000;

// The Dock badge is the sum of BOTH things the sidebar badges separately: unread Today conversations
// and Assistant items needing action. They're owned by different processes — Today unread is computed
// here in main straight from chat.db, while the Assistant count (pending review findings + recently
// updated + merge suggestions) is owned by the host renderer and pushed over IPC. Each sidebar tab
// still shows only its own number; only the Dock adds them up.
let todayUnreadCount = 0;
let assistantBadgeCount = 0;

const asBadgeCount = (value) =>
  Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

// ── Dock badge PERMISSION (the reason a correct count can still paint nothing) ───────────────────
// `app.setBadgeCount()` / `app.dock.setBadge()` require macOS NOTIFICATION permission. Without it the
// calls "succeed" and even read back (`app.dock.getBadge()` returns the number) while the Dock stays
// blank — which is exactly the symptom we chased: the count was right the whole time.
//
// macOS only grants that permission to an app that has ASKED, and the only way to ask from Electron is
// to show a notification once. Two things must therefore be true:
//   1. the app has shown a notification at least once (this function), and
//   2. the binary is properly code-signed — Electron 42+ notifies through UNNotification, which
//      silently refuses `linker-signed` dev builds (see scripts/resign-dev-electron.sh).
// The `failed` listener exists because that refusal is otherwise invisible: no throw, no log, nothing.
// PER BUNDLE IDENTITY, not per install. macOS grants notification permission to a bundle id, and dev
// (`com.github.Electron`, the unpackaged Electron.app npm installs) and the packaged build
// (`com.dunbar.desktop`) are two different identities — yet `app.setName('Dunbar')` points BOTH at the
// same userData dir, so they share this settings table. A single flag would let a dev run mark the ask
// "done" and permanently suppress it in the shipped app, which is the one that can actually be granted.
const BADGE_PERMISSION_ASKED_KEY = app.isPackaged
  ? 'desktop_notification_permission_asked_packaged'
  : 'desktop_notification_permission_asked_dev';

/**
 * Ask macOS for notification permission ONCE, so the Dock badge is allowed to paint. Best-effort and
 * never throws: a denied or unsupported result simply leaves the badge blank, which is what already
 * happens. Logs the outcome either way — silent failure here is what made this expensive to find.
 */
function ensureBadgePermission() {
  if (process.platform !== 'darwin') return;
  try {
    if (appdb.getSetting(BADGE_PERMISSION_ASKED_KEY)) return;
    const { Notification } = require('electron');
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) {
      console.log('[dunbar] dock badge: notifications unsupported — badge cannot paint');
      return;
    }
    // Deliberately a real, useful first-run message rather than an empty ping: the OS prompt appears
    // alongside it, so the ask is self-explaining instead of arriving with no context.
    const n = new Notification({
      title: 'Dunbar',
      body: 'Unread message counts will appear on the Dunbar icon in your Dock.',
      silent: true,
    });
    n.on('failed', (_event, error) => {
      // UNErrorDomain error 1 = UNErrorCodeNotificationsNotAllowed — either the user denied, or the
      // binary isn't signed in a way UNNotification accepts (`npm run resign:dev` fixes the latter).
      console.log(`[dunbar] dock badge: notification permission FAILED — ${String(error)}`);
      console.log('[dunbar] dock badge: run `npm run resign:dev` (dev) or allow notifications in');
      console.log('[dunbar]             System Settings ▸ Notifications, then relaunch.');
      // RE-ARM the ask. The original design marked "asked" unconditionally to avoid nagging, but that
      // permanently suppressed a dev build whose FIRST ask failed only because it wasn't yet resigned
      // (Electron's UNNotification silently refuses linker-signed binaries). Once resign:dev fixes the
      // signature, the ask can actually succeed — so clear the flag on failure and let the next launch
      // retry. A genuine user DENY fails silently (no visible prompt), so retrying doesn't nag; it just
      // re-attempts until the grant sticks, at which point `failed` stops firing and the flag holds.
      try {
        appdb.setSetting(BADGE_PERMISSION_ASKED_KEY, '');
      } catch (clearErr) {
        console.log('[dunbar] dock badge: could not re-arm permission ask:', String(clearErr));
      }
    });
    n.show();
    // Optimistically mark asked; the `failed` handler above clears it if the ask didn't land, so a
    // corrected (resigned) build re-asks next launch rather than being permanently suppressed.
    appdb.setSetting(BADGE_PERMISSION_ASKED_KEY, '1');
    console.log('[dunbar] dock badge: requested notification permission (first run)');
  } catch (err) {
    console.log('[dunbar] dock badge: permission request threw:', String(err));
  }
}

/**
 * When automatic Assistant requests are ON but this Mac hasn't granted Accessibility, the Assistant
 * can't complete a WhatsApp send (it presses Return via System Events), so a WhatsApp-only friend's
 * request is HELD rather than delivered (see lib/whatsappSend.js — we deliberately don't cross to
 * iMessage). This runs on every launch to nudge the user to grant it, and — per the product decision —
 * keeps nudging each load until they either grant Accessibility OR turn agent requests off (the two
 * conditions below). Best-effort + never throws: a missing/denied notification just means no nudge this
 * launch, exactly like the Dock-badge ask.
 */
function maybeNagWhatsappAccessibility() {
  if (process.platform !== 'darwin') return;
  try {
    // Only while the feature that needs it is ON — turning agent requests off is one of the two exits.
    const pref = appdb.getSetting(autoInfoRequest.AUTO_REQUEST_ENABLED_KEY);
    if (!autoInfoRequest.isAutoRequestPreferenceOn(pref)) return;
    // Already trusted → nothing to ask; the grant is the other exit.
    if (isAccessibilityTrusted()) return;
    const { Notification, systemPreferences, shell } = require('electron');
    if (!Notification || !Notification.isSupported || !Notification.isSupported()) return;
    const n = new Notification({
      title: 'Let Dunbar reply on WhatsApp',
      body:
        'Your Assistant needs Accessibility access to send automatic requests on WhatsApp. ' +
        'Click to grant it in System Settings.',
      silent: true,
    });
    n.on('click', () => {
      // Adding Dunbar to the Accessibility list ALSO surfaces the macOS prompt (prompt:true), and we
      // open the pane so the switch is one click away. Both best-effort.
      try {
        if (systemPreferences && typeof systemPreferences.isTrustedAccessibilityClient === 'function') {
          systemPreferences.isTrustedAccessibilityClient(true);
        }
      } catch {
        /* ignore — the pane below still gets them there */
      }
      try {
        shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
      } catch {
        /* ignore */
      }
    });
    n.show();
    console.log(
      '[auto-request] WhatsApp auto-send needs Accessibility (agent requests on, not yet trusted) → nudged',
    );
  } catch (err) {
    console.log('[auto-request] accessibility nudge failed:', String(err));
  }
}

/** Paint the Dock tile with the combined count (two ways — see note). */
function paintDockBadge() {
  const n = todayUnreadCount + assistantBadgeCount;
  // Dock badge two ways: `setBadgeCount` is the documented API but no-ops on some unpackaged/dev
  // Electron tiles, whereas `dock.setBadge` (a raw label) reliably paints; set/clear BOTH. On macOS,
  // `app.dock.setIcon()` (called once at boot for the dev tile) CLEARS any badge, so we re-assert the
  // badge here every paint — and if the dev icon overlay is still swallowing it, we re-apply after a
  // tick so the badge lands AFTER the icon has settled.
  const applyDock = () => {
    try {
      if (typeof app.setBadgeCount === 'function') app.setBadgeCount(n);
    } catch (err) {
      console.log('[dunbar] setBadgeCount failed:', String(err));
    }
    if (process.platform === 'darwin' && app.dock && typeof app.dock.setBadge === 'function') {
      try {
        app.dock.setBadge(n > 0 ? String(n) : '');
      } catch (err) {
        console.log('[dunbar] dock.setBadge failed:', String(err));
      }
    }
  };
  applyDock();
  // Re-apply on the next tick: guards against the boot `setIcon` (or a dev-tile refresh) clearing the
  // badge in the same runloop turn we set it.
  setTimeout(applyDock, 0);
  if (n !== lastDockBadge) {
    lastDockBadge = n;
    // Read the values BACK so the log proves whether macOS actually accepted the badge (readback == n)
    // or silently dropped it (readback empty/0) — the definitive signal for the "dock stays blank" case.
    let readback = '';
    try {
      const bc = typeof app.getBadgeCount === 'function' ? app.getBadgeCount() : '?';
      const db = app.dock && typeof app.dock.getBadge === 'function' ? app.dock.getBadge() : '?';
      readback = ` (readback: setBadgeCount=${bc}, dock.getBadge="${db}")`;
    } catch {
      readback = '';
    }
    console.log(
      `[dunbar] dock badge → ${n} (today ${todayUnreadCount} + assistant ${assistantBadgeCount})${readback}`,
    );
  }
}

/** Record the Today unread count, repaint the Dock, and mirror it to the renderer's Today tab. */
function paintUnreadBadge(count) {
  todayUnreadCount = asBadgeCount(count);
  paintDockBadge();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop-unread-count', todayUnreadCount);
  }
}

// The host renderer owns the Assistant count (pending findings + recently updated + merge
// suggestions) because those come from its own reads; it pushes the total here whenever it repaints
// that badge so the Dock can include it. Fire-and-forget `send`, not `invoke` — the renderer has no
// use for a reply, and a badge must never block a paint.
ipcMain.on('assistant-badge-count', (_event, count) => {
  const n = asBadgeCount(count);
  if (n === assistantBadgeCount) return;
  assistantBadgeCount = n;
  paintDockBadge();
});

// Synced-settings keys for the app's LOCAL inbox overlays (TodayStream.tsx). They hold intents the
// message stores can't (local read / mark-unread / archive), each a `conversationId → lastMessageAt`
// JSON map. The badge reads them so it counts the same unread set the inbox's "Unread" filter does.
const INBOX_READS_KEY = 'today_group_reads_v1';
const INBOX_MANUAL_UNREAD_KEY = 'today_manual_unread_v1';
const INBOX_ARCHIVED_KEY = 'today_hidden_convos_v1';

/** Read one inbox overlay map from settings as a plain object; never throws (a bad/absent row ⇒ {}). */
function readInboxOverlay(key) {
  try {
    const raw = appdb.getSetting(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

// ── Today inbox recency cache (shared with the dock-badge scan) ─────────────────────────────────────
// The dock-badge refresher (refreshUnreadBadge) already runs the FULL chat.db + WhatsApp
// `recentDirections` scan on boot / focus / resume / every 30s, then keeps only the unread count. We
// cache its full result here so the Today inbox's `messages-recent-directions` IPC can answer from a
// WARM snapshot — an instant first paint instead of the cold scan it used to kick the moment the tab
// opened — and PUSH each refresh into the app view so an open inbox updates live without its own poll.
// The scan is computed with ALL contacts, so the cache is a SUPERSET of any subset the renderer asks
// for (the renderer maps by personId, so extra rows are inert). See the IPC handler + emitRecentDirections.
let recentDirectionsCache = null; // { at: number, result: object } | null
// How long the inbox IPC serves the cached snapshot without recomputing. Comfortably longer than the
// 30s badge cadence so a first open is a cache hit, short enough that a manual IPC miss is never stale.
const RECENT_DIRECTIONS_CACHE_TTL_MS = 45 * 1000;

/**
 * Push the latest recentDirections snapshot into the app <webview> guest so an open Today inbox updates
 * live (P2: main-driven push replaces the app's own chat.db poll). Fire-and-forget; a torn-down guest
 * or a send failure is harmless — the next refresh repaints and the app still has its cache-first fetch.
 */
function emitRecentDirections(result) {
  try {
    if (appViewContents && !appViewContents.isDestroyed()) {
      appViewContents.send('desktop-recent-directions', result);
    }
  } catch {
    /* guest gone mid-send / non-serializable — the next badge tick re-pushes */
  }
}

/**
 * Recompute the unread count straight from chat.db (+ WhatsApp) via the SAME reader the Today inbox
 * uses, so the badge matches the inbox: a genuinely UNREAD inbound 1:1 message (`is_read = 0`), whether
 * the sender is a saved contact (`directions`) or an unsaved handle (`unmatched`). FDA-gated and
 * best-effort — a missing grant / unreadable store / any error degrades to 0 and never throws.
 */
function refreshUnreadBadge(reason = 'poll') {
  // Log UNCONDITIONALLY for the manual/one-shot triggers (boot / focus / resume) so there is always
  // proof the current main.js is running and WHY the count is whatever it is — even when it's 0. The
  // 30s 'interval' tick stays quiet unless the count actually changes, so it never spams the log.
  const verbose = reason !== 'interval';
  try {
    // COALESCE: drop a scan whose data would duplicate one that just ran (boot+focus stacking on
    // startup, rapid chrome↔webview focus). Keeps the main thread free for the Inbox IPC. 'boot' always
    // runs (it warms the cache for the first Inbox open); the 30s interval guarantees eventual freshness.
    const nowStart = Date.now();
    if (reason !== 'boot' && nowStart - lastBadgeScanAt < BADGE_SCAN_COALESCE_MS) {
      dlog(`[perf] recentDirections scan (${reason}): coalesced (last scan ${nowStart - lastBadgeScanAt}ms ago)`);
      return;
    }
    if (!probeFullDiskAccess().granted) {
      if (verbose) console.log(`[dunbar] unread badge (${reason}): 0 — Full Disk Access not granted`);
      paintUnreadBadge(0);
      return;
    }
    // Desktop activation funnel: FDA is granted. This poller runs on boot/focus/resume/interval, so
    // this fires as soon as the grant is observed — even mid-session right after the user flips it in
    // System Settings. Latched to emit once per launch (the funnel dedupes per person anyway).
    if (activationFunnel.noteFdaGranted()) {
      captureAppViewEvent(activationFunnel.EVENT_FDA_GRANTED, { reason });
    }
    const contacts = getContactsForScan();
    const scanStart = Date.now();
    const res = messages.recentDirections({ contacts });
    lastBadgeScanAt = Date.now();
    // [perf] the background scan that WARMS the inbox cache. Its cadence (boot / focus / resume / 30s)
    // is what makes a later inbox open a cache hit — so this is the number that must land before the
    // user first clicks Inbox. Gated on DUNBAR_DEBUG via dlog.
    dlog(
      `[perf] recentDirections scan (${reason}): ${Date.now() - scanStart}ms ` +
        `(contacts ${contacts.length}, dirs ${res?.directions?.length ?? 0})`,
    );
    if (!res || res.available === false) {
      if (verbose) console.log(`[dunbar] unread badge (${reason}): 0 — Messages store unavailable`);
      paintUnreadBadge(0);
      return;
    }
    // Share this full scan with the Today inbox (P1 cache + P2 push): the badge and the inbox now run
    // ONE scan between them instead of each opening chat.db separately. Cache it for the cache-first IPC
    // and push it to the app so an already-open inbox reorders live without polling.
    recentDirectionsCache = { at: Date.now(), result: res };
    emitRecentDirections(res);
    // Count BOTH tiers the inbox renders, so the badge equals what the user can see there:
    //   • `directions` — saved contacts whose latest inbound message is unread.
    //   • `unmatched`  — unsaved handles (unknown numbers, shortcodes, businesses) with an unread
    //     inbound latest message. These now render as rows in the stream, so excluding them would
    //     under-count instead of matching the Messages inbox we mirror.
    //
    // …but only inside the SAME recency window the stream draws (CONVERSATION_WINDOW_MS in
    // TodayStream.tsx). The reader deliberately looks back years so any person's recency anchor can be
    // refreshed, so an ancient unread thread is a real row in `res` that the stream then filters out —
    // counting it here would put a number on the Dock the user cannot find anywhere in the app. That
    // gap widened materially when WhatsApp joined the read, which contributes hundreds of old unsaved
    // threads. Keep this in step with the app constant.
    const directions = Array.isArray(res.directions) ? res.directions : [];
    const unmatched = Array.isArray(res.unmatched) ? res.unmatched : [];
    const cutoff = Date.now() - UNREAD_BADGE_WINDOW_MS;
    const inWindow = (r) => Number(r.lastMessageAt) >= cutoff;
    const nameById = new Map(contacts.map((c) => [c.personId, c.name]));
    // Apply the SAME local inbox overlays the app's "Unread" filter uses. Read/mark-unread/archive
    // live in synced settings (chat.db can't store them), so counting raw `is_read = 0` here drifts
    // from the inbox — most visibly "Inbox 1" while the Unread tab shows 0 after the user opened the
    // thread in-app. Mirroring the overlays keeps this badge equal to what the inbox displays.
    const reads = readInboxOverlay(INBOX_READS_KEY);
    const manualUnread = readInboxOverlay(INBOX_MANUAL_UNREAD_KEY);
    const archived = readInboxOverlay(INBOX_ARCHIVED_KEY);
    const overlays = { reads, manualUnread };
    const unread = directions.filter(
      (d) =>
        d &&
        d.personId != null &&
        inWindow(d) &&
        !inboxUnread.isRowArchived(archived, String(d.personId), Number(d.lastMessageAt)) &&
        inboxUnread.rowUnread(d.unread, String(d.personId), Number(d.lastMessageAt), overlays),
    );
    const unreadUnsaved = unmatched.filter((t) => {
      if (!t || t.handle == null || !inWindow(t)) return false;
      const key = inboxUnread.unsavedKeyFor(t.handle);
      const at = Number(t.lastMessageAt);
      return !inboxUnread.isRowArchived(archived, key, at) && inboxUnread.rowUnread(t.unread, key, at, overlays);
    });
    const n = unread.length + unreadUnsaved.length;
    // `todayUnreadCount` still holds the PREVIOUS value here (paintUnreadBadge below is what updates
    // it), so this compares against the last count — not the combined Dock total.
    if (verbose || n !== todayUnreadCount) {
      const who = [
        ...unread.map((d) => nameById.get(d.personId) || d.personId),
        // Unsaved handles have no card to name them — log the handle (or its Contacts name when macOS
        // could resolve one) so it's obvious which unknown numbers are driving the count.
        ...unreadUnsaved.map((t) => `${t.name || t.handle} (unsaved)`),
      ].join(', ');
      console.log(`[dunbar] unread contributors (${reason}) (${n}): ${who || '—'}`);
    }
    paintUnreadBadge(n);
  } catch (err) {
    console.log(`[dunbar] unread badge refresh (${reason}) failed:`, String(err));
  }
}

app.whenReady().then(async () => {
  // Baseline before the DB is up: follow the OS appearance (matches the mobile app's
  // userInterfaceStyle: "automatic"). Once appdb is initialized we refine this to the app's in-app
  // theme preference via applyChromeThemeFromDb(), and live in-app toggles arrive over the
  // `set-chrome-theme` IPC. DUNBAR_THEME=light|dark overrides everything for QA.
  setChromeTheme(undefined);

  // The macOS "About Dunbar" panel (⌘-menu ▸ About) — pin the name/version/icon so the panel reads
  // "Dunbar" in dev too, not the Electron default. Cosmetic; safe to call after ready.
  app.setAboutPanelOptions({
    applicationName: 'Dunbar',
    applicationVersion: app.getVersion(),
    version: '',
  });

  // Dock icon in dev (`npm start`): unpackaged Electron shows its default icon on macOS unless we set
  // it explicitly. Packaged builds carry the bundle icon instead, so this is macOS + dev-only.
  //
  // DIAGNOSTIC ESCAPE HATCH — `DUNBAR_NO_DOCK_ICON=1 npm start` skips this. Overriding the tile image
  // (NSApp.applicationIconImage) is the known suspect for a Dock badge that the OS accepts
  // (dock.getBadge() reads the value back) but never RENDERS. Running once without the custom icon
  // isolates that in a single launch: badge appears ⇒ the icon override is the cause.
  if (process.platform === 'darwin' && app.dock) {
    if (process.env.DUNBAR_NO_DOCK_ICON === '1') {
      console.log('[dunbar] dock icon: SKIPPED (DUNBAR_NO_DOCK_ICON=1) — badge render test run');
    } else {
      const dockIcon = nativeImage.createFromPath(ICON_PNG);
      if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
      console.log('[dunbar] dock icon: custom Dunbar tile applied');
    }
  }

  // Chromium updates prefers-color-scheme live on OS toggle (no push needed for the CSS/RN content);
  // we just repaint the native window chrome so it tracks too.
  nativeTheme.on('updated', () => {
    // The window uses macOS vibrancy with a transparent bg; keep it transparent on theme toggle so
    // the frost is never painted over. The renderer CSS + the RN app switch their own colors via
    // prefers-color-scheme, so both panes still track the system scheme.
    for (const win of BrowserWindow.getAllWindows()) win.setBackgroundColor('#00000000');
    // A 'system'-pref app view follows the OS via prefers-color-scheme; re-force the guest's media so
    // a live OS light/dark toggle flips the app view too (the chrome already tracks it).
    applyAppViewColorScheme();
  });

  // Open the diagnostics session (no-op unless DUNBAR_PROFILE=1) before the DB comes up, so the
  // startup hydrate — historically a heavy pass — is inside the recorded window.
  diagnostics.start({ userDataDir: app.getPath('userData'), appVersion: app.getVersion() });

  // Bring up the desktop app DB before any window that might read it. Canonical file in userData.
  await appdb.initAppDb(path.join(app.getPath('userData'), 'dunbar.db'));
  // Point the Contacts write-back state at its desktop-local JSON file (toggle + per-person watermark;
  // Mac-only, DELIBERATELY not the synced settings table). Safe to call before any read.
  contactsWritebackState.configure(path.join(app.getPath('userData'), 'contacts-writeback.json'));
  // Point the per-message text-back extraction cache at its desktop-local JSON file (Mac-only, never
  // synced). This memoizes the LLM `extractModel` so an unactioned ask isn't re-modeled every sweep.
  infoExtractCache.configure(path.join(app.getPath('userData'), 'info-extract-cache.json'));
  // Persist HEIC→JPEG thread-photo transcodes under userData rather than the OS temp dir, so they
  // survive a relaunch. Each one is a ~356ms synchronous `sips` spawn on main, and the inbox restores
  // its selected conversation at launch: a startup profile put 1797ms (27% of main's busy boot) inside
  // these spawns, which is what delayed the app view's first recentDirections invoke by ~3.6s.
  messages.configureAttachmentCache(path.join(app.getPath('userData'), 'attachment-cache'));
  // Now that the shared DB is up, match the chrome to the app's saved in-app theme preference (the DB
  // may already carry a light/dark choice from a prior run or a sync). Live toggles update it later
  // over the `set-chrome-theme` IPC.
  applyChromeThemeFromDb();
  // Prove WHICH instance this is (dev vs installed prod .app) + where its DB lives + its people count,
  // so a QR scanned against the wrong instance is caught on the next capture. See logSyncIdentity().
  logSyncIdentity('startup');
  // Live in-app theme toggles: the app view publishes its `theme_pref` on `window.__dunbarThemePref`,
  // the renderer polls it and forwards changes here so the chrome flips instantly (no reload/sync). The
  // value is one of 'system' | 'light' | 'dark'; anything else falls back to following the OS.
  ipcMain.on('set-chrome-theme', (_event, pref) => {
    setChromeTheme(pref);
  });
  // Synchronous DB channel for the app-view renderer proxy (preload-app.js → appdb).
  ipcMain.on('sqljs', (event, msg) => {
    // Synchronous reply (sendSync). Never let a bad query fatally crash the main process — log the
    // real error and hand back an empty-but-shaped result so the app degrades gracefully.
    try {
      event.returnValue = appdb.handle(msg);
    } catch (err) {
      console.error('[sqljs] op failed:', msg && msg.op, '\n' + describeError(err));
      event.returnValue = { rows: [], changes: 0, lastInsertRowId: 0, error: describeError(err) };
    }
  });

  // Synchronous version channel for the app-view preload (preload-app.js → window.__dunbarAppVersion).
  // The embedded Expo Web bundle's Constants.expoConfig.version is baked at export time and can go
  // stale relative to the shipped desktop build (the dist is embedded, not delivered OTA), so the main
  // process is the source of truth for the real version — app.getVersion() reads package.json, which
  // scripts/sync-version.mjs keeps in lockstep with expo.version. Kept synchronous (sendSync) so the
  // Settings footer renders the correct version on first paint without an async round-trip.
  ipcMain.on('app-version', (event) => {
    try {
      event.returnValue = app.getVersion();
    } catch (err) {
      console.error('[app-version] failed:', describeError(err));
      event.returnValue = '';
    }
  });

  // The embedded app view (preload-app.js) forwards OS-handled URLs here. This is the PRIMARY path for
  // the "Text" button (react-native-web opens `sms:` via window.open, which a <webview> without
  // `allowpopups` drops before any main-process navigation hook fires) AND for plain external http(s)
  // links a friend put in a message / a link-preview card — same drop, same silent no-op. The guest
  // preload intercepts window.open + anchor clicks and sends the URL over this channel to reach macOS
  // via shell.openExternal (custom scheme → the native app; http(s) → the default browser). Loopback /
  // same-origin http(s) is filtered out guest-side and rejected here too, so in-app nav never leaks.
  ipcMain.on('dunbar-open-external', (_event, url) => {
    if (typeof url === 'string' && (isExternalScheme(url) || isMailComposeUrl(url) || isExternalHttpUrl(url))) {
      console.log('[dunbar] external url (ipc from app view) ->', url);
      openExternally(url);
    } else {
      console.log('[dunbar] ignored non-external dunbar-open-external ->', url);
    }
  });

  // Optional fast-path: the embedded app may still push a count (legacy `setDesktopUnreadCount`). Main
  // is the authoritative writer via refreshUnreadBadge (below), but honoring a push keeps the badge
  // snappy if the app reports first. Same painter, so no behavior drift.
  ipcMain.on('dunbar-unread-count', (_event, count) => {
    paintUnreadBadge(count);
  });

  // Start the app-view server up front so the shell's <webview> has a URL to load immediately.
  await ensureAppServer();

  // In-app READ-ONLY MCP server (loopback + bearer-token). Gated by a persisted setting (default
  // OFF). Started right next to the app-view server so it shares the single DB owner (main). Build
  // the app menu now so the MCP toggle is present even when the server is off.
  buildAppMenu();
  await maybeStartMcpServer();

  // Assistant background Discover job (WS-E). maybeStartMcpServer() already wired the write bridge
  // (mcpWriteBridge.configure), so apply() can forward create/update/addRelationships into the app
  // view — serialized through the shared writeQueue. Resume rehydrates a completed scan checkpointed
  // to userData so a relaunch can offer the last results (it emits a snapshot the renderer reads).
  assistant = assistantJob.createAssistantJob({
    listContacts: () => appdb.listContactsForSearch(),
    // Apple Mail body miner (Connections ▸ Mail). Gated on the user's opt-in toggle (synced
    // `settings`, default OFF) so email is only mined once they explicitly connect it — unlike the
    // always-on iMessage/WhatsApp producers. When off, it contributes no candidates.
    scanMail: (o) => (
      appdb.getSetting(MAIL_ENABLED_SETTING) === 'true'
        ? mailCandidates.scanCandidates(o)
        : []
    ),
    // Per-match rejections the reviewer marked "not related" (desktop-local, never synced). Loaded
    // once per run/rehydrate so a rejected finding is dropped from the view, on rehydrate, and on any
    // future scan — permanently, across relaunches.
    listRejections: () => appdb.listAssistantRejections(),
    // What the person cards ALREADY say. A scan builds findings from the model alone, so without this
    // it re-offers every relationship the reviewer has accepted — in the model's words, not the
    // corrected ones they actually saved.
    listRelationships: () => appdb.listRelationships(),
    // The CALENDAR source: every birthday-titled event already imported (plus the solo ones the app's
    // importer parks device-locally), and the people a title's subject name is resolved against.
    listCalendarEvents: () => appdb.listCalendarBirthdayEvents(),
    listPeopleForBirthdays: () => appdb.listPeopleForBirthdayMatch(),
    // Account-owner identity, sourced from the SAME synced `settings` the app uses to build the
    // request-info template ("this is {user_display_name}'s assistant Dunbar"). The owner's own
    // phone/email (the profile handles) let the self-guard also match handle-shaped subjects. Purely
    // additive + best-effort — a missing value degrades to an unknown owner (self-guard inert).
    getOwnerIdentity: () => {
      const profile = appdb.getUserProfile();
      const handles = [profile.phone, profile.email].filter(Boolean);
      // The user's REAL self person row, when they designated one in Settings ▸ Profile — the only
      // authoritative answer to "which people row is the owner", and already validated to still
      // exist and be visible. This is what makes an owner-targeted write land somewhere the app can
      // render; the synthetic id below cannot, because no `people` row backs it.
      const selfPersonId = appdb.getSelfPersonId();
      // Once the user has ANY profile (name, a handle, or a photo), link the owner review card to their
      // synthetic self/"You" person: thread the profile avatar (CSP-safe data: URI) + the reserved self
      // person id so resolveOwnerProfile shows their real name + avatar and apply stays on the
      // fill-existing path (never spawns a duplicate). No profile → unknown owner, self-guard inert.
      const hasProfile = Boolean(profile.displayName || profile.photoUri || handles.length);
      return {
        displayName: profile.displayName,
        handles,
        photoUri: profile.photoUri,
        selfPersonId: selfPersonId || (hasProfile ? assistantJob.SELF_PROFILE_PERSON_ID : null),
      };
    },
    forwardWrite: mcpWriteBridge.forwardWrite,
    emit: (snapshot) => pushAssistantProgress(snapshot),
    checkpointPath: path.join(app.getPath('userData'), 'assistant-scan.json'),
  });
  try {
    assistant.rehydrate();
  } catch (err) {
    console.warn(`[assistant] rehydrate failed: ${describeError(err)}`);
  }

  // Background trigger for the automatic request→reply→acknowledge round trip, so it no longer depends
  // on the user opening the Assistant panel. The scheduler only decides WHEN; every gate (model
  // available, user preference, activation watermark, settle delay, burst suppression, daily cap) is
  // re-evaluated inside the pass, so this cannot widen the feature's reach.
  //
  // `isPaused` is the mid-hydration interlock: a sync replacing the database must not have a pass
  // reading candidates out from under it (see hydrationDepth).
  autoAssistantScheduler = autoRequestScheduler.createAutoRequestScheduler({
    runPass: runAutoAssistantPass,
    isPaused: () => hydrationDepth > 0,
    log: (msg) => dlog(msg),
  });
  autoAssistantScheduler.start();

  // Diagnostics for the embedded app <webview>: surface its console + load failures in the terminal,
  // and (defensively) pin its preload/prefs regardless of the attributes the renderer sets.
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') {
      // Capture the app-view guest so the MCP write bridge can forward create_friend/update_friend into
      // it via executeJavaScript. Clear it on destroy so a stale handle is never used.
      appViewContents = contents;
      contents.on('destroyed', () => {
        if (appViewContents === contents) appViewContents = null;
      });

      // Designer rail-preview shortcut: the guest holds keyboard focus in normal use, so intercept ⌃⇧P
      // HERE (before-input-event) and forward it to the shell renderer's cycle. The listener is bound to
      // this per-attach `contents` and dies with it (Electron drops before-input-event handlers when the
      // webContents is destroyed), so no stale handle is ever used.
      attachRailPreviewShortcut(contents);

      // Diagnostics: name this guest's process in the CPU samples, claim ⌃⇧D for an on-demand
      // `.cpuprofile` of the app view, and watch its console for the app store's runaway
      // version-bump warning. No-op unless DUNBAR_PROFILE=1.
      diagnostics.attachWebContents(contents, 'appview');

      // Force the guest's prefers-color-scheme to the app's resolved theme once it's ready, and again
      // after every reload (a full-DB sync reloads the app view) — a reload resets the emulated media,
      // so re-apply on each dom-ready. See applyAppViewColorScheme for why the media query alone can't
      // be trusted in this transparent/vibrancy window.
      contents.on('dom-ready', () => applyAppViewColorScheme());
      // Also apply as soon as the guest is captured so the FIRST paint uses the right scheme (avoids a
      // dark flash before dom-ready); dom-ready above then re-applies it after the load settles.
      applyAppViewColorScheme();

      // Transparent guest base so the app's semi-transparent page background (dunbar-app paints its
      // base at ~90% opacity in the embed — windowFrostBg) composites onto the window's macOS vibrancy
      // instead of an opaque Chromium white base. The host window is already transparent + vibrant
      // (see createWindow) and the guest page paints a transparent/near-transparent background, which
      // is what actually drives the show-through for a <webview>. `webContents.setBackgroundColor` is
      // NOT a method on this Electron (v43) — it lives on BrowserWindow — so calling it unconditionally
      // threw on every guest creation. Guard it so we only use it where a future Electron exposes it,
      // and otherwise rely on the transparent window + transparent guest page. Replaces the old
      // <webview> element-opacity hack (which faded text); the app's opaque cards keep their own fills.
      if (typeof contents.setBackgroundColor === 'function') {
        contents.setBackgroundColor('#00000000');
      }

      // Route the app view's Text/Call/Email/Maps actions (sms:/imessage:/tel:/mailto:/maps:/geo:)
      // to the OS — otherwise Electron drops them and clicking "Text" launches nothing.
      wireExternalSchemeHandling(contents);

      // Electron deprecated the positional (event, level, message, …) args in favor of a single
      // WebContentsConsoleMessageEventParams event object; read `.message` off it.
      contents.on('console-message', (event) => console.log('[appview]', event.message));
      contents.on('did-fail-load', (_e, code, desc, url) => console.log('[appview] did-fail-load', code, desc, url));
      contents.on('preload-error', (_e, preloadPath, error) =>
        console.log('[appview] preload-error', preloadPath, error && error.stack ? error.stack : String(error)),
      );

      if (process.env.DUNBAR_PROBE) {
        contents.on('did-finish-load', () => {
          setTimeout(async () => {
            try {
              const out = await contents.executeJavaScript(`(() => {
                const c = window.__DUNBAR_SQLJS_CLIENT__;
                const info = { hasClient: !!c, landedPath: location.pathname, bridgePath: window.__dunbarPathname };
                if (c) {
                  try {
                    info.peopleCount = c.getAllSync("SELECT COUNT(*) AS n FROM people");
                  } catch (e) { info.clientErr = String(e); }
                }
                return JSON.stringify(info);
              })()`);
              console.log('[probe]', out);
              // Exercise the top-bar → webview nav bridge exactly as a top-bar icon click would.
              await contents.executeJavaScript(
                `window.dispatchEvent(new CustomEvent('dunbar:navigate', { detail: '/(tabs)/insights' }));`,
              );
              await new Promise((r) => setTimeout(r, 1200));
              const after = await contents.executeJavaScript(
                'JSON.stringify({ afterNavPath: location.pathname, bridgePath: window.__dunbarPathname })',
              );
              console.log('[probe:nav]', after);
            } catch (e) { console.log('[probe] err', String(e)); }
          }, 5000);
        });
      }

      if (process.env.DUNBAR_MEASURE) {
        contents.on('did-finish-load', () => {
          setTimeout(async () => {
            try {
              const m = await contents.executeJavaScript(`JSON.stringify({
                innerH: window.innerHeight, innerW: window.innerWidth,
                rootH: (document.getElementById('root')||{}).offsetHeight,
                bodyH: document.body.offsetHeight,
                path: location.pathname,
                tabs: [...document.querySelectorAll('[role="button"]')].map(e=>e.getAttribute('aria-label')).filter(l=>['Today','Circles','Where','Insights','Settings'].includes(l)),
              })`);
              console.log('[measure]', m);
            } catch (e) { console.log('[measure] err', String(e)); }
          }, 4000);
        });
      }

      if (process.env.DUNBAR_AUTOCLICK) {
        contents.on('did-finish-load', () => {
          setTimeout(async () => {
            // Return the on-screen center of a button by its label (after scrolling it into view).
            const rectOf = (label) => `(() => {
              const els=[...document.querySelectorAll('[role="button"],button')];
              const el=els.find(e=>e.textContent && e.textContent.trim()===${JSON.stringify(label)});
              if(!el) return null;
              el.scrollIntoView({block:'center'});
              const r = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return JSON.stringify({x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2), pe:cs.pointerEvents});
            })()`;
            const loc = '(() => location.pathname)()';
            const realClick = (x, y) => {
              contents.sendInputEvent({ type: 'mouseMove', x, y });
              contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
              contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
            };
            try {
              for (const step of ['Next', 'Continue', 'See my circles']) {
                console.log('[auto] at', await contents.executeJavaScript(loc));
                const raw = await contents.executeJavaScript(rectOf(step));
                if (!raw) { console.log('[auto] NOT FOUND', step); continue; }
                const { x, y, pe } = JSON.parse(raw);
                console.log('[auto] realClick', step, 'at', x, y, 'pe=' + pe);
                realClick(x, y);
                await new Promise((r) => setTimeout(r, 2800));
              }
              console.log('[auto] final', await contents.executeJavaScript(loc));
            } catch (err) {
              console.log('[auto] error', String(err));
            }
          }, 3500);
        });
      }
    }
  });

  createWindow();

  // Packaged-only auto-update: silently downloads a newer notarized bundle from the R2-backed feed
  // and prompts "Restart now / Later" once it's ready. No-op in dev (see initAutoUpdate).
  initAutoUpdate();

  // Daily reach-out nudge (desktop mirror of the mobile daily notification). Reads the SAME synced
  // person data + settings (daily_reachout_hour / paused) as the app view, computes the SAME content
  // (lib/nudge.js), fires a native Notification at the configured local hour, and on click focuses
  // the window + deep-links the app view to Today (optionally focused on a person).
  desktopNudges = initDesktopNudges({
    appdb,
    getMainWindow: () => mainWindow,
    navigate: navigateAppView,
  });

  // Desktop self-update poll (mechanism A). Keeps this Mac's own DB fresh from its connected message
  // sources — incremental, cursor-based, cheap. Fires on launch/focus/wake + a ~20 min timer + a
  // debounced chat.db-wal watcher, all serialized behind a single in-flight guard and the writeQueue
  // mutex (so a pass can never race a full sync). The heavy Assistant "Discover" is deliberately NOT
  // on this poll — it stays a manual action. Best-effort: a wiring failure never blocks launch.
  try {
    // `log` is the poll's own injected logger seam — diagnostics.pollLog console.logs exactly as the
    // default does and, only when DUNBAR_PROFILE=1, additionally parses each pass summary into
    // per-pass created/edited counters (the duplicate-creation signal). wrapSelfUpdatePoll counts
    // passes. Both leave lib/selfUpdatePoll.js untouched.
    selfUpdatePoll = diagnostics.wrapSelfUpdatePoll(initSelfUpdatePoll({ appdb, log: diagnostics.pollLog }));
  } catch (err) {
    console.warn(`[self-update] init failed: ${describeError(err)}`);
  }

  // Unread badge poller (mechanism, tab-independent). Paints the Dock + "Today" sidebar badge from MAIN
  // on a light ~30s timer plus window-focus and wake, so the count is live regardless of which tab is
  // open (the Today inbox no longer owns it). Best-effort: a wiring failure never blocks launch.
  try {
    // Ask for notification permission BEFORE the first paint — without it the count is computed
    // correctly and the Dock still shows nothing (see ensureBadgePermission).
    ensureBadgePermission();
    refreshUnreadBadge('boot');
    if (unreadBadgeTimer) clearInterval(unreadBadgeTimer);
    unreadBadgeTimer = setInterval(() => refreshUnreadBadge('interval'), UNREAD_BADGE_POLL_MS);
    app.on('browser-window-focus', () => refreshUnreadBadge('focus'));
    const { powerMonitor } = require('electron');
    if (powerMonitor && typeof powerMonitor.on === 'function') {
      powerMonitor.on('resume', () => refreshUnreadBadge('resume'));
    }
  } catch (err) {
    console.warn(`[dunbar] unread badge init failed: ${describeError(err)}`);
  }

  // Nudge for the Accessibility grant WhatsApp auto-send needs, but only while automatic Assistant
  // requests are ON and it isn't granted yet — repeats each launch until one of those changes. Runs
  // after ensureBadgePermission so the notification-permission ask has already happened this session.
  try {
    maybeNagWhatsappAccessibility();
  } catch (err) {
    console.warn(`[auto-request] accessibility nudge init failed: ${describeError(err)}`);
  }

  // Serve-at-boot: bring up the ALWAYS-ON reusable sync server (+ its mDNS advert, wired inside
  // ensureReusableSyncServer) now — not only while a Sync/Connect panel is open — so a paired phone's
  // call-home can reach this Mac's snapshot on ANY app open and rediscover the ephemeral port after a
  // restart. Idempotent: ensureReusableSyncServer() reuses an already-running server, so opening a
  // panel later won't start a second one. Best-effort: a start failure is logged and never blocks
  // launch (mirrors the other boot steps).
  try {
    await ensureReusableSyncServer();
  } catch (err) {
    console.warn(`[sync] reusable serve-at-boot failed: ${describeError(err)}`);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  closeActiveServer();
  if (appServer) {
    try {
      appServer.server.close();
    } catch {
      // already closed
    }
    appServer = null;
  }
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
    updateCheckTimer = null;
  }
  closeActiveServer();
  closeFullDbMirrorServer();
  closeReusableSyncServer();
  // Tear down the loopback MCP server (best-effort; never block quit on it).
  mcpServer.stop().catch(() => {});
  if (desktopNudges) {
    desktopNudges.dispose();
    desktopNudges = null;
  }
  // Stop the background Assistant cadence so no pass is armed past quit. An in-flight pass is left to
  // settle on its own — its outbox claims are already persisted, so nothing is re-sent on next launch.
  if (autoAssistantScheduler) {
    try { autoAssistantScheduler.stop(); } catch { /* best-effort */ }
    autoAssistantScheduler = null;
  }
  // Tear down the self-update poll's timers, chat.db-wal watcher, and focus/power listeners.
  if (selfUpdatePoll) {
    try { selfUpdatePoll.dispose(); } catch { /* best-effort */ }
    selfUpdatePoll = null;
  }
  // Abort any in-flight Assistant scan/extraction so a half-run doesn't linger past quit (a completed
  // scan is already checkpointed to userData; an interrupted one is simply not resumed).
  if (assistant) {
    try { assistant.cancel(); } catch { /* best-effort */ }
  }
  // Close the isolated LinkedIn geo-search surface (its persist:linkedin cookies survive on disk).
  if (linkedinGeoWindow) {
    try { if (!linkedinGeoWindow.isDestroyed()) linkedinGeoWindow.destroy(); } catch { /* best-effort */ }
    linkedinGeoWindow = null;
  }
  appdb.flush();
  // Flush the final counter window and close the diagnostics session file (no-op unless recording).
  diagnostics.shutdown();
});

// Config for the embedded app <webview>: the local server URL + the absolute preload path (as a
// file:// URL) so the shell can attach preload-app.js (the synchronous sql.js client) to the guest.
ipcMain.handle('get-app-view-config', async () => {
  const url = await ensureAppServer();
  return {
    url,
    available: Boolean(url),
    preloadUrl: `file://${path.join(__dirname, 'preload-app.js')}`,
    missingBuildDir: APP_DIST_DIR,
  };
});

// ── MCP server IPC (read-only) ────────────────────────────────────────────────
// Status + the two copy-paste client configs (Cursor HTTP + Claude Desktop stdio). Exposes only the
// port/token/config the user needs to connect a local MCP client — never any relationship data.
ipcMain.handle('mcp-get-info', async () => {
  const status = mcpServer.getStatus();
  return {
    enabled: mcpServer.isEnabled(appdb),
    writesEnabled: mcpServer.areWritesEnabled(appdb),
    writeLog: mcpServer.getWriteLog(),
    status,
    configs: mcpConfigs(status),
  };
});

// Toggle the read-only MCP server on/off (persisted). Returns the fresh status + configs.
ipcMain.handle('mcp-set-enabled', async (_event, enabled) => {
  const status = await setMcpEnabled(Boolean(enabled));
  return {
    enabled: mcpServer.isEnabled(appdb),
    writesEnabled: mcpServer.areWritesEnabled(appdb),
    writeLog: mcpServer.getWriteLog(),
    status,
    configs: mcpConfigs(status),
  };
});

// Toggle the SEPARATE write-consent gate (persisted; default ON). Independent of the read-enable
// toggle — the MCP server can be on while writes are turned off (or vice versa).
ipcMain.handle('mcp-set-writes-enabled', async (_event, enabled) => {
  mcpServer.setWritesEnabled(appdb, Boolean(enabled));
  buildAppMenu();
  const status = mcpServer.getStatus();
  return {
    enabled: mcpServer.isEnabled(appdb),
    writesEnabled: mcpServer.areWritesEnabled(appdb),
    writeLog: mcpServer.getWriteLog(),
    status,
    configs: mcpConfigs(status),
  };
});

// The "send circle emails from" picker: the user's Mail accounts, the explicitly-chosen sender (''
// when none), and the address message_circle WOULD use right now (explicit, else the personal-over-work
// default). Listing needs Mail Automation — a denial/no-Mail yields an empty accounts list, and the UI
// then explains that the default Mail account is used.
ipcMain.handle('mcp-get-mail-from', async () => {
  const accounts = listMailAccountAddresses();
  return {
    accounts,
    selected: mcpServer.getMailFromAccount(appdb), // '' = follow the derived default
    effective: resolveMailFromAccount(), // what a send would actually use ('' = Mail's own default)
  };
});

// Persist the chosen sender address (pass '' to clear it and fall back to the derived default).
ipcMain.handle('mcp-set-mail-from', async (_event, address) => {
  mcpServer.setMailFromAccount(appdb, typeof address === 'string' ? address : '');
  return {
    accounts: listMailAccountAddresses(),
    selected: mcpServer.getMailFromAccount(appdb),
    effective: resolveMailFromAccount(),
  };
});

// ── IPC ─────────────────────────────────────────────────────────────────────

// Probe each Phase-1 source's availability (reused isAvailable()). Drives the per-source checklist.
//
// SINGLE-GRANT COLLAPSE: reading a source's DB (Messages' chat.db, WhatsApp's/Calendar's Group
// Container, or the AddressBook) is what fires macOS Sequoia's `kTCCServiceSystemPolicyAppData`
// prompt. Full Disk Access is a superset that suppresses that prompt, so we probe FDA FIRST from
// definitively-gated paths (Safari / Messages / the TCC store — never an app container, so this
// never prompts) and, until FDA is granted, return the locked snapshot WITHOUT touching any other
// app's data. Once FDA is granted, the real reads succeed silently under that one grant — so the
// "App Data" prompt never appears and Full Disk Access is the only permission the user ever grants.
ipcMain.handle('check-sources', async () => {
  const fda = probeFullDiskAccess();
  return fda.granted ? helper.checkSources() : helper.lockedSources();
});

// App-wide Full Disk Access probe. Decided ONLY from definitively TCC-gated paths (Safari / Messages
// / the TCC store) — NOT from app source DBs, since WhatsApp's group container reads without FDA and
// would false-positive. Drives the single section-level FDA indicator/grant control in the UI.
ipcMain.handle('check-fda', async () => probeFullDiskAccess());

// The user clicked the single "Grant Full Disk Access…" control. FDA is the ONE gate that unlocks
// every local source, so we decide purely from the safe FDA probe (definitively TCC-gated paths —
// never another app's data, so this click can't fire the "App Data" prompt) and open the Full Disk
// Access pane once when it isn't granted yet. We deliberately do NOT probe the individual source DBs
// here: touching them pre-grant is exactly the access that used to pop the second prompt.
ipcMain.handle('request-source', async (_event, id) => {
  const fda = probeFullDiskAccess();
  // Reuse the tested decision logic against an FDA-derived snapshot: granted → no jump; otherwise
  // it's the classic FDA gate → open the pane. No per-source DB read, no App-Data prompt.
  const info = { id, available: fda.granted, exists: true, needsFullDiskAccess: !fda.granted };
  const decision = fdaDecision(info);
  let openedUrl = null;
  if (decision.openFda) openedUrl = await openFullDiskAccessPane();
  return {
    id,
    available: fda.granted,
    reason: decision.reason,
    openedFda: Boolean(openedUrl),
    openedUrl,
  };
});

// ── Assistant (WS-A chrome shell) ──────────────────────────────────────────────────────────────
// Apple Intelligence availability probe for the Assistant view's prereq badge + Discover gate.
// Spawns the bundled native `fm-extractor --availability` (lib/fmHelper) — the first child_process in
// main. Always resolves { available, reason, detail, enableSteps }; every failure mode (missing
// helper, spawn error, timeout, bad output) maps to a distinct available:false reason (never throws).
ipcMain.handle('check-apple-intelligence', async () => fmHelper.checkAvailability());

// ── Connections ▸ Mail (Apple Mail body mining, Option A) ───────────────────────────────────────
// Compute the honest local-mail coverage figure for the Mail connection card: how many messages'
// bodies are downloaded locally vs. how many Mail knows about (Envelope Index), plus the failure
// state (no store / needs FDA / no All Mail / mostly partial). Gated on FDA — without it we can't
// read the Envelope Index, so report the FDA state rather than a misleading zero. Never throws.
ipcMain.handle('mail-coverage', async () => {
  const fda = probeFullDiskAccess();
  if (!fda.granted) {
    return {
      available: false,
      state: 'needs-fda',
      enabled: appdb.getSetting(MAIL_ENABLED_SETTING) === 'true',
      totalKnown: 0,
      fullyCached: 0,
      partial: 0,
      percent: null,
      accounts: [],
      caveat: 'This counts mail already synced to this Mac by Apple Mail — which can be fewer than everything on Gmail.',
    };
  }
  let report;
  try {
    report = mailCoverage.computeCoverage();
  } catch (err) {
    report = { available: false, state: 'unreadable', error: describeError(err), totalKnown: 0, fullyCached: 0, partial: 0, percent: null, accounts: [] };
  }
  return { ...report, enabled: appdb.getSetting(MAIL_ENABLED_SETTING) === 'true' };
});

// Read the Mail connection's enabled flag (for the toggle's initial state).
ipcMain.handle('mail-connection-get', async () => ({
  enabled: appdb.getSetting(MAIL_ENABLED_SETTING) === 'true',
}));

// Persist the Mail connection toggle. Stored in the synced `settings` table like other Assistant
// settings, so the opt-in is remembered across relaunches and syncs to the phone.
ipcMain.handle('mail-connection-set', async (_event, enabled) => {
  appdb.setSetting(MAIL_ENABLED_SETTING, enabled ? 'true' : 'false');
  return { ok: true, enabled: Boolean(enabled) };
});

// Build the email→person index (normalized address → { personId, name, lastContactAtMs }) used by the
// email-touchpoint preview/apply matcher. MATCH-ONLY: only addresses that already belong to a Dunbar
// person appear here, so an unknown address can never mint a person. First writer wins on the rare
// address shared by two people (a collision the UI surfaces as a single matched person).
function buildEmailToPersonIndex() {
  const index = new Map();
  for (const p of appdb.listPeopleEmailAnchors()) {
    for (const email of p.emails) {
      if (!index.has(email)) index.set(email, { personId: p.personId, name: p.name, lastContactAtMs: p.lastContactAtMs });
    }
  }
  return index;
}

// DRY-RUN preview for email-derived last-contacted (Connections ▸ Mail ▸ "Update last-contacted from
// email"). Reads Envelope Index METADATA only + the app DB, computes how many people would change and
// the top movers, and WRITES NOTHING. FDA-gated. Never throws. This is the gate the user reviews
// before any apply. → { available, enabled, stats, totalChanged, movedGt30, movers, … } | failure state.
ipcMain.handle('mail-touchpoints-preview', async () => {
  const fda = probeFullDiskAccess();
  if (!fda.granted) return { available: false, state: 'needs-fda' };
  let scan;
  try {
    scan = mailTouchpoints.scanTouchpoints({ since: null }); // full known history → truest last-contacted
  } catch (err) {
    return { available: false, state: 'unreadable', error: describeError(err) };
  }
  const emailToPerson = buildEmailToPersonIndex();
  const preview = mailTouchpoints.computeTouchpointPreview({ contacts: scan.contacts, emailToPerson, topN: 50 });
  return {
    available: true,
    state: 'ok',
    enabled: appdb.getSetting(MAIL_TOUCHPOINTS_ENABLED_SETTING) === 'true',
    stats: scan.stats,
    ...preview,
  };
});

// APPLY email-derived last-contacted touchpoints — the ONLY write path, invoked exclusively when the
// user clicks Apply after reviewing the preview. Recomputes from the live store (never trusts a stale
// preview), then for each MATCHED person whose email date is NEWER than their current anchor, upserts
// the neutral deterministic "Imported" touchpoint and advances last_contact_at — all under the shared
// writeQueue mutex, idempotent + re-runnable. FDA-gated. → { ok, peopleChanged, written, anchored }.
ipcMain.handle('mail-touchpoints-apply', async () => {
  const fda = probeFullDiskAccess();
  if (!fda.granted) return { ok: false, error: 'Full Disk Access is required to read local Mail.' };
  let scan;
  try {
    scan = mailTouchpoints.scanTouchpoints({ since: null });
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
  const emailToPerson = buildEmailToPersonIndex();
  const { groups } = mailTouchpoints.groupByPerson(scan.contacts, emailToPerson);
  const toWrite = [...groups.values()].filter(
    (g) => g.proposedMs !== null && (g.lastContactAtMs === null || g.proposedMs > g.lastContactAtMs),
  );
  const result = await runExclusive(() => {
    let written = 0;
    let anchored = 0;
    for (const g of toWrite) {
      const r = appdb.upsertImportedTouchpoint({ personId: g.personId, occurredAt: g.proposedMs });
      if (r && r.written) written += 1;
      if (r && r.anchored) anchored += 1;
    }
    return { written, anchored };
  });
  appdb.setSetting(MAIL_TOUCHPOINTS_ENABLED_SETTING, 'true');
  return { ok: true, peopleChanged: toWrite.length, ...result };
});

// Read a set of Assistant settings from the synced `settings` table by key. Returns { key: value|null }
// for each requested key. Backs the chrome Assistant view's selector state (model provider / review
// mode / scan scope) without coupling the chrome to the app-view's repository. Read-only + tolerant.
ipcMain.handle('assistant-get-settings', async (_event, keys = []) => {
  const out = {};
  if (Array.isArray(keys)) {
    for (const key of keys) {
      if (typeof key === 'string') out[key] = appdb.getSetting(key) ?? null;
    }
  }
  return out;
});

// Persist Assistant selector settings (upsert into the synced `settings` table). Accepts a plain
// { key: value } map; values are coerced to strings (TEXT column) and sync to the phone on the next
// device sync. Additive + best-effort; returns { ok:true }.
ipcMain.handle('assistant-set-settings', async (_event, entries = {}) => {
  if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
    for (const [key, value] of Object.entries(entries)) appdb.setSetting(key, value);
  }
  return { ok: true };
});

// Deep-link to System Settings ▸ Apple Intelligence & Siri so the user can turn Apple Intelligence
// on (the Assistant's "Turn on…" fix button). Like FDA, macOS can't toggle this for us; this opens
// the pane. Tries the Siri/Apple-Intelligence anchor, then falls back to the Settings root — both via
// shell.openExternal (an OS URL scheme, not a shell command) → { opened, url|null }.
ipcMain.handle('assistant-open-ai-settings', async () => {
  const candidates = ['x-apple.systempreferences:com.apple.Siri-Settings.extension', 'x-apple.systempreferences:'];
  for (const url of candidates) {
    try {
      await shell.openExternal(url);
      return { opened: true, url };
    } catch {
      // Try the next (broader) URL.
    }
  }
  return { opened: false, url: null };
});

// ── Assistant model providers (WS-D) ───────────────────────────────────────────────────────────
// Additive IPC over the WS-A settings surface: check a provider's availability, one-click download
// the MLX weights (with progress), and cancel an in-flight download. Guards + extraction (WS-E) run
// downstream unchanged regardless of provider. Persisted BYO config lives in the synced `settings`.
const ASSISTANT_BYO_ENDPOINT_KEY = 'assistant_byo_endpoint';
const ASSISTANT_BYO_MODEL_KEY = 'assistant_byo_model';
const ASSISTANT_BYO_ALLOW_NONLOOPBACK_KEY = 'assistant_byo_allow_nonloopback';
// Optional per-provider model overrides for the CLOUD providers (default to the provider's built-in).
const ASSISTANT_OPENAI_MODEL_KEY = 'assistant_openai_model';
const ASSISTANT_ANTHROPIC_MODEL_KEY = 'assistant_anthropic_model';

// Cached AI-tool scan (aiKeyScan.scan()) — holds the RAW keys for main-process provider config, so it
// stays in the main process and is never sent to the renderer (the IPC returns aiKeyScan.toPublic()).
// Refreshed on demand: the renderer's explicit "Scan" forces a fresh read; provider config falls back
// to the last scan (running one lazily the first time a cloud provider is used).
let aiKeyScanCache = null;
function getAiKeyScan({ force = false } = {}) {
  if (force || !aiKeyScanCache) {
    try {
      aiKeyScanCache = aiKeyScan.scan();
    } catch (err) {
      console.warn(`[assistant] AI key scan failed: ${describeError(err)}`);
      aiKeyScanCache = { openai: { found: false, key: null }, anthropic: { found: false, key: null }, ollama: { found: false }, lmstudio: { found: false } };
    }
  }
  return aiKeyScanCache;
}

/**
 * Build the per-provider config from persisted settings (+ any transient overrides the renderer
 * passes, e.g. a just-typed BYO endpoint before it's saved, or a one-shot non-loopback confirm).
 * MLX weights live under app.getPath('userData')/models/<id>. The cloud providers (openai/anthropic)
 * pull their API key from the cached AI-tool scan — the key never crosses IPC or lands in settings.
 */
function buildProviderConfig(id, overrides = {}) {
  if (id === 'mlx') {
    return { modelDir: modelDownload.modelDir(app.getPath('userData')) };
  }
  if (id === 'byo') {
    return {
      endpoint: overrides.endpoint != null ? overrides.endpoint : (appdb.getSetting(ASSISTANT_BYO_ENDPOINT_KEY) || ''),
      model: overrides.model != null ? overrides.model : (appdb.getSetting(ASSISTANT_BYO_MODEL_KEY) || ''),
      allowNonLoopback: overrides.allowNonLoopback != null
        ? Boolean(overrides.allowNonLoopback)
        : appdb.getSetting(ASSISTANT_BYO_ALLOW_NONLOOPBACK_KEY) === 'true',
    };
  }
  if (id === 'openai') {
    return {
      apiKey: (getAiKeyScan().openai && getAiKeyScan().openai.key) || '',
      model: overrides.model != null ? overrides.model : (appdb.getSetting(ASSISTANT_OPENAI_MODEL_KEY) || ''),
    };
  }
  if (id === 'anthropic') {
    return {
      apiKey: (getAiKeyScan().anthropic && getAiKeyScan().anthropic.key) || '',
      model: overrides.model != null ? overrides.model : (appdb.getSetting(ASSISTANT_ANTHROPIC_MODEL_KEY) || ''),
    };
  }
  return {};
}

// Scan the Mac for AI tooling the user already has — cloud API keys (OpenAI, Anthropic/Claude) and
// local runners (Ollama, LM Studio) — so the Model picker can RECOMMEND them. Returns the
// renderer-SAFE shape (aiKeyScan.toPublic): masked key previews + source labels + local endpoints.
// The raw keys stay in the main-process cache (see getAiKeyScan) and never cross IPC. Never throws.
ipcMain.handle('assistant-scan-ai', async () => {
  try {
    return aiKeyScan.toPublic(getAiKeyScan({ force: true }));
  } catch (err) {
    console.warn(`[assistant] AI key scan (IPC) failed: ${describeError(err)}`);
    return aiKeyScan.toPublic(null);
  }
});

// List the selectable models for a CLOUD provider by asking its /models endpoint with the detected
// key (never sends any message text). Returns { ok, models:[{id,label}], recommended } — or ok:false
// (no key / offline / non-cloud id) so the renderer falls back to a small curated list. Never throws.
function filterOpenAiChatModels(ids) {
  const good = /^(gpt-4|gpt-4o|gpt-4\.1|gpt-5|chatgpt|o1|o3|o4)/i;
  const bad = /(audio|realtime|transcribe|tts|image|embedding|moderation|search|instruct|dall|whisper|computer-use|codex)/i;
  return ids.filter((id) => good.test(id) && !bad.test(id)).sort();
}
ipcMain.handle('assistant-list-models', async (_event, id) => {
  try {
    if (id !== 'openai' && id !== 'anthropic') return { ok: false, models: [] };
    const scan = getAiKeyScan();
    const key = id === 'openai' ? (scan.openai && scan.openai.key) : (scan.anthropic && scan.anthropic.key);
    if (!key) return { ok: false, reason: 'no-key', models: [] };
    if (id === 'openai') {
      const res = await fetch('https://api.openai.com/v1/models', {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!res || !res.ok) return { ok: false, models: [] };
      const json = await res.json();
      const ids = filterOpenAiChatModels((json.data || []).map((m) => m && m.id).filter(Boolean));
      const recommended = ids.includes('gpt-4o-mini') ? 'gpt-4o-mini' : ids[0];
      return { ok: true, models: ids.map((x) => ({ id: x, label: x })), recommended };
    }
    const res = await fetch('https://api.anthropic.com/v1/models', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res || !res.ok) return { ok: false, models: [] };
    const json = await res.json();
    const rows = (json.data || []).filter((m) => m && m.id);
    const models = rows.map((m) => ({ id: m.id, label: m.display_name || m.id }));
    const haiku = models.find((m) => /haiku/i.test(m.id));
    return { ok: true, models, recommended: haiku ? haiku.id : (models[0] && models[0].id) };
  } catch (err) {
    console.warn(`[assistant] list-models failed: ${describeError(err)}`);
    return { ok: false, models: [] };
  }
});

// Availability probe for a specific provider → the provider's { available, reason, detail, ...extra }
// shape (MLX adds weightsPresent/runnerPresent/downloadable; BYO adds host/requiresConfirm). Always
// resolves (never throws): an unknown id or an internal failure maps to available:false.
ipcMain.handle('assistant-check-provider', async (_event, id, overrides = {}) => {
  try {
    if (!modelProviders.isProviderId(id)) {
      return { available: false, reason: 'unknown-provider', detail: `Unknown provider '${id}'.` };
    }
    const provider = modelProviders.getProvider(id, buildProviderConfig(id, overrides || {}));
    return await provider.isAvailable();
  } catch (err) {
    return { available: false, reason: 'check-failed', detail: describeError(err) };
  }
});

// One in-flight MLX download at a time, tracked so `assistant-cancel-download` can abort it.
let activeDownload = null; // { id, controller }

/** Push throttled download progress to the renderer (mirrors pushSyncProgress). */
function pushAssistantDownloadProgress(progress) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('assistant-download-progress', progress);
  } catch (err) {
    console.warn(`[assistant] download progress dispatch failed: ${describeError(err)}`);
  }
}

// Start a one-click MLX weights download to userData/models/<id> (resumable + checksum-pinned).
// Emits `assistant-download-progress` events throughout and resolves { ok } / { ok:false, error }.
// Only 'mlx' is downloadable; other providers return a clear error.
ipcMain.handle('assistant-download-model', async (_event, id) => {
  if (id !== 'mlx') return { ok: false, error: `Provider '${id}' has no downloadable weights.` };
  if (activeDownload) return { ok: false, error: 'A model download is already in progress.' };

  const controller = new AbortController();
  activeDownload = { id, controller };
  const destDir = modelDownload.modelDir(app.getPath('userData'));
  try {
    await modelDownload.downloadModel({
      destDir,
      signal: controller.signal,
      onProgress: (p) => pushAssistantDownloadProgress({ id, ...p }),
    });
    pushAssistantDownloadProgress({ id, phase: 'done', percent: 100 });
    return { ok: true, dir: destDir };
  } catch (err) {
    const cancelled = controller.signal.aborted;
    pushAssistantDownloadProgress({ id, phase: cancelled ? 'cancelled' : 'error', error: describeError(err) });
    return { ok: false, error: describeError(err), cancelled };
  } finally {
    activeDownload = null;
  }
});

// Cancel the in-flight MLX download (if any). The partial `.part` is kept on disk so a later retry
// resumes rather than restarting. Returns { cancelled }.
ipcMain.handle('assistant-cancel-download', async () => {
  if (activeDownload) {
    activeDownload.controller.abort();
    return { cancelled: true };
  }
  return { cancelled: false };
});

// ── In-app agent chat (lib/agentChat) ──────────────────────────────────────────────────────────────
// A local-first assistant chat over a provider-agnostic JSON tool-protocol (lib/agentChat/*). READ
// tools resolve inline against appdb; WRITE tools (create/update friend) PAUSE for the user's
// confirmation and, when confirmed, forward through mcpWriteBridge — the SAME app-view repository path
// the MCP write tools use (so chat writes are normalized + audited identically). Cloud models are
// opt-in behind an egress warning; a configured local BYO server is preferred when present. History is
// device-local (userData/agent-chat.json), never synced.
const AGENT_CHAT_CLOUD_OK_KEY = 'agent_chat_cloud_ok';

let agentChatStore = null;
function getAgentChatStore() {
  if (!agentChatStore) {
    agentChatStore = agentChatStoreFactory.createStore({
      filePath: path.join(app.getPath('userData'), 'agent-chat.json'),
    });
  }
  return agentChatStore;
}

// Working state for a turn PAUSED on a write proposal, keyed by conversationId: the full protocol
// transcript, the chosen provider, the system prompt, the proposal, and where to resume.
const agentChatPending = new Map();

/** Whether the user has accepted the cloud-egress warning for the chat. */
function agentChatCloudAccepted() {
  return appdb.getSetting(AGENT_CHAT_CLOUD_OK_KEY) === 'true';
}

/** Providers that implement chat() — the extract-only apple-fm / mlx are excluded. */
const CHAT_CAPABLE_PROVIDERS = new Set(['byo', 'openai', 'anthropic']);

/**
 * Resolve the provider for Ask Dunbar. HONORS the user's SELECTED model (the `assistant_model_provider`
 * setting the Assistant settings card writes — the same one Discover uses) whenever it can chat and is
 * configured: a selected local server (BYO) or a selected cloud model (OpenAI / Claude) with a key on
 * this Mac. Cloud still passes through the one-time egress consent. When the selection can't chat
 * (Apple Intelligence / MLX are extract-only) or isn't configured, it FALLS BACK local-first: a
 * configured BYO endpoint, then a found cloud key. Returns { provider, id, cloud } or a { none } /
 * { needsConsent } signal.
 */
function resolveChatProvider({ cloudOk } = {}) {
  const selected = appdb.getSetting(ASSISTANT_PROVIDER_KEY) || modelProviders.DEFAULT_PROVIDER_ID;
  const scan = getAiKeyScan();
  const hasKey = (id) => (id === 'openai'
    ? Boolean(scan.openai && scan.openai.key)
    : Boolean(scan.anthropic && scan.anthropic.key));
  const cloudOkNow = Boolean(cloudOk || agentChatCloudAccepted());

  // Resolve one chat-capable provider by id: a resolution, a { needsConsent } signal (cloud key present
  // but the egress warning not yet accepted), or null when this id can't be used right now (BYO with no
  // endpoint, cloud with no key, or an extract-only provider) so the caller can fall back.
  //
  // `explicit` = the user actively SELECTED this provider in Assistant settings. Picking a cloud model
  // there is itself the cloud-egress decision (the settings card warns when you choose one), so an
  // explicit cloud selection needs NO second chat-specific consent. A cloud provider reached only via
  // the local-first FALLBACK is not something the user chose, so it still asks once.
  const tryProvider = (id, { explicit = false } = {}) => {
    if (id === 'byo') {
      return appdb.getSetting(ASSISTANT_BYO_ENDPOINT_KEY)
        ? { id: 'byo', cloud: false, provider: modelProviders.getProvider('byo', buildProviderConfig('byo')) }
        : null;
    }
    if (id === 'openai' || id === 'anthropic') {
      if (!hasKey(id)) return null;
      if (!explicit && !cloudOkNow) return { needsConsent: true, cloud: true, id };
      return { id, cloud: true, provider: modelProviders.getProvider(id, buildProviderConfig(id)) };
    }
    return null; // apple-fm / mlx are extract-only
  };

  // 1) The user's explicit selection wins when it can chat and is ready (an explicit cloud pick is its
  //    own egress consent — no extra prompt).
  if (CHAT_CAPABLE_PROVIDERS.has(selected)) {
    const picked = tryProvider(selected, { explicit: true });
    if (picked) return picked;
  }

  // 2) FALLBACK — local-first: a configured BYO endpoint, then a found cloud key (OpenAI, then Claude).
  const fallback = tryProvider('byo') || tryProvider('openai') || tryProvider('anthropic');
  return fallback || { none: true };
}

/** The account owner's display name for the chat system prompt (empty when unknown). */
function agentChatOwnerName() {
  try {
    const profile = appdb.getUserProfile && appdb.getUserProfile();
    return (profile && (profile.displayName || profile.name)) || '';
  } catch {
    return '';
  }
}

/** Stream one chat event to the renderer (best-effort). */
function pushAgentChatEvent(conversationId, event) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('agent-chat-event', { conversationId, ...event });
  } catch {
    /* best-effort */
  }
}

/** Build the protocol transcript from a conversation's persisted user/assistant messages. */
function agentChatTranscript(convo) {
  const out = [];
  const msgs = convo && Array.isArray(convo.messages) ? convo.messages : [];
  for (const m of msgs) {
    if (m.role === 'user' || m.role === 'assistant') out.push({ role: m.role, content: m.content });
  }
  return out;
}

/** Persist the loop outcome + shape the renderer reply; stash working state on a pending proposal. */
function finalizeAgentChat(store, conversationId, system, resolved, result) {
  if (result.status === 'final') {
    store.append(conversationId, { role: 'assistant', content: result.message });
    agentChatPending.delete(conversationId);
    return { status: 'final', message: result.message, conversationId };
  }
  if (result.status === 'proposal') {
    agentChatPending.set(conversationId, {
      transcript: result.transcript,
      system,
      resolved,
      proposal: result.proposal,
      nextStep: result.nextStep,
    });
    return { status: 'proposal', proposal: result.proposal, conversationId };
  }
  if (result.status === 'error') return { status: 'error', error: result.error, conversationId };
  return { status: result.status || 'error', conversationId };
}

ipcMain.handle('agent-chat-capabilities', async () => {
  const r = resolveChatProvider({});
  if (r.none) {
    return {
      available: false,
      reason: 'no-model',
      detail:
        'To chat, add a local model server (Ollama / LM Studio) in Assistant settings, or set an '
        + 'OpenAI/Claude API key on this Mac.',
    };
  }
  if (r.needsConsent) {
    return {
      available: false,
      reason: 'needs-consent',
      cloud: true,
      providerId: r.id,
      detail:
        'This chat would use a cloud model, which sends your message text off your Mac. Turn it on to continue.',
    };
  }
  return { available: true, providerId: r.id, cloud: Boolean(r.cloud) };
});

ipcMain.handle('agent-chat-set-cloud-ok', async (_event, ok) => {
  appdb.setSetting(AGENT_CHAT_CLOUD_OK_KEY, ok ? 'true' : 'false');
  return { cloudOk: agentChatCloudAccepted() };
});

ipcMain.handle('agent-chat-list', async () => getAgentChatStore().list());
ipcMain.handle('agent-chat-get', async (_event, id) => getAgentChatStore().get(id));
ipcMain.handle('agent-chat-new', async () => getAgentChatStore().create());
ipcMain.handle('agent-chat-delete', async (_event, id) => ({ removed: getAgentChatStore().remove(id) }));

ipcMain.handle('agent-chat-send', async (_event, { conversationId, text, cloudOk } = {}) => {
  const message = String(text || '').trim();
  if (!message) return { status: 'error', error: 'empty message' };

  // Resolve the model BEFORE persisting, so a needs-consent / no-model turn doesn't leave a dangling
  // user message the renderer has to reconcile.
  const resolved = resolveChatProvider({ cloudOk });
  if (resolved.none) {
    return { status: 'error', error: 'no chat-capable model configured' };
  }
  if (resolved.needsConsent) {
    return { status: 'needs-consent', providerId: resolved.id };
  }

  const store = getAgentChatStore();
  let convo = conversationId ? store.get(conversationId) : null;
  if (!convo) convo = store.create();
  store.append(convo.id, { role: 'user', content: message });

  const system = agentChatProtocol.buildSystemPrompt({ ownerName: agentChatOwnerName(), today: new Date() });
  const transcript = agentChatTranscript(store.get(convo.id));

  const result = await agentChatEngine.runLoop({
    provider: resolved.provider,
    appdb,
    system,
    transcript,
    onEvent: (e) => pushAgentChatEvent(convo.id, e),
  });
  // Log a failed turn so "check logs" surfaces the real reason (the error text carries the provider's
  // detail, e.g. an Anthropic/OpenAI 400 body). The chosen provider + model give the context to fix it.
  if (result && result.status === 'error') {
    const chatModel = (buildProviderConfig(resolved.id) || {}).model || '(provider default)';
    console.warn(`[agent-chat] turn failed — provider=${resolved.id} cloud=${Boolean(resolved.cloud)} model=${chatModel}: ${result.error}`);
  }
  return finalizeAgentChat(store, convo.id, system, resolved, result);
});

// Resolve the agent's `personIds` into text recipients (id + name + phone), preserving the agent's
// order and silently dropping unknown/hidden ids. Read-only against the live appdb handle.
function resolveBroadcastRecipients(personIds) {
  const ids = Array.isArray(personIds) ? personIds.filter((x) => typeof x === 'string' && x) : [];
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const res = appdb.handle({
    op: 'all',
    sql: `SELECT id, name, phone, email FROM people WHERE hidden = 0 AND id IN (${placeholders})`,
    params: ids,
  });
  if (res && res.error) throw new Error(res.error);
  const byId = new Map((res && res.rows ? res.rows : []).map((r) => [r.id, r]));
  return ids
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((r) => ({ id: r.id, name: r.name, phone: r.phone || '', email: r.email || '' }));
}

// List the email addresses of the user's macOS Mail accounts (for the "send circle emails from" picker
// and the derived default sender). Needs Mail Automation — a denial/no-Mail just yields []. Best-effort
// and bounded by a short timeout so a wedged osascript can't hang the IPC.
function listMailAccountAddresses() {
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync(
      'osascript',
      ['-e', 'tell application "Mail" to get the email addresses of every account'],
      { timeout: 8000, encoding: 'utf8' },
    );
    // osascript prints an AppleScript list as comma-separated text: "a@x.com, b@y.com".
    return String(out || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

// The address message_circle emails are SENT FROM: the user's explicit choice if set, otherwise a
// derived default that prefers a personal account over a work one (lib/mailAccounts). '' → let Mail use
// its own default outgoing account.
function resolveMailFromAccount() {
  const explicit = mcpServer.getMailFromAccount(appdb);
  if (explicit) return explicit;
  return mailAccounts.pickDefaultSenderAccount(listMailAccountAddresses());
}

// Execute a confirmed `message_circle`: TRUE background-send a personalized message to each person,
// routing each to TEXT (macOS Messages) or EMAIL (macOS Mail) per `channel` ('auto' texts anyone with a
// phone and emails the rest), then log a reach-out touchpoint on everyone reached — with the matching
// medium ('text'/'email'). Returns a serializable summary the chat engine / MCP tool turns into a
// plain-language result. Never the app-view bridge — the sends live in main (lib/messagesSend,
// lib/mailSend); only the touchpoint log is forwarded.
async function runMessageCircleBroadcast(args = {}) {
  const body = typeof args.body === 'string' ? args.body : '';
  if (!body.trim()) return { ok: false, error: 'the message body was empty.' };
  const recipients = resolveBroadcastRecipients(args.personIds);
  if (recipients.length === 0) return { ok: false, error: 'none of those people were found.' };

  // Resolve the sender account ONCE per broadcast (an explicit setting, else a personal-over-work
  // default); '' lets Mail use its own default outgoing account.
  const mailFrom = resolveMailFromAccount();

  const outcome = await circleBroadcast.runCircleBroadcast({
    recipients,
    body,
    subject: args.subject,
    channel: args.channel,
    sendText: async ({ handle, body: msg }) => {
      const { handle: sendHandle, service } = resolveComposeTarget(handle);
      return messagesSend.sendMessage({ handle: sendHandle, body: msg, service });
    },
    sendEmail: async ({ to, subject, body: msg }) => mailSend.sendEmail({ to, subject, body: msg, fromAccount: mailFrom }),
  });

  // Log reach-outs with the right medium: group the sent ids by the channel each went out on.
  const sentByChannel = { text: [], email: [] };
  for (const s of outcome.sent) {
    (sentByChannel[s.channel] || (sentByChannel[s.channel] = [])).push(s.id);
  }
  for (const [channel, ids] of Object.entries(sentByChannel)) {
    if (ids.length === 0) continue;
    // Best-effort: a failed touchpoint log must not fail a send that already went out.
    try {
      await mcpWriteBridge.forwardWrite('addTouchpoints', { ids, channel });
    } catch (err) {
      console.warn(`[message-circle] touchpoint log failed: ${describeError(err)}`);
    }
  }

  const sentCount = outcome.sent.length;
  const ok = sentCount > 0;
  const sentViaText = outcome.sent.filter((s) => s.channel === 'text').length;
  const sentViaEmail = outcome.sent.filter((s) => s.channel === 'email').length;
  const skippedNoContact = outcome.skipped.map((s) => s.name);
  const summary = {
    ok,
    channel: outcome.channel,
    sentCount,
    sentViaText,
    sentViaEmail,
    sentTo: outcome.sent.map((s) => ({ name: s.name, channel: s.channel })),
    skippedNoContact,
    failedCount: outcome.failed.length,
    failed: outcome.failed.map((f) => ({ name: f.name, channel: f.channel, error: f.error })),
    needsAutomationPermission: outcome.needsAutomationPermission,
    needsMailAutomationPermission: outcome.needsMailAutomationPermission,
    total: outcome.total,
  };
  if (!ok) {
    summary.error = outcome.needsMailAutomationPermission
      ? 'macOS blocked the email — grant Dunbar permission to control Mail (System Settings → Privacy & Security → Automation), then try again.'
      : outcome.needsAutomationPermission
        ? 'macOS blocked the send — grant Dunbar permission to control Messages (System Settings → Privacy & Security → Automation), then try again.'
        : outcome.skipped.length === outcome.total
          ? 'none of those people had a reachable phone or email on file, so there was no one to message.'
          : 'no messages could be sent.';
  }
  return summary;
}

ipcMain.handle('agent-chat-resolve-write', async (_event, { conversationId, decision } = {}) => {
  const pending = agentChatPending.get(conversationId);
  if (!pending) return { status: 'error', error: 'no pending write to resolve' };
  const store = getAgentChatStore();

  let writeResult = null;
  if (decision === 'confirm') {
    if (!mcpServer.areWritesEnabled(appdb)) {
      writeResult = { ok: false, error: 'Writes are turned off — enable them in the Assistant MCP panel or the MCP menu.' };
    } else {
      const { tool, op, arguments: args } = pending.proposal;
      pushAgentChatEvent(conversationId, { type: 'writing', op });
      try {
        // message_circle is a SEND (macOS Messages), run in main; every other write forwards into the
        // app view's real repository through the bridge.
        writeResult = tool === 'message_circle'
          ? await runMessageCircleBroadcast(args || {})
          : await mcpWriteBridge.forwardWrite(op, args || {});
      } catch (err) {
        writeResult = { ok: false, error: err && err.message ? err.message : String(err) };
      }
      pushAgentChatEvent(conversationId, { type: 'write-result', ok: Boolean(writeResult && writeResult.ok) });
    }
  }

  const result = await agentChatEngine.resumeAfterWrite({
    provider: pending.resolved.provider,
    appdb,
    system: pending.system,
    transcript: pending.transcript,
    decision,
    writeResult,
    nextStep: pending.nextStep,
    onEvent: (e) => pushAgentChatEvent(conversationId, e),
  });
  return finalizeAgentChat(store, conversationId, pending.system, pending.resolved, result);
});

// ── Assistant background Discover job (WS-E) ───────────────────────────────────────────────────────
// Additive IPC over the WS-A/D surface: start/cancel/read the background scan+extract+guard job and
// apply the user's accepted findings. Progress arrives via `assistant-progress` events (below); the
// renderer re-reads `assistant-job-state` whenever the view (re)opens, so navigating away and back
// rehydrates live progress or the ready review list from the main-process singleton.

/** The persisted (synced) settings that drive a Discover run — mirror WS-A's renderer keys. */
const ASSISTANT_PROVIDER_KEY = 'assistant_model_provider';
const ASSISTANT_REVIEW_MODE_KEY = 'assistant_review_mode';
const ASSISTANT_SCAN_SCOPE_KEY = 'assistant_scan_scope';
/** Master switch for the "Request updated information" TEXT-BACK path (defaults ON when unset). */
const ASSISTANT_TEXTBACK_ENABLED_KEY = 'assistant_textback_enabled';

/** Fields an AUTOMATIC request asks for. Kept narrow deliberately — see requestAutoInfoForNewContacts. */
const AUTO_REQUEST_FIELDS = ['mailing_address', 'birthday'];

/** True while an automatic-request pass is running — see the latch in requestAutoInfoForNewContacts. */
let autoRequestPassInFlight = false;

/**
 * Latch so a MISSING app-side mint hook is reported once per launch instead of on every pass.
 *
 * An embedded bundle older than the one that installs `__dunbarCreateInfoRequest` cannot create a
 * request, and the backstop timer means we would otherwise log the same refusal every 30 minutes
 * forever. The pass still fails closed each time — this only quiets the log.
 */
let warnedMissingMintHook = false;

/** The background trigger for the automatic Assistant pass. Created on app ready; null before that. */
let autoAssistantScheduler = null;

/**
 * Resolve whether the AUTOMATED outbound paths (the automatic info request AND its closing
 * acknowledgement) are active right now: the user's preference (default OFF, strictly opt-in) AND an
 * available on-device model.
 *
 * The `llm` term is read from the SAME provider probe `app-capabilities` uses, so there is exactly one
 * notion of "a model is enabled" in the product. Both features share this one gate on purpose: a user
 * who switches automatic requests off must not keep having automated thank-yous sent in their name.
 *
 * Never throws — a provider-probe failure resolves to inactive, which is the safe direction.
 * @returns {Promise<{active:boolean, reason:string|null}>}
 */
async function resolveAutoOutboundActive() {
  const pref = appdb.getSetting(autoInfoRequest.AUTO_REQUEST_ENABLED_KEY);
  // Cheap check first: an explicit opt-out needs no provider probe at all.
  if (!autoInfoRequest.isAutoRequestPreferenceOn(pref)) return { active: false, reason: 'user-off' };
  const providerId = appdb.getSetting(ASSISTANT_PROVIDER_KEY) || modelProviders.DEFAULT_PROVIDER_ID;
  let llm = false;
  try {
    const provider = modelProviders.getProvider(providerId, buildProviderConfig(providerId));
    const status = await provider.isAvailable();
    llm = Boolean(status && status.available);
  } catch {
    llm = false;
  }
  return autoInfoRequest.resolveAutoRequestActive({ pref, llm });
}

// Resolve the capabilities the app-view's "Request updated information" flow branches on, exposed to
// the app-view via `window.__dunbarCapabilities` (preload-app.js):
//   fda             — Full Disk Access granted (needed to read chat.db for the friend's reply)
//   llm             — the SELECTED on-device provider is available right now
//   textBackEnabled — the master switch (defaults ON)
// The app offers the text-back option only when all three are true. Always resolves (never throws): a
// provider-probe failure maps llm→false so the flow degrades cleanly to link-only. This is the
// app-view counterpart of the chrome's `check-fda` + `assistant-check-provider`.
// Last `[assistant] capabilities:` line emitted, so the change-gated dlog below fires once per real
// transition instead of once per probe (the rail poll + app-view re-checks hit this handler constantly).
let lastCapabilitiesLogLine = null;
ipcMain.handle('app-capabilities', async () => {
  const fda = Boolean(probeFullDiskAccess().granted);
  const textBackEnabled = appdb.getSetting(ASSISTANT_TEXTBACK_ENABLED_KEY) !== 'false';
  const providerId = appdb.getSetting(ASSISTANT_PROVIDER_KEY) || modelProviders.DEFAULT_PROVIDER_ID;
  let llm = false;
  let llmReason = null;
  try {
    const provider = modelProviders.getProvider(providerId, buildProviderConfig(providerId));
    const status = await provider.isAvailable();
    llm = Boolean(status && status.available);
    llmReason = status && status.reason ? status.reason : null;
  } catch (err) {
    llm = false;
    llmReason = describeError(err);
  }
  // Non-PII gate snapshot — this is the SINGLE line that explains why a sweep does/doesn't run (the
  // chrome renderer pre-gates on exactly these values, and its console is not forwarded here).
  // CHANGE-GATED: the rail poll + every app-view re-evaluation calls this handler, so logging on each
  // hit spammed the same line dozens of times. The values almost never change, so we only emit when the
  // snapshot actually differs from the last one logged — one line per real transition, not per probe.
  const capsLine =
    `[assistant] capabilities: fda=${fda} llm=${llm} provider=${providerId}` +
    `${llmReason ? ` (${llmReason})` : ''} textBackEnabled=${textBackEnabled}`;
  if (capsLine !== lastCapabilitiesLogLine) {
    lastCapabilitiesLogLine = capsLine;
    dlog(capsLine);
  }
  return { fda, llm, textBackEnabled };
});

// TEXT-BACK SWEEP (confirm-then-apply, D3): scan chat.db for friends' TEXTED replies to pending info
// requests, match them (sender-handle + 30-day recency) and extract the requested fields ON-DEVICE —
// then RETURN the proposals for the user to accept (nothing is applied here). Gated on FDA + an
// available provider + the master switch; a gate miss returns { ok:false, reason } so the UI can
// explain. The pending requests (with the person's handles) come from the app view; the extraction is
// the pure `infoReplySweep`. Never throws — failures map to { ok:false, error }.
const TEXT_BACK_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Trim a reply to a short, single-line excerpt for the friend-card "Suggested updates" context. */
function replyExcerpt(text, max = 240) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Push freshly-swept text-back proposals INTO the embedded app view, where the "Suggested updates"
 * review surface lives (a dismissable toast → the friend's detail card). Mirrors the `dunbar:navigate`
 * bridge: we call a window hook the app installs (DesktopInfoSuggestionsBridge). Best-effort — a
 * detached/loading webview or a serialization hiccup is swallowed (the renderer never wedges).
 */
async function pushInfoSuggestionsToApp(proposals) {
  if (!Array.isArray(proposals) || !proposals.length) return;
  if (!appViewContents || appViewContents.isDestroyed()) return;
  const payload = proposals.map((p) => ({
    token: p.token,
    personId: p.personId,
    fields: p.fields,
    answers: p.answers,
    replyExcerpt: replyExcerpt(p.reply && p.reply.text),
  }));
  try {
    await appViewContents.executeJavaScript(
      `window.__dunbarReceiveInfoSuggestions && window.__dunbarReceiveInfoSuggestions(${JSON.stringify({ suggestions: payload })});`,
    );
  } catch (err) {
    console.warn(`[textback] could not deliver suggestions to the app view: ${describeError(err)}`);
  }
}

/**
 * personId → the person's CURRENT info fields, keyed by PROPOSAL field name, read from the desktop
 * mirror (the same source the vCard sweep uses for its changed-only proposals). Lets the sweep filter
 * drop a proposal whose value already equals what's stored (a no-op). Best-effort: an empty map just
 * means no no-op filtering this pass.
 */
function currentInfoFieldsByPerson() {
  const map = new Map();
  try {
    for (const person of appdb.listPeopleForVcardMatch()) {
      const c = person.current || {};
      map.set(person.personId, {
        mailing_address: c.mailingAddress || '',
        email: c.email || '',
        phone: c.phone || '',
        birthday: c.birthday || null,
      });
    }
  } catch {
    /* best-effort */
  }
  return map;
}

/**
 * Stamp per-field handled signatures, then run the SOURCE-OF-TRUTH filter (drop no-ops + already
 * handled/dismissed fields + cross-token duplicates) so BOTH review surfaces — the desktop chrome
 * toast/list AND the app-view friend card — are derived from the SAME actionable set and can never
 * disagree. `opts.dismissed` is the renderer's persisted accept/dismiss signature set, threaded through
 * the sweep so the app payload respects a desktop-side accept/dismiss too.
 */
function prepareReviewProposals(proposals, opts) {
  const list = Array.isArray(proposals) ? proposals : [];
  for (const p of list) p.fieldSignatures = infoHandledSignature.proposalFieldSignatures(p);
  return filterProposalsForReview(list, {
    currentByPerson: currentInfoFieldsByPerson(),
    dismissed: Array.isArray(opts && opts.dismissed) ? opts.dismissed : [],
  });
}

/**
 * The reply-sweep pass itself, callable WITHOUT a renderer round trip so the background scheduler can
 * run the same code path the `info-textback-sweep` IPC does. Extracted verbatim from that handler — the
 * gates, the extractor wiring, and the app-view push are unchanged; only the entry point is new.
 * Never throws.
 */
async function runInfoTextbackSweep(opts = {}) {
  const trigger = opts && typeof opts.trigger === 'string' && opts.trigger ? opts.trigger : 'unknown';
  dlog(`[textback] sweep invoked (trigger=${trigger})`);
  try {
    if (!probeFullDiskAccess().granted) {
      dlog('[textback] gate: FDA not granted for this binary → abort (grant Full Disk Access to Electron)');
      return { ok: false, reason: 'fda-missing', proposals: [] };
    }
    if (appdb.getSetting(ASSISTANT_TEXTBACK_ENABLED_KEY) === 'false') {
      dlog('[textback] gate: master switch OFF (assistant_textback_enabled=false) → abort');
      return { ok: false, reason: 'disabled', proposals: [] };
    }
    // GATE: the LLM is the PRIMARY extractor for freeform replies. If the selected provider isn't
    // available right now, the text-back REVIEW does not run at all (we never surface regex-only
    // proposals). This mirrors the app-capabilities `llm` gate so the two stay in lockstep.
    const providerId = appdb.getSetting(ASSISTANT_PROVIDER_KEY) || modelProviders.DEFAULT_PROVIDER_ID;
    const config = buildProviderConfig(providerId);
    let llmAvailable = false;
    let llmReason = null;
    try {
      const status = await modelProviders.getProvider(providerId, config).isAvailable();
      llmAvailable = Boolean(status && status.available);
      llmReason = status && status.reason ? status.reason : null;
    } catch (err) {
      llmAvailable = false;
      llmReason = describeError(err);
    }
    dlog(
      `[textback] caps: fda=true textBackEnabled=true provider=${providerId} llmAvailable=${llmAvailable}` +
        `${llmReason ? ` (${llmReason})` : ''}`,
    );
    if (!llmAvailable) {
      dlog('[textback] gate: LLM unavailable → abort (text-back needs an available on-device model)');
      return { ok: false, reason: 'llm-unavailable', proposals: [] };
    }

    // Pull the CONFIRMED-sent, still-pending requests (+ each person's handles) from the app view.
    const pending = await mcpWriteBridge.forwardWrite('listPendingInfoRequests', {});
    if (!pending || pending.ok === false) {
      dlog(`[textback] could not read pending requests: ${(pending && pending.error) || 'unknown error'}`);
      return { ok: false, error: (pending && pending.error) || 'could not read pending requests', proposals: [] };
    }
    const requests = Array.isArray(pending.requests) ? pending.requests : [];
    dlog(`[textback] pending sent info requests: ${requests.length}`);
    if (!requests.length) {
      dlog('[textback] no pending sent requests → nothing to match (SEND a "Request updated information" ask first)');
      return { ok: true, proposals: [] };
    }

    // Build the reply extractor for the selected provider (info-response prompt/schema) and wrap it in
    // the PERSISTENT per-message cache so the model runs at most ONCE per (message, requested-fields,
    // model-identity): an unactioned/dismissed ask is no longer re-modeled every sweep. The wrapper is
    // a pure efficiency layer — proposals are still rebuilt/filtered every sweep from the full scan, so
    // an unactioned suggestion survives an app relaunch (the app suggestion store is in-memory). No
    // extractor → no proposals (the sweep's own no-LLM guard); a null base passes through unchanged.
    const baseExtractor = infoAnswerModel.createInfoExtractor({ providerId, config });
    const extractModel = infoExtractCache.createCachingExtractor({
      extractModel: baseExtractor,
      identity: { providerId, model: config && config.model },
      // NON-PII: a cache HIT short-circuits the model — surface it so DUNBAR_DEBUG shows a reused
      // extraction instead of a fresh `model extract:` call (counts/flags only, never bodies/values).
      onDiag: (d) => {
        if (d && d.cached) dlog('[textback] model extract: cached=true (reused prior extraction, no model call)');
      },
    });

    const replies = infoReplySweep.scanInfoReplies({ sinceMs: Date.now() - TEXT_BACK_WINDOW_MS });
    dlog(`[textback] inbound chat.db replies scanned in ${TEXT_BACK_WINDOW_MS / 86400000}d window: ${replies.length}`);
    const proposals = await infoReplySweep.buildInfoAnswerProposals({
      replies,
      requests,
      windowMs: TEXT_BACK_WINDOW_MS,
      extractModel,
      onDiag: (d) => {
        if (d.event === 'no-extractor') dlog('[textback] no extractor available → 0 proposals');
        else if (d.event === 'matched') dlog(`[textback] replies matched to a pending request: ${d.matched}`);
        else if (d.event === 'extracted') {
          // NON-PII: drop reasons are field/reason CODES only (never values). `not-grounded` = a model
          // value not substantiated by the reply; `invalid-format` = failed a format/range validator;
          // `no-value` = nothing was available to extract.
          const dropReasonText = {
            'not-grounded': 'not grounded in reply',
            'invalid-format': 'invalid format',
            'no-value': 'no value',
          };
          const droppedStr = (d.dropped || [])
            .map((x) => `${x.field} (${dropReasonText[x.reason] || x.reason})`)
            .join(', ');
          dlog(
            `[textback] model extract: ok=${d.extractOk}` +
              `${d.extractError ? ` error=${d.extractError}` : ''}` +
              ` modelKeys: [${(d.modelKeys || []).join(', ')}]` +
              ` accepted fields: [${(d.fields || []).join(', ')}]` +
              `${droppedStr ? ` dropped: [${droppedStr}]` : ''}`,
          );
        } else if (d.event === 'proposals') dlog(`[textback] proposals built: ${d.count}`);
      },
    });

    // Filter at the SOURCE (no-op + handled/dismissed + cross-token de-dup) so the app-view friend card
    // and the desktop chrome list/toast get the SAME actionable set — the app payload is no longer the
    // raw, unfiltered proposals (which had surfaced no-ops and same-address-twice duplicates).
    const filtered = prepareReviewProposals(proposals, opts);

    // AUTO-APPLY the answers a friend actually sent us, then let the acknowledgement follow from the
    // apply. Anything that could not be applied stays behind for manual review, so a transport failure
    // degrades to the old confirm-then-apply flow rather than losing the answer. A FINAL AI
    // confirmation (an independent model pass on the same provider) gates the fuzzy fields so a
    // thank-you is never texted for a value the model won't vouch for — the Andrew regression.
    const confirmInfoField = infoAnswerModel.createInfoConfirmer({ providerId, config });
    const remaining = await autoApplyInfoProposals(filtered, confirmInfoField);

    // Deliver whatever is LEFT to the app-view review surface (toast → friend card). The IPC return
    // carries the same set for the chrome list, so the two surfaces can't disagree.
    await pushInfoSuggestionsToApp(remaining);
    dlog(
      `[textback] proposals pushed to app view: ${remaining.length}` +
        ` (of ${proposals.length} swept, ${filtered.length - remaining.length} auto-applied)`,
    );
    return { ok: true, proposals: remaining };
  } catch (err) {
    // Genuine error logging — NOT gated behind DUNBAR_DEBUG (only fires on an actual exception).
    console.log(`[textback] sweep error: ${describeError(err)}`);
    return { ok: false, error: describeError(err), proposals: [] };
  }
}

/**
 * Drive `autoApplyInfoAnswers.autoApplyProposals` with this process's real seams, and return the
 * proposals still needing a human. All of the reasoning lives in that module; this only supplies the
 * ledger, the current stored values, and the write. Never throws.
 * @param {Array<object>} proposals  the filtered proposals
 * @returns {Promise<Array<object>>} the proposals NOT auto-applied (for the review surface)
 */
async function autoApplyInfoProposals(proposals, confirm) {
  try {
    // Read the stored values ONCE per pass rather than per proposal — it is a full people scan.
    const currentByPerson = currentInfoFieldsByPerson();
    const { remaining } = await autoApplyInfoAnswers.autoApplyProposals({
      proposals,
      currentFields: (personId) => currentByPerson.get(personId) || {},
      fieldSignature: infoHandledSignature.fieldHandledSignature,
      claim: (signature, meta) => appdb.claimAutoApplied(signature, meta),
      release: (signature) => appdb.releaseAutoApplied(signature),
      apply: (o) => applyInfoAnswerAndAcknowledge(o),
      // FINAL AI CONFIRMATION before any automatic thank-you. Fail safe: if no confirmer could be built
      // (shouldn't happen — every provider can at least re-extract), treat every fuzzy field as
      // unconfirmed so it defers to manual review rather than auto-thanking on an unverified value.
      confirm: typeof confirm === 'function' ? confirm : async () => false,
      onDiag: (d) => {
        if (d.event === 'applied') dlog(`[textback] auto-applied fields: [${(d.fields || []).join(', ')}]`);
        else if (d.event === 'failed') dlog(`[textback] auto-apply failed (${d.error}) → left for manual review`);
        else if (d.event === 'deferred' && (d.unconfirmed || []).length) {
          dlog(`[textback] auto-apply: AI did NOT confirm [${d.unconfirmed.join(', ')}] → left for manual review (no thank-you)`);
        } else if (d.event === 'skipped' && d.reason === 'already-applied') {
          dlog('[textback] auto-apply: already applied/undone for this request → skipping');
        }
      },
    });
    return remaining;
  } catch (err) {
    // A failure here must not lose the answers: fall back to the review surface with everything.
    console.log(`[textback] auto-apply error: ${describeError(err)}`);
    return Array.isArray(proposals) ? proposals : [];
  }
}

// USER-INITIATED sweep (Assistant view open / after a Discover run). Runs the automatic-request pass on
// the same cadence it always has — a user opening the Assistant is as good a moment as any — and then
// the reply sweep. The background scheduler funnels through the SAME two calls (runAutoAssistantPass).
ipcMain.handle('info-textback-sweep', async (_event, opts = {}) => {
  await requestAutoInfoForNewContacts();
  return runInfoTextbackSweep(opts);
});

/**
 * ONE background pass: send any automatic requests that are due, then sweep for replies to requests
 * already out. Both halves, in that order, so the full round trip (ask → they reply → the answer is
 * applied → the acknowledgement goes out) completes on its own rather than only the outbound half.
 *
 * Never throws: each half already contains its own failures, and the scheduler treats a throw as a
 * logged no-op rather than a reason to stop.
 */
async function runAutoAssistantPass(reason) {
  dlog(`[auto-sched] pass START (${reason})`);
  await requestAutoInfoForNewContacts();
  await runInfoTextbackSweep({ trigger: `auto:${reason}` });
  dlog(`[auto-sched] pass END (${reason})`);
}

// vCARD SWEEP ("Share My Info"): scan chat.db for shared contact-card attachments a FRIEND sent, parse
// them, and push the CHANGED fields into the SAME app-view review surface as text-back (toast → friend
// card). A vCard is STRUCTURED, so this path needs NO LLM — it is gated ONLY on FDA (chat.db) + the
// master switch, NOT on `caps.llm`. The friend roster (handles + currently-stored values) comes from
// the desktop appdb mirror; the parse/match/diff is the pure `vcardSweep`. Never throws.
ipcMain.handle('info-vcard-sweep', async (_event, opts = {}) => {
  const trigger = opts && typeof opts.trigger === 'string' && opts.trigger ? opts.trigger : 'unknown';
  dlog(`[vcard] sweep invoked (trigger=${trigger})`);
  try {
    if (!probeFullDiskAccess().granted) {
      dlog('[vcard] gate: FDA not granted for this binary → abort (grant Full Disk Access to Electron)');
      return { ok: false, reason: 'fda-missing', proposals: [] };
    }
    if (appdb.getSetting(ASSISTANT_TEXTBACK_ENABLED_KEY) === 'false') {
      dlog('[vcard] gate: master switch OFF (assistant_textback_enabled=false) → abort');
      return { ok: false, reason: 'disabled', proposals: [] };
    }
    // Resolve senders + diff against stored values entirely from the desktop DB mirror (no LLM, no
    // app-view round trip): match a card's sender handle to a friend and only propose changed fields.
    const people = appdb.listPeopleForVcardMatch();
    dlog(`[vcard] roster (people with handles): ${people.length}`);
    if (!people.length) return { ok: true, proposals: [] };

    const cards = vcardSweep.scanVcardAttachments({ sinceMs: Date.now() - TEXT_BACK_WINDOW_MS });
    dlog(`[vcard] inbound vcard attachments scanned in ${TEXT_BACK_WINDOW_MS / 86400000}d window: ${cards.length}`);
    const proposals = vcardSweep.buildVcardProposals({
      cards,
      people,
      onDiag: (d) => {
        if (d.event === 'skip') dlog(`[vcard] skip (cards=${d.cards} people=${d.people})`);
        else if (d.event === 'resolved') {
          dlog(
            `[vcard] cards attributed to a known person: ${d.matchedSenders}/${d.cards}` +
              ` (${d.unattributed} dropped as unattributable — a shared card whose subject isn't a known friend)`,
          );
        }
        else if (d.event === 'proposals') dlog(`[vcard] proposals with changed fields: ${d.count}`);
      },
    });

    // Same source-of-truth filter as the text-back path (no-op + handled/dismissed + cross-token
    // de-dup). vCard already proposes only changed fields, but this also drops anything the user already
    // accepted/dismissed and collapses duplicates, keeping the app card and chrome list in lockstep.
    const filtered = prepareReviewProposals(proposals, opts);

    // Deliver token-less suggestions to the app-view review surface (identical shape to text-back, minus
    // the token — Accept applies them via the person-scoped repository seam).
    await pushInfoSuggestionsToApp(filtered);
    dlog(`[vcard] proposals pushed to app view: ${filtered.length} (of ${proposals.length} swept)`);

    // A shared card's PHOTO is not a reviewable text field — auto-pick it up FILL-EMPTY through the
    // same person-scoped apply+stamp seam. The app writes it only when the friend has no avatar yet
    // (never clobbering one) and stamps info_updated_at, so a spontaneously-shared card surfaces the
    // friend in "New and Updated". No-op when already set → re-sweeps don't re-stamp.
    let photoFillsApplied = 0;
    try {
      const photoFills = vcardSweep.buildVcardPhotoFills({ cards, people });
      for (const fill of photoFills) {
        const res = await mcpWriteBridge.forwardWrite('applyInfoAnswerToPerson', {
          personId: fill.personId,
          answers: { photo: fill.photo },
        });
        if (res && res.ok && res.applied) {
          photoFillsApplied += 1;
          // A friend shared a card and we filled their (empty) avatar → surface them as an updated friend.
          broadcastInfoUpdateApplied({ personId: fill.personId, fields: ['photo'] });
        }
      }
      if (photoFills.length) {
        dlog(`[vcard] photo fills: ${photoFillsApplied} applied (of ${photoFills.length} candidate card(s))`);
      }
    } catch (err) {
      console.log(`[vcard] photo fill error: ${describeError(err)}`);
    }
    return { ok: true, proposals: filtered };
  } catch (err) {
    // Genuine error logging — NOT gated behind DUNBAR_DEBUG (only fires on an actual exception).
    console.log(`[vcard] sweep error: ${describeError(err)}`);
    return { ok: false, error: describeError(err), proposals: [] };
  }
});

// Apply ONE reviewed info-suggestion proposal (the D3 one-tap accept) through the SAME repository seam
// as the website poll. A proposal carries BOTH a token and a personId; we branch on which seam it
// belongs to:
//   - TOKEN present  → request-linked poll → forwardWrite('applyInfoAnswer', { token, answers }).
//   - else PERSON id → token-less (shared vCard / free-text reply, no request row) → the person-scoped
//     seam forwardWrite('applyInfoAnswerToPerson', { personId, answers }).
//   - BOTH absent    → genuine error ('missing token'): nothing identifies where to apply the answer.
// Never throws — transport/apply failures come back as { ok:false, error }.
ipcMain.handle('info-textback-apply', async (_event, payload = {}) => {
  try {
    const token = payload && typeof payload.token === 'string' ? payload.token : '';
    const personId = payload && typeof payload.personId === 'string' ? payload.personId : '';
    const answers = payload && payload.answers && typeof payload.answers === 'object' ? payload.answers : {};
    const replyHandle = payload && typeof payload.replyHandle === 'string' ? payload.replyHandle : '';
    if (token) return applyInfoAnswerAndAcknowledge({ token, personId, answers, replyHandle });
    if (personId) {
      const res = await mcpWriteBridge.forwardWrite('applyInfoAnswerToPerson', { personId, answers });
      if (res && res.ok) broadcastInfoUpdateApplied({ personId, fields: Object.keys(answers) });
      // NO acknowledgement on this branch by design: a token-less apply is a shared vCard or a
      // free-text reply with NO request row behind it, so there is no ask of ours for the friend to
      // have answered. Thanking them for "updating their information with Ryan" would be a response to
      // a message they never sent us in reply to anything.
      return res;
    }
    return { ok: false, error: 'missing token' };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
});

/**
 * The TOKEN apply, plus everything that must follow a successful one: notify the "Recently updated"
 * surface, then send the closing acknowledgement.
 *
 * The single seam for BOTH callers — the manual Accept (`info-textback-apply`) and the automatic apply in
 * the sweep — so the thank-you cannot behave differently depending on which one wrote the field, and so
 * there is exactly one place where "the write succeeded" is decided. Never throws.
 *
 * @param {{token:string, personId?:string, answers:object, replyHandle?:string}} o
 * @returns {Promise<{ok:boolean, [k:string]:any}>} the apply result, unchanged
 */
async function applyInfoAnswerAndAcknowledge({ token, personId, answers, replyHandle } = {}) {
  const res = await mcpWriteBridge.forwardWrite('applyInfoAnswer', { token, answers });
  if (res && res.ok) {
    broadcastInfoUpdateApplied({ personId, fields: Object.keys(answers || {}) });
    // Only NOW — after the real repository seam confirmed the write — may we tell the friend their
    // information was updated. Awaited so a send failure is logged in order, but its result never
    // affects the apply's own answer to the caller: the save DID succeed either way.
    await maybeAcknowledgeInfoAnswer({
      token,
      personId,
      appliedFields: Object.keys(answers || {}),
      replyHandle,
    });
  }
  return res;
}

// ── Closing acknowledgement ("◎ Thank you Brian. I've updated your information with Ryan.") ───────
// Sent after — and ONLY after — a friend's reply to an Assistant Request has actually been stored.
// Every guard here is defending one of two promises: never claim an update that didn't happen, and
// never send a friend more than one of these.

/**
 * Backstop ceiling on acknowledgements per rolling day.
 *
 * Higher than the automatic-request cap on purpose, and for a different reason. An acknowledgement is
 * a REPLY to someone who just chose to engage, and it is already hard-bounded to one per request by
 * the outbox claim, so it cannot fan out the way an unsolicited request can. This cap is not the
 * primary control — it is a backstop against a pathological state (a corrupted or wiped ledger) so
 * even then the damage is bounded to a handful of notes rather than one per historical request.
 */
const ACK_MAX_PER_DAY = 10;

/**
 * Send the closing acknowledgement for a just-applied answer, if every safety condition holds.
 *
 * Ordered so the cheapest and most important checks come first; each `return` is a decision NOT to
 * send, which is always the safe outcome. Never throws.
 *
 * @param {{token:string, personId?:string, appliedFields:string[], replyHandle?:string}} o
 * @returns {Promise<{sent:boolean, reason?:string}>}
 */
async function maybeAcknowledgeInfoAnswer({ token, personId, appliedFields, replyHandle } = {}) {
  try {
    // (1) TRUTHFULNESS. No token means no request of ours; no applied field means nothing was stored,
    // so there is no update to announce. This is the guard that answers the "reply of '2' matched to
    // an unrelated message" case: if the plausibility check rejected everything, nothing reaches here
    // and the friend correctly hears nothing.
    if (!token) return { sent: false, reason: 'no-token' };
    const applied = Array.isArray(appliedFields) ? appliedFields.filter((f) => typeof f === 'string' && f) : [];
    if (!applied.length) return { sent: false, reason: 'nothing-applied' };

    // (2) The shared on/off gate — a user who turned automatic requests off sends nothing automatic.
    const gate = await resolveAutoOutboundActive();
    if (!gate.active) return { sent: false, reason: gate.reason || 'inactive' };

    // (3) Backstop rate cap.
    const since = Date.now() - autoInfoRequest.DAY_MS;
    if (appdb.countAutoOutboxSince('ack', since) >= ACK_MAX_PER_DAY) {
      dlog('[ack] rate cap reached for this rolling day → not sending');
      return { sent: false, reason: 'rate-capped' };
    }

    // (4) Resolve WHERE to reply. The handle the friend actually replied FROM is preferred, so the
    // thank-you lands in the same thread as the exchange; their stored primary is the fallback.
    let handle = String(replyHandle || '').trim();
    if (!handle) {
      const person = appdb
        .listPeopleForAutoRequest()
        .find((p) => p.personId === personId);
      handle = (person && (person.phone || person.email)) || '';
    }
    if (!handle) return { sent: false, reason: 'no-handle' };

    // (5) EXACTLY ONCE, keyed by the request token and claimed BEFORE the send. A repeated sweep, a
    // relaunch, or a phone sync all re-enter this function with the same token and lose the claim. The
    // ledger survives hydrate (see appdb SELF_UPDATE_LOCAL_TABLES), which is what makes the sync case
    // safe rather than merely unlikely.
    if (!appdb.claimAutoOutbox('ack', token, { personId, sentAt: Date.now() })) {
      dlog('[ack] already acknowledged this request → not sending again');
      return { sent: false, reason: 'already-acknowledged' };
    }

    const body = infoAckMessage.buildInfoAckMessage({
      name: personId ? appdb.getContactName(personId) : '',
      ownerName: appdb.getUserProfile().displayName,
      appliedFields: applied,
    });
    // Defence in depth: the builder returns null when there is nothing honest to say. If that ever
    // happens after check (1), hand the claim back rather than burning it.
    if (!body) {
      appdb.releaseAutoOutbox('ack', token);
      return { sent: false, reason: 'nothing-to-say' };
    }

    // Route to the handle/service the live conversation is actually on — the SAME resolver the manual
    // compose bar uses (resolveComposeTarget → lib/outboundTarget). Without this the ack sent with the
    // raw handle and NO service, so Messages tried iMessage-first: on a TEXT-ONLY (SMS) thread — a
    // green-bubble conversation like Harry's — that put out a blue iMessage that silently went "Not
    // Delivered". Falls back to the given handle + default service when nothing resolves (no FDA / no
    // chat.db history), so it only ever narrows to a better target, never blocks the ack.
    const { handle: ackHandle, service } = resolveComposeTarget(handle);
    const res = await messagesSend.sendMessage({ handle: ackHandle, body, service });
    if (!res || res.ok !== true) {
      // A transient Messages/Automation failure must not permanently consume the one-shot.
      appdb.releaseAutoOutbox('ack', token);
      dlog(`[ack] send failed (${(res && res.code) || 'unknown'}) → claim released for a later retry`);
      return { sent: false, reason: (res && res.code) || 'send-failed' };
    }
    dlog(`[ack] acknowledgement sent via ${res.via} for one request (${applied.length} field(s) applied)`);
    return { sent: true };
  } catch (err) {
    console.warn(`[ack] acknowledgement skipped: ${describeError(err)}`);
    return { sent: false, reason: 'error' };
  }
}

// ── Automatic info requests for NEW contacts ──────────────────────────────────────────────────────
/**
 * Ask newly-arrived friends for their details automatically, if the feature is active and anyone
 * clears every safety brake. Runs on the EXISTING sweep cadence (no new timer), mirroring how the
 * text-back review is driven.
 *
 * All of the "who is eligible" reasoning — watermark, settle delay, bulk-import suppression, rate cap —
 * lives in the pure `lib/autoInfoRequest.js` so it is unit-testable without a DB or a clock. This
 * function is only the driver: resolve state, persist the watermark, claim, send, log.
 *
 * The SEND is delegated to the app view (`createInfoRequest`), which owns the server-side token mint —
 * see the hook's comment in lib/mcpWriteBridge.js. Until the app installs that hook the bridge resolves
 * `{ ok:false }` and this FAILS CLOSED: the claim is released and nothing is sent.
 *
 * Never throws.
 * @returns {Promise<{sent:number, reason?:string}>}
 */
async function requestAutoInfoForNewContacts() {
  // SECOND single-flight latch, inside the pass rather than in the scheduler. The scheduler guards its
  // own passes against each other, but a user-initiated sweep can land in the middle of a scheduled one
  // — this makes overlap impossible whatever the caller. The outbox claim would already stop a double
  // SEND; this stops the wasted provider probe and the confusing interleaved logs too.
  if (autoRequestPassInFlight) {
    dlog('[auto-request] a pass is already running → skipping this one');
    return { sent: 0, reason: 'in-flight' };
  }
  autoRequestPassInFlight = true;
  try {
    const gate = await resolveAutoOutboundActive();
    if (!gate.active) {
      // While the feature is OFF, forget any activation watermark so that when the user opts IN it
      // re-mints at THAT moment. A watermark minted during the old default-ON era would otherwise
      // make everyone added since then eligible the instant the switch is flipped — the exact
      // "enable stampede" the opt-in model exists to prevent (and a broken promise vs. the New
      // Friends card's "only new people you add from now on"). Clearing while off is safe: off sends
      // nothing, and resolveWatermark treats the empty value as "mint fresh" on the next active pass.
      if (gate.reason === 'user-off' && appdb.getSetting(autoInfoRequest.AUTO_REQUEST_WATERMARK_KEY)) {
        appdb.setSetting(autoInfoRequest.AUTO_REQUEST_WATERMARK_KEY, '');
        dlog('[auto-request] feature off → cleared activation watermark; it re-mints on opt-in');
      }
      dlog(`[auto-request] inactive (${gate.reason}) → nothing to do`);
      return { sent: 0, reason: gate.reason || 'inactive' };
    }

    const now = Date.now();
    // The WATERMARK. Established the first time the feature is seen active and never moved. It is
    // persisted BEFORE any selection so a crash here cannot let a later launch mint a newer watermark
    // and thereby make the people who arrived in between eligible.
    const { watermarkMs, established } = autoInfoRequest.resolveWatermark({
      stored: appdb.getSetting(autoInfoRequest.AUTO_REQUEST_WATERMARK_KEY),
      now,
    });
    if (established) {
      appdb.setSetting(autoInfoRequest.AUTO_REQUEST_WATERMARK_KEY, String(watermarkMs));
      dlog(
        '[auto-request] activation watermark established — every contact already on file is ' +
          'permanently ineligible; only people who arrive from now on can be asked',
      );
    }

    const people = appdb.listPeopleForAutoRequest();
    const { targets, skipped } = autoInfoRequest.selectAutoRequestTargets({
      people,
      watermarkMs,
      now,
      alreadyRequested: appdb.listAutoOutboxRefs('request'),
      sentInLastDay: appdb.countAutoOutboxSince('request', now - autoInfoRequest.DAY_MS),
      // Scope to the New Friends intake circle only — never auto-text established `network`
      // contacts (or business/bot handles a Messages scan surfaced there).
      intakeCircleKey: autoInfoRequest.INTAKE_CIRCLE_KEY,
    });

    // NON-PII: reason CODES and counts only, never names or handles.
    if (skipped.length) {
      const tally = new Map();
      for (const s of skipped) tally.set(s.reason, (tally.get(s.reason) || 0) + 1);
      dlog(
        `[auto-request] candidates=${people.length} eligible=${targets.length} skipped: ` +
          [...tally].map(([reason, n]) => `${reason}=${n}`).join(' '),
      );
    }
    if (!targets.length) return { sent: 0, reason: 'no-targets' };

    let sent = 0;
    for (const target of targets) {
      // Claim before sending — same ordering and rationale as the acknowledgement.
      if (!appdb.claimAutoOutbox('request', target.personId, { personId: target.personId, sentAt: Date.now() })) {
        continue;
      }
      let res = null;
      try {
        res = await mcpWriteBridge.forwardWrite('createInfoRequest', {
          personId: target.personId,
          fields: AUTO_REQUEST_FIELDS,
          source: 'auto',
        });
      } catch (err) {
        res = { ok: false, error: describeError(err) };
      }
      if (!res || res.ok !== true) {
        // FAIL CLOSED, and hand the claim back so the person is still reachable once the cause clears.
        appdb.releaseAutoOutbox('request', target.personId);
        const why = (res && res.error) || 'unknown';
        // An embedded bundle without the app-side mint hook fails this way on EVERY pass, and the
        // backstop timer would turn that into a log entry every 30 minutes for the life of the install.
        // Report it once, loudly enough to be actionable, then stay quiet.
        if (/unavailable|not a function|out of date|undefined/i.test(why)) {
          if (!warnedMissingMintHook) {
            warnedMissingMintHook = true;
            console.warn(
              '[auto-request] the embedded app bundle does not provide __dunbarCreateInfoRequest — ' +
                'automatic requests stay OFF until the bundle is rebuilt. Nothing was sent.',
            );
          }
        } else {
          dlog(`[auto-request] send failed (${why}) → claim released, nothing sent`);
        }
        // Whatever the cause, it fails identically for every target this pass — stop rather than
        // retrying in a loop. The next scheduled pass tries again from a clean state.
        break;
      }
      sent += 1;
    }
    if (sent) dlog(`[auto-request] automatic requests sent this pass: ${sent}`);
    return { sent };
  } catch (err) {
    console.warn(`[auto-request] pass skipped: ${describeError(err)}`);
    return { sent: 0, reason: 'error' };
  } finally {
    autoRequestPassInFlight = false;
  }
}

/**
 * Broadcast a just-applied info update to the CHROME renderer (`info-update-applied`) so it repaints the
 * DB-backed "Recently updated" section after ANY main-mediated apply path — the review-row accept (via
 * `info-textback-apply`), the vCard photo auto-fill, or an undo/revert — since each stamps
 * `people.info_updated_at`. Carries only identity + which field KEYS changed + a timestamp (never the
 * values); the payload is advisory (the chrome re-reads the DB mirror), so it stays PII-light.
 * Best-effort.
 */
function broadcastInfoUpdateApplied({ personId, fields } = {}) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const keys = Array.isArray(fields) ? fields.filter((f) => typeof f === 'string' && f) : [];
    if (!personId && !keys.length) return;
    let name = '';
    try {
      name = (personId && appdb.getContactName(personId)) || '';
    } catch {
      name = '';
    }
    mainWindow.webContents.send('info-update-applied', {
      personId: personId || null,
      name: name || '',
      fields: keys,
      ts: Date.now(),
    });
  } catch (err) {
    console.warn(`[info] applied broadcast failed: ${describeError(err)}`);
  }
}

/** Push a job snapshot to the renderer as an `assistant-progress` event (mirrors pushSyncProgress). */
function pushAssistantProgress(snapshot) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('assistant-progress', snapshot);
  } catch (err) {
    console.warn(`[assistant] progress dispatch failed: ${describeError(err)}`);
  }
}

// Start the background job with the currently-selected provider + persisted review mode, bounded by
// the requested scope (falling back to the persisted/default 2-year window). Returns the run's OWN
// answer to "did it start?" — { ok:true, started:true, state } once the model pass is underway (the
// long scan/extract then continues in the background, streaming `assistant-progress`), or the run's
// { ok:false, error } when it refuses. The refusal must reach the renderer: a start that silently
// does nothing is indistinguishable from a broken Assistant.
ipcMain.handle('assistant-discover', async (_event, opts = {}) => {
  if (!assistant) return { ok: false, error: 'assistant not ready' };
  const providerId = appdb.getSetting(ASSISTANT_PROVIDER_KEY) || modelProviders.DEFAULT_PROVIDER_ID;
  const reviewMode = appdb.getSetting(ASSISTANT_REVIEW_MODE_KEY) === 'auto' ? 'auto' : 'review';
  const scope = (opts && opts.scope) || appdb.getSetting(ASSISTANT_SCAN_SCOPE_KEY) || assistantJob.DEFAULT_SCOPE;
  const config = buildProviderConfig(providerId);

  // Same predicate the job's own guard uses, so this pre-check can't admit a state start() refuses.
  const refused = assistantJob.startRefusal(assistant.getState().state);
  if (refused) return refused;

  const result = await assistant.startDetached({ provider: providerId, config, scope, reviewMode });
  if (result && result.ok === false) console.error(`[assistant] discover refused: ${result.error || 'unknown'}`);
  return result;
});

// Click-time re-check for the renderer's Discover button: its enabled-ness comes from the last
// rendered snapshot, which can be stale by the time the click lands. Answers from the SAME predicate
// as the handler above → { ok:true } or { ok:false, error, state }.
ipcMain.handle('assistant-can-discover', async () => {
  if (!assistant) return { ok: false, error: 'assistant not ready' };
  const refused = assistantJob.startRefusal(assistant.getState().state);
  if (refused) return refused;
  // The household rides along on the ALLOWED answer only: this is the one moment the chrome needs it
  // (to decide whether to ask the pre-scan household question) and the one call that already happens
  // exactly once per Discover click. Best-effort — an unreadable household just means we don't ask.
  let household = { names: [], hasSelfPerson: false };
  try { household = assistant.household(); } catch { /* leave the prompt unasked */ }
  return { ok: true, state: assistant.getState().state, household };
});

// Return the job's current serializable snapshot (state + counts + staged results) so the renderer
// can rehydrate progress or the review list on (re)opening the Assistant view.
ipcMain.handle('assistant-job-state', async () => (assistant ? assistant.getState() : { state: 'idle', contacts: [] }));

// Resolve a MATCHED review contact's avatar to a CSP-safe data: URI at RENDER time, by person id.
// The review list can be a rehydrated checkpoint staged BEFORE avatars were threaded (photoUri:null
// baked in), so the renderer fills the avatar live from the current DB. Returns { photoUri } (data:
// URI or null). data:-only keeps it within the chrome CSP (img-src 'self' data:).
ipcMain.handle('get-contact-photo', async (_event, personId) => ({ photoUri: appdb.getContactPhoto(personId) }));

// The friend's stored display name for the "Suggested updates" review rows/toast (the proposal shape
// only carries personId + handle). Best-effort → { name:'' } when unknown.
ipcMain.handle('get-contact-name', async (_event, personId) => ({ name: appdb.getContactName(personId) }));

// Assistant "Recently updated": every VISIBLE friend whose info was updated by a completed friend-update
// (info_updated_at stamped by the app's applyInfoRequestAnswer), most-recently-updated first. The pure
// renderer selector applies the recency window + cap; this is a thin, read-only mirror read →
// { people:[{ personId, name, infoUpdatedAt, photoUri? }] }.
// `undo` carries the still-revertable AUTO-applied writes for each person (one entry per field), so the
// row can offer a real Undo rather than only a dismiss. A person who was updated by a human accept, or
// whose auto-apply has already been undone, simply has no entry and gets the ✕ alone.
ipcMain.handle('list-recently-updated', async () => {
  const people = appdb.listRecentlyUpdatedPeople();
  const undoByPerson = new Map();
  for (const entry of appdb.listUndoableAutoApplied()) {
    if (!undoByPerson.has(entry.personId)) undoByPerson.set(entry.personId, []);
    undoByPerson.get(entry.personId).push({ signature: entry.signature, field: entry.field });
  }
  return {
    people: people.map((p) => {
      const undo = undoByPerson.get(p.personId);
      return undo && undo.length ? { ...p, undo } : p;
    }),
  };
});

// Intake→existing MERGE suggestions for the Assistant "Recently updated" surface: a "New Friends"
// contact that duplicates an existing saved one (same phone/email, same name, or one-typo name). Pure
// detection in appdb.listMergeSuggestions (lib/mergeSuggestions.js). Read-only; [] on any failure.
ipcMain.handle('list-merge-suggestions', async () => {
  try {
    return { suggestions: appdb.listMergeSuggestions() };
  } catch (err) {
    dlog(`[merge] list suggestions failed: ${String(err)}`);
    return { suggestions: [] };
  }
});

// ACCEPT a merge suggestion: fold the intake contact into the existing one via the app's proven
// `mergePeopleWithUndo` (routed through the write bridge — main never mutates the app DB directly).
// input = { ids: [matchId, intakeId] }; mergeRank keeps the existing (stronger) row as survivor.
ipcMain.handle('merge-people', async (_event, payload = {}) => {
  const ids = Array.isArray(payload && payload.ids) ? payload.ids.filter(Boolean) : [];
  if (ids.length < 2) return { ok: false, error: 'need two distinct people to merge' };
  return mcpWriteBridge.forwardWrite('mergePeople', { ids });
});

// UNDO one auto-applied update: revert every field written for that person under the given signatures.
// Deliberately does NOT touch the request or the acknowledgement. The ack's outbox claim stays held, so
// the friend is never thanked twice and never told we un-saved something; and nothing here creates a
// request, so an undo cannot start a fresh round of messages. The ledger row is stamped undone, which
// also stops the next sweep re-applying the value the user just took back.
ipcMain.handle('info-undo-auto-applied', async (_event, payload = {}) => {
  const signatures = Array.isArray(payload && payload.signatures) ? payload.signatures : [];
  if (!signatures.length) return { ok: false, error: 'no signatures' };
  const reverted = [];
  const failed = [];
  for (const signature of signatures) {
    const res = appdb.revertAutoApplied(signature);
    if (res && res.ok) reverted.push(res.field);
    else failed.push({ signature, reason: (res && res.reason) || 'error' });
  }
  if (reverted.length) {
    // Repaint the same surfaces the apply notified, so the friend card and the "Recently updated"
    // section reflect the reverted values without a relaunch.
    broadcastInfoUpdateApplied({ personId: (payload && payload.personId) || '', fields: reverted });
    dlog(`[textback] undo: reverted ${reverted.length} auto-applied field(s)`);
  }
  return { ok: reverted.length > 0, reverted, failed };
});

// Type-ahead behind the Assistant review row's friend picker: rank this device's VISIBLE people
// against `query` and return ONLY the capped, ordered slice → { people:[{ personId, name, photoUri }] }.
// Matching + ordering live in the pure lib/personSearch (a port of the app's personMatchesQuery +
// rankBirthdayMatches), and the ranking runs HERE so a multi-thousand-person roster never crosses IPC.
// `blocked` is the self-link guard: repository.linkRelationship refuses personId === relatedPersonId,
// so the card's own person comes back MARKED rather than missing. Avatars are resolved only for the
// handful actually shown.
ipcMain.handle('search-people', async (_event, opts = {}) => {
  const query = String((opts && opts.query) || '');
  const blocked = Array.isArray(opts && opts.blocked) ? opts.blocked.filter(Boolean).map(String) : [];
  const limit = Number.isInteger(opts && opts.limit) ? opts.limit : personSearch.MAX_MATCHES;
  const ranked = personSearch.rankPeople(appdb.listPeopleForSearch(), query, { limit, blocked });
  return {
    people: ranked.map((p) => ({
      personId: p.personId,
      name: p.name,
      blocked: p.blocked,
      photoUri: appdb.getContactPhoto(p.personId) || null,
    })),
  };
});

// Cancel an in-flight scan/extraction → { cancelled }.
ipcMain.handle('assistant-cancel-discover', async () => (assistant ? assistant.cancel() : { cancelled: false }));

// Pause an in-flight extraction (feed loop suspends, helper stays alive) → { paused }. Resume
// continues from where it left off without re-spawning or losing already-found findings → { resumed }.
ipcMain.handle('assistant-pause-discover', async () => (assistant ? assistant.pause() : { paused: false }));
ipcMain.handle('assistant-resume-discover', async () => (assistant ? assistant.resume() : { resumed: false }));

// Apply the user's accepted findings via the WS-C write bridge (serialized through the writeQueue).
// `payload` = { contacts: [{ handle, personId, createAsNew?, newPerson?, acceptedFindingIds,
// replaceFindingIds? }] }. Returns { ok, results:[{ findingId, status }], contacts } so the renderer
// can surface per-item applied/skipped/invalid outcomes.
ipcMain.handle('assistant-apply', async (_event, payload) => (
  assistant ? assistant.apply(payload || { contacts: [] }) : { ok: false, error: 'assistant not ready' }
));

// Persist a per-match rejection (desktop-local, never synced): the reviewer marked this finding "not
// related", so it must never surface again — on the current view, on rehydrate, or on future scans.
// `payload` = { personId, handle, relationship, subjectName }; the stable signature is computed in
// appdb via the shared lib/assistantRejections scheme (matching the assistantJob filter). Returns
// { ok, signature }. Best-effort — a persist hiccup must not crash the reviewer's click.
ipcMain.handle('assistant-reject', async (_event, payload) => appdb.addAssistantRejection(payload || {}));

// Drop all staged results + the userData checkpoint and return to idle (explicit "start over"/clear;
// also the privacy cleanup that removes staged snippets from disk).
ipcMain.handle('assistant-clear-discover', async () => (assistant ? assistant.clear() : { ok: true }));

// Run the Phase-1 pipeline for the enabled sources and start the LAN handoff. Returns the counts +
// the deep link + a QR data URL to render in-window. When the phone fetches the CSV (or the server
// times out) we push a 'handoff-done' event so the UI can reflect it.
// Pick a Meta DYI archive (.zip or an unzipped folder) and parse it now so the UI can show a count
// before syncing. The chosen path is remembered per-platform in `pickedArchives`.
ipcMain.handle('pick-archive', async (_event, platform) => {
  if (!helper.META_PLATFORMS.includes(platform)) return { canceled: true, count: 0 };
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: `Choose your ${platform} data archive`,
    // Allow either the downloaded .zip or an already-unzipped folder.
    properties: ['openFile', 'openDirectory'],
    filters: [{ name: 'Meta archive (.zip or folder)', extensions: ['zip'] }],
  });
  if (picked.canceled || picked.filePaths.length === 0) return { canceled: true, count: 0 };
  const archivePath = picked.filePaths[0];
  const { contacts, format } = await helper.parseArchive(platform, archivePath);
  if (contacts.length === 0) {
    // Keep any previously-good pick; report the empty result so the UI can warn.
    return { canceled: false, count: 0, path: archivePath, empty: true };
  }
  pickedArchives[platform] = archivePath;
  // `format` is 'html' for Meta's default export → the renderer shows a non-blocking "JSON is more
  // reliable" note. JSON picks carry no warning.
  return { canceled: false, count: contacts.length, path: archivePath, format };
});

// LinkedIn import (via the user's own data EXPORT — see lib/linkedinImport.js). Mirrors the Meta
// archive rows: `linkedin-pick` STAGES the chosen `.zip` (or a bare Connections.csv) — validating it
// and returning a light count — and the batched "Import to Dunbar" run then calls `linkedin-import`,
// which imports the STAGED path (no second dialog).
//
// Pick + validate the export now so the UI can show a count and enable its checkbox before syncing.
// The chosen path is remembered in `pickedLinkedin` (in main, so it never leaks into the page).
ipcMain.handle('linkedin-pick', async () => {
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose your LinkedIn data export',
    properties: ['openFile'],
    filters: [{ name: 'LinkedIn export (.zip or Connections.csv)', extensions: ['zip', 'csv'] }],
  });
  if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
  const archivePath = picked.filePaths[0];
  try {
    const archive = linkedinImport.loadArchive(archivePath);
    if (!archive.connectionsText && !archive.messagesText) {
      // Keep any previously-good pick; report the empty result so the UI can warn.
      return { canceled: false, empty: true };
    }
    const connections = linkedinImport.parseConnectionsCsv(archive.connectionsText || '').length;
    pickedLinkedin = archivePath;
    return { canceled: false, connections, hasMessages: Boolean(archive.messagesText) };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
});

// Run the LinkedIn import over the STAGED export (from `linkedin-pick`), as part of the batch:
//   • Part A — CONNECTIONS become contacts through the SAME app-view write bridge friends use
//     (mcpWriteBridge.forwardWrite → __dunbarCreateFriend / __dunbarUpdateFriend), folding
//     role/employer into `tags`, idempotent by a per-connection fingerprint marker in appdb.
//   • Part B — the full MESSAGE history becomes 1:1 INTERACTION touchpoints written straight to appdb
//     with deterministic ids (never storing the message body), batched under the writeQueue mutex.
// Returns a SUMMARY { created, enriched, skippedConnections, interactionsAdded, messagesUnmatched }
// (plus connections/messages totals). Never throws — a parse/read failure comes back as { error }.
// Push a throttled LinkedIn import-progress tick to the renderer so the bottom-right import toast can
// show a live "LinkedIn: importing… X / Y" bar below the Mac-source lines. Best-effort: a
// missing/destroyed sender is a silent no-op (the completed summary drives the final readout). Payload
// is the pure { phase, processed, total, created, enriched, interactionsAdded } shape from
// runLinkedinImport's onProgress.
function pushLinkedinProgress(sender, progress) {
  try {
    if (!sender || sender.isDestroyed()) return;
    sender.send('linkedin-import-progress', progress);
  } catch (err) {
    console.warn(`[linkedin] progress dispatch failed: ${err && err.message ? err.message : String(err)}`);
  }
}

// The IN-FLIGHT LinkedIn import's cancel handle, or null when none is running. Only one import runs at
// a time (it's the batch's LinkedIn step), so a single mutable flag is enough: `linkedin-import-cancel`
// flips `canceled` and the runner's `shouldAbort` probe reads it between connections. The handle is a
// small object (not a bare boolean) so the cancel handler and the running import share the same
// reference across `await` points; it's cleared in `finally` once the run resolves.
let activeLinkedinImport = null;

ipcMain.handle('linkedin-import', async (event) => {
  if (!pickedLinkedin) return { canceled: true };
  const run = { canceled: false };
  activeLinkedinImport = run;
  try {
    const archive = linkedinImport.loadArchive(pickedLinkedin);
    if (!archive.connectionsText && !archive.messagesText) {
      return { error: 'No Connections.csv or messages.csv found in that file. Choose the larger LinkedIn archive.' };
    }
    const summary = await linkedinImport.runLinkedinImport({
      archive,
      appdb,
      // Connection writes go through the SAME app-view bridge friends use (already serialized under
      // the writeQueue mutex — the orchestrator must NOT re-wrap it in runExclusive).
      forwardWrite: (op, input) => mcpWriteBridge.forwardWrite(op, input),
      runExclusive,
      // Forward throttled progress to the renderer so the import toast can show a live LinkedIn bar
      // (mirrors pushSyncProgress / the assistant-progress channel). Best-effort — a dead sender is a
      // silent no-op; the returned summary is the source of truth for the completed readout.
      onProgress: (p) => pushLinkedinProgress(event.sender, p),
      // Cooperative cancel: the runner probes this between connections + before the message pass. Set
      // by the `linkedin-import-cancel` handler below when the user confirms the toast's ✕.
      shouldAbort: () => run.canceled,
      log: (msg) => console.log(msg),
    });
    // The summary already carries `canceled` (true iff the abort probe stopped the loop); don't
    // clobber it — a full run reports canceled:false, an aborted one canceled:true with the partial
    // (already-durable) created/enriched tallies.
    return { ...summary };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  } finally {
    if (activeLinkedinImport === run) activeLinkedinImport = null;
  }
});

// Cancel the IN-FLIGHT LinkedIn import (from the import toast's ✕ confirm). Flips the shared abort flag
// so the running `runLinkedinImport` stops cleanly at its next between-connections checkpoint, leaving
// already-imported people intact. A no-op ({ ok:false }) when no import is running.
ipcMain.handle('linkedin-import-cancel', () => {
  if (activeLinkedinImport) {
    activeLinkedinImport.canceled = true;
    return { ok: true };
  }
  return { ok: false };
});

// ── LinkedIn GEO-SEARCH ("Friends who live in <place>") — Phase 3 desktop half ────────────────────
// STRICTLY USER-INITIATED: these two handlers only ever run behind an explicit rail-button click.
// There is NO background/automatic/batch mode, ONE search runs at a time, page count is capped, and
// navigations are human-scale-throttled inside lib/linkedinGeoScrape. We rely ONLY on the persist:linkedin
// webview SESSION COOKIES (no credential storage), and every failure degrades to "couldn't read results"
// rather than crashing the app. See the ToS/robustness header in lib/linkedinGeoScrape.js.

/**
 * Create (or return the existing) ISOLATED LinkedIn surface — a BrowserWindow on the `persist:linkedin`
 * partition so its session cookies survive across launches without Dunbar storing any credentials.
 * Hidden by default; shown only when the user must sign in or solve a CAPTCHA. Reused across searches.
 */
function ensureLinkedinGeoWindow({ show = false } = {}) {
  if (linkedinGeoWindow && !linkedinGeoWindow.isDestroyed()) {
    if (show && !linkedinGeoWindow.isVisible()) linkedinGeoWindow.show();
    installLinkedinTypeaheadSniffer(linkedinGeoWindow); // idempotent
    return linkedinGeoWindow;
  }
  linkedinGeoWindow = new BrowserWindow({
    width: 1000,
    height: 840,
    show,
    title: 'Sign in to LinkedIn',
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    webPreferences: {
      // Dedicated persistent session (cookies only) — the whole no-credential-storage posture.
      partition: 'persist:linkedin',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  linkedinGeoWindow.on('closed', () => {
    linkedinGeoWindow = null;
    // The session's webRequest listeners are torn down with the window; allow a re-install next time.
    linkedinTypeaheadSnifferInstalled = false;
  });
  // Observe LinkedIn's own typeahead traffic so we can reuse its live queryId (see the sniffer above).
  installLinkedinTypeaheadSniffer(linkedinGeoWindow);
  return linkedinGeoWindow;
}

/** True when a URL is on a linkedin.com origin (so in-page fetch/scrape uses the session cookies). */
function isLinkedinUrl(url) {
  return /^https?:\/\/([a-z0-9-]+\.)*linkedin\.com([/?#]|$)/i.test(String(url || ''));
}

/** Load `url` into `contents` and resolve when it settles (or a short timeout elapses); reject on a main-frame load failure. */
function loadUrlAndWait(contents, url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      contents.removeListener('did-stop-loading', onStop);
      contents.removeListener('did-fail-load', onFail);
      fn(arg);
    };
    const onStop = () => finish(resolve);
    const onFail = (_e, code, desc, _failedUrl, isMainFrame) => {
      // Ignore sub-frame failures + the benign "aborted" that fires on client-side redirects.
      if (!isMainFrame || code === -3) return;
      finish(reject, new Error(`load failed (${code}) ${desc || ''}`.trim()));
    };
    // Never hang the search forever — resolve on timeout and let the scraper read whatever loaded.
    const timer = setTimeout(() => finish(resolve), timeoutMs);
    contents.on('did-stop-loading', onStop);
    contents.on('did-fail-load', onFail);
    contents.loadURL(url).catch((err) => finish(reject, err instanceof Error ? err : new Error(String(err))));
  });
}

/**
 * Best-effort authenticated GET→JSON from INSIDE the LinkedIn page context (so it carries the session
 * cookies + the CSRF token). Used only for typeahead geo-URN resolution; any failure returns null and
 * lib/linkedinGeoScrape falls back to its curated city map. Requires the window to already be on a
 * linkedin.com origin (same-origin fetch); otherwise returns null.
 */
async function linkedinFetchJson(win, url) {
  if (!win || win.isDestroyed()) return null;
  const contents = win.webContents;
  if (!isLinkedinUrl(contents.getURL())) return null;
  // Runs INSIDE the linkedin.com page context, so the browser attaches the session cookies. The
  // csrf-token header MUST equal the JSESSIONID cookie value (Voyager rejects a mismatch) — that is the
  // usual reason a signed-in typeahead 4xx's. `x-li-lang` + the restli version match what the web
  // client sends. We return { status, ok, body } (NOT cookies/headers) so the caller can log the HTTP
  // status behind DUNBAR_DEBUG for diagnosis, then hands the body back to the resolver.
  const script = `(async () => {
    try {
      const m = document.cookie.match(/JSESSIONID="?([^";]+)"?/);
      const res = await fetch(${JSON.stringify(url)}, {
        headers: {
          'csrf-token': m ? m[1] : '',
          'accept': 'application/json',
          'x-restli-protocol-version': '2.0.0',
          'x-li-lang': 'en_US',
        },
        credentials: 'include',
      });
      let body = null;
      try { body = await res.json(); } catch (e) { body = null; }
      return { status: res.status, ok: res.ok, hadCsrf: !!(m && m[1]), body };
    } catch (e) { return { status: 0, ok: false, hadCsrf: false, body: null, error: String((e && e.message) || e) }; }
  })()`;
  try {
    const out = await contents.executeJavaScript(script, true);
    if (!out || typeof out !== 'object') return null;
    // DEBUG-only: status + element count + whether a CSRF token was present. NO cookies, no PII, no
    // response body — just enough to see WHY a live resolve failed (auth vs shape vs empty). Handles
    // BOTH the REST (`body.elements`) and GraphQL (`body.data.<root>.elements`) shapes.
    let elementCount = -1;
    if (out.body && Array.isArray(out.body.elements)) {
      elementCount = out.body.elements.length;
    } else if (out.body && out.body.data && typeof out.body.data === 'object') {
      const nested = Object.values(out.body.data).find(
        (v) => v && typeof v === 'object' && Array.isArray(v.elements),
      );
      if (nested) elementCount = nested.elements.length;
    }
    dlog(
      `[linkedin-geo] typeahead fetch HTTP ${out.status} (csrf ${out.hadCsrf ? 'present' : 'MISSING'}, ` +
        `elements=${elementCount}${out.error ? `, err=${out.error}` : ''})`,
    );
    return out.ok ? out.body : null;
  } catch {
    return null;
  }
}

// The reusable-typeahead GraphQL queryId hash rotates every LinkedIn web release, so we discover it live
// (below) and cache the first hit for the app session — re-scanning the JS bundles on every place would
// be wasteful and slow. Reset implicitly on app restart (module reload).
let cachedLinkedinTypeaheadQueryId = null;
// Guard so the persist:linkedin session gets EXACTLY one typeahead-request sniffer (a second webRequest
// listener for the same event would replace the first; here it's simply idempotent).
let linkedinTypeaheadSnifferInstalled = false;

/**
 * Install a ONE-TIME, observational network sniffer on the persist:linkedin session that watches
 * LinkedIn's OWN Voyager GraphQL traffic and, whenever the UI issues a reusable-typeahead request,
 * captures the live `queryId=voyagerSearchDashReusableTypeahead.<hash>` straight out of the request URL.
 * This is how `linkedinDiscoverQueryId` gets a REAL, current queryId without guessing: driving the
 * Locations-filter UI (below) makes LinkedIn fire this exact request, and we observe the hash. Uses
 * `onSendHeaders` (informational — no callback, does not block/cancel the request). Best-effort: any
 * failure is swallowed and simply leaves the cache untouched (bundle-scan discovery still runs).
 */
function installLinkedinTypeaheadSniffer(win) {
  if (linkedinTypeaheadSnifferInstalled || !win || win.isDestroyed()) return;
  try {
    const ses = win.webContents.session;
    ses.webRequest.onSendHeaders(
      { urls: ['https://*.linkedin.com/voyager/api/graphql*'] },
      (details) => {
        try {
          const m = String(details.url || '').match(
            /queryId=(voyagerSearchDashReusableTypeahead\.[A-Za-z0-9_-]{4,})/,
          );
          if (m && m[1] !== cachedLinkedinTypeaheadQueryId) {
            cachedLinkedinTypeaheadQueryId = m[1];
            dlog(`[linkedin-geo] sniffed live typeahead queryId → ${m[1]}`);
          }
        } catch {
          /* best-effort — never let a request-observer throw into the network stack */
        }
      },
    );
    linkedinTypeaheadSnifferInstalled = true;
  } catch (err) {
    dlog(`[linkedin-geo] typeahead sniffer install failed — ${err && err.message ? err.message : String(err)}`);
  }
}

/**
 * Best-effort LIVE discovery of LinkedIn's CURRENT reusable-typeahead GraphQL queryId
 * (`voyagerSearchDashReusableTypeahead.<hash>`, hash rotates per web release — never hardcode it). Runs
 * INSIDE the signed-in linkedin.com page context and scans, cheapest-first: (1) the loaded document
 * markup/inline scripts, then (2) a bounded set of same-origin JS bundles most likely to carry the
 * token. Returns the full queryId string, or null on ANY failure (caller falls back to the REST
 * typeahead, then the curated map). Requires the window to be on a linkedin.com origin. Result is cached
 * for the session. Mirrors linkedinFetchJson's "returns null on any failure" contract.
 */
async function linkedinDiscoverQueryId(win) {
  if (cachedLinkedinTypeaheadQueryId) return cachedLinkedinTypeaheadQueryId;
  if (!win || win.isDestroyed()) return null;
  const contents = win.webContents;
  if (!isLinkedinUrl(contents.getURL())) return null;
  // NB: the regex is authored as a STRING here (doubled backslashes) because it's injected into the
  // page as source and evaluated there — not compiled in this Node process.
  const script = `(async () => {
    try {
      const RE = /voyagerSearchDashReusableTypeahead\\.[A-Za-z0-9_-]{4,}/;
      const inDoc = ((document.documentElement && document.documentElement.outerHTML) || '').match(RE);
      if (inDoc) return inDoc[0];
      const scripts = performance.getEntriesByType('resource')
        .map((e) => e.name)
        .filter((u) => /\\.js(\\?|$)/i.test(u));
      // Prefer bundles whose name hints at search/typeahead/voyager, then the app/framework chunks.
      const ranked = scripts
        .map((u) => ({ u, score: /search|typeahead|voyager/i.test(u) ? 0 : (/main|framework|app|chunk/i.test(u) ? 1 : 2) }))
        .sort((a, b) => a.score - b.score)
        .map((x) => x.u)
        .slice(0, 16);
      for (const u of ranked) {
        try {
          const res = await fetch(u, { credentials: 'omit' });
          if (!res.ok) continue;
          const text = await res.text();
          const m = text.match(RE);
          if (m) return m[0];
        } catch (e) { /* try the next bundle */ }
      }
      return null;
    } catch (e) { return null; }
  })()`;
  try {
    const out = await contents.executeJavaScript(script, true);
    const id =
      typeof out === 'string' && out.startsWith('voyagerSearchDashReusableTypeahead.') ? out : null;
    dlog(`[linkedin-geo] queryId discovery → ${id || 'none'}`);
    if (id) cachedLinkedinTypeaheadQueryId = id;
    return id;
  } catch {
    return null;
  }
}

/** Small awaitable delay used by the results-render poll below. */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * PREFERRED, GENERAL geo resolution: drive LinkedIn's OWN people-search Locations filter in the
 * (authenticated, hidden) window and read the ground-truth `geoUrn` out of the resulting page URL. This
 * needs NO private API and resolves ARBITRARY cities: it opens the people-search page, opens the
 * "Locations" filter, types `place` into the combobox, waits for the suggestion listbox, clicks the
 * best normalized-name match, applies, then waits for the URL to carry a `geoUrn` — which we parse with
 * the pure `parseGeoUrnFromResultsUrl`. Typing into the combobox ALSO makes LinkedIn fire its typeahead
 * GraphQL request, which the sniffer above captures (so even a UI miss primes the queryId fallback).
 *
 * Thin Electron I/O wrapper: ALL selection/normalization/URL-parsing logic is the pure, unit-tested
 * `geoNameKey` / `pickBestGeoSuggestion` / `parseGeoUrnFromResultsUrl` (the in-page picker mirrors the
 * same normalization inline because it runs in the page context). Returns the numeric geo id, or null on
 * ANY timeout / missing UI / auth wall (caller then falls through to the typeahead + curated chain).
 */
async function resolveGeoViaLocationsFilter(win, place) {
  if (!win || win.isDestroyed()) return null;
  const contents = win.webContents;
  const kw = String(place || '').trim();
  if (!kw) return null;
  // Load a neutral people-search page so the Locations filter UI is present, then bail on an auth wall.
  try {
    await loadUrlAndWait(contents, 'https://www.linkedin.com/search/results/people/');
  } catch {
    // A load hiccup isn't fatal — the in-page driver waits for the filter UI regardless.
  }
  if (!isLinkedinUrl(contents.getURL()) || linkedinGeoScrape.isLinkedinAuthWallUrl(contents.getURL())) {
    return null;
  }

  // Runs INSIDE the signed-in linkedin.com page. Every step is best-effort with bounded waits and
  // multiple selector fallbacks; it returns the resulting href (or null) — Node parses the geoUrn.
  const script = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { try { const v = fn(); if (v) return v; } catch (e) {} await sleep(150); }
      return null;
    };
    const norm = (s) => (s || '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\\s+/g, ' ');
    const target = norm(${JSON.stringify(kw)});
    const clickByText = (re) => {
      const els = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      const el = els.find((b) => re.test((b.textContent || '').trim()));
      if (el) { el.click(); return true; }
      return false;
    };
    try {
      // 1) Open the Locations filter (inline "Locations" pill; else the "All filters" modal).
      if (!clickByText(/^locations?$/i) && !clickByText(/^all filters$/i)) return null;
      // 2) Find the Locations combobox and type the place.
      const input = await waitFor(() => document.querySelector(
        'input[placeholder*="Add a location" i], input[aria-label*="location" i],' +
        ' input[id*="location" i], input[placeholder*="location" i]'
      ), 5000);
      if (!input) return null;
      input.focus();
      const proto = Object.getPrototypeOf(input);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(input, ${JSON.stringify(kw)}); else input.value = ${JSON.stringify(kw)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      // 3) Wait for the suggestion listbox, then pick the best normalized-name match.
      const opts = await waitFor(() => {
        const list = Array.from(document.querySelectorAll('[role="option"], ul[role="listbox"] li'));
        return list.length ? list : null;
      }, 6000);
      if (!opts) return null;
      const scoreOf = (t) => (t === target ? 4 : (t.split(' ')[0] === target || t.startsWith(target + ' ') ? 3 : (t.includes(target) ? 2 : 0)));
      let pick = opts[0];
      let best = scoreOf(norm(opts[0].textContent));
      for (let i = 1; i < opts.length; i++) { const s = scoreOf(norm(opts[i].textContent)); if (s > best) { best = s; pick = opts[i]; } }
      pick.click();
      await sleep(400);
      // 4) Apply / show results (button label varies across releases).
      clickByText(/^(show results|apply|done)$/i) || clickByText(/show \\d+ results?/i);
      // 5) Wait for the URL to carry the geoUrn the filter produced.
      const href = await waitFor(() => (/geoUrn/i.test(location.href) ? location.href : null), 6000);
      return href || location.href;
    } catch (e) { return null; }
  })()`;

  let href = null;
  try {
    href = await contents.executeJavaScript(script, true);
  } catch {
    href = null;
  }
  // Prefer the href the script observed; also read the live URL as a backup (a client-side route push
  // may have landed after the script returned). Both are parsed by the same pure helper.
  const id =
    linkedinGeoScrape.parseGeoUrnFromResultsUrl(href || '') ||
    linkedinGeoScrape.parseGeoUrnFromResultsUrl(contents.getURL()) ||
    '';
  dlog(`[linkedin-geo] Locations-filter UI "${kw}" → geo ${id || 'none'}`);
  return /^\d{3,}$/.test(id) ? id : null;
}

/**
 * Resolve when the (now-visible) LinkedIn window navigates OFF an auth wall onto a signed-in page —
 * i.e. the user finished signing in / solving the CAPTCHA — or `timeoutMs` elapses, or the user closes
 * the window. Returns true only when we land on a signed-in linkedin.com URL. Listens on the nav events
 * AND polls (LinkedIn's post-login redirect chain is client-side and doesn't always emit did-navigate).
 */
function waitForSignIn(win, timeoutMs = 180000) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(false);
    const contents = win.webContents;
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (!contents.isDestroyed()) {
        contents.removeListener('did-navigate', onNav);
        contents.removeListener('did-navigate-in-page', onNav);
        contents.removeListener('did-stop-loading', onNav);
      }
      if (!win.isDestroyed()) win.removeListener('closed', onClosed);
      resolve(val);
    };
    const check = () => {
      if (win.isDestroyed() || contents.isDestroyed()) return finish(false);
      const cur = contents.getURL();
      if (isLinkedinUrl(cur) && !linkedinGeoScrape.isLinkedinAuthWallUrl(cur)) finish(true);
    };
    const onNav = () => check();
    const onClosed = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    const poll = setInterval(check, 750);
    contents.on('did-navigate', onNav);
    contents.on('did-navigate-in-page', onNav);
    contents.on('did-stop-loading', onNav);
    win.on('closed', onClosed);
    check(); // in case we're already signed in by the time we start waiting
  });
}

/**
 * Reveal the (otherwise headless) LinkedIn window so the user can sign in, wait until they navigate off
 * the auth wall, then HIDE it again and continue headlessly. Flags `state.needsAuth` while the wall is
 * up and clears it on success. Returns true when authentication completed, false on timeout / close.
 */
async function revealForSignIn(win, state) {
  if (!win || win.isDestroyed()) return false;
  if (state) state.needsAuth = true;
  if (!win.isVisible()) win.show();
  win.focus();
  const signedIn = await waitForSignIn(win);
  if (signedIn) {
    if (state) state.needsAuth = false;
    if (!win.isDestroyed() && win.isVisible()) win.hide();
  }
  return signedIn;
}

/**
 * Make sure the isolated window is on a signed-in linkedin.com origin BEFORE the search runs. Loads the
 * feed (a cheap authed page); if a valid persisted session exists the window stays HIDDEN and the user
 * sees nothing. Only an actual auth wall reveals the window for a one-time sign-in (then re-hides it).
 * A non-wall, non-linkedin landing (a transient network hiccup) is treated as inconclusive → proceed
 * headlessly and let the per-page scrape surface a wall if the session is truly missing. Returns
 * `{ ok, needsAuth }`.
 */
async function ensureLinkedinSignedIn(win, state) {
  if (!win || win.isDestroyed()) return { ok: false, needsAuth: false };
  const contents = win.webContents;
  try {
    await loadUrlAndWait(contents, 'https://www.linkedin.com/feed/');
  } catch {
    // A feed-load hiccup isn't fatal — resolution/scrape retry, and a real wall is caught per-page.
  }
  const landed = contents.getURL();
  if (!linkedinGeoScrape.isLinkedinAuthWallUrl(landed)) return { ok: true, needsAuth: false };
  const signedIn = await revealForSignIn(win, state);
  return { ok: signedIn, needsAuth: !signedIn };
}

/**
 * Poll (bounded) for a signal that LinkedIn's client-rendered results have PAINTED before we snapshot
 * the DOM — a profile anchor `a[href*="/in/"]` or a plausible result container. This is the fix for the
 * old "snapshot at did-stop-loading, before React paints" empty-scrape bug. Always resolves (true when
 * a signal appeared, false at the time cap) so the caller can safely snapshot whatever is present.
 */
async function waitForResultsRendered(contents, { timeoutMs = 8000, intervalMs = 250 } = {}) {
  const probe = `(() => { try {
    if (document.querySelector('a[href*="/in/"]')) return true;
    if (document.querySelector('.reusable-search__result-container, .entity-result, [data-chameleon-result-urn], .search-results-container li')) return true;
    return false;
  } catch (e) { return false; } })()`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let ready = false;
    try {
      // eslint-disable-next-line no-await-in-loop
      ready = await contents.executeJavaScript(probe, true);
    } catch {
      ready = false;
    }
    if (ready) return true;
    // eslint-disable-next-line no-await-in-loop
    await delay(intervalMs);
  }
  return false;
}

/** True when the LinkedIn HTML dump is enabled (DUNBAR_LINKEDIN_DUMP truthy, or the DUNBAR_DEBUG flag). */
function isLinkedinDumpEnabled() {
  const v = process.env.DUNBAR_LINKEDIN_DUMP;
  const flagged = typeof v === 'string' && v !== '' && v !== '0' && v.toLowerCase() !== 'false';
  return flagged || isDebugEnabled();
}

/**
 * DEBUG-only: write the captured people-search `outerHTML` to a temp file and log the absolute path, so
 * the user can run the flow signed-in and hand back the REAL markup for selector verification. OFF by
 * default — gated behind DUNBAR_LINKEDIN_DUMP (or DUNBAR_DEBUG). Never throws.
 */
function maybeDumpLinkedinHtml(url, html) {
  if (!html || !isLinkedinDumpEnabled()) return;
  try {
    const file = path.join(os.tmpdir(), `dunbar-linkedin-${Date.now()}.html`);
    fs.writeFileSync(file, html, 'utf8');
    console.log(
      `[linkedin-geo] HTML dump (${html.length} bytes) for ${url} → ${file}`,
    );
  } catch (err) {
    console.warn(`[linkedin-geo] HTML dump failed — ${err && err.message ? err.message : String(err)}`);
  }
}

/**
 * Navigate the isolated (headless) window to `url` and return the fully-rendered page HTML for
 * lib/linkedinGeoScrape to parse. If LinkedIn presents a login / checkpoint / auth-wall mid-run, REVEAL
 * the window so the user can sign in, then re-hide it and re-load the target once authenticated; if the
 * user abandons sign-in, throw so the orchestrator stops this search cleanly. Before snapshotting, POLL
 * for a results signal so we capture the client-rendered React results, not the pre-paint shell.
 */
async function scrapeLinkedinPage(win, url, state) {
  if (!win || win.isDestroyed()) throw new Error('LinkedIn window is not available');
  const contents = win.webContents;
  await loadUrlAndWait(contents, url);
  let landed = contents.getURL();
  if (linkedinGeoScrape.isLinkedinAuthWallUrl(landed)) {
    const signedIn = await revealForSignIn(win, state);
    if (!signedIn) {
      throw new Error('LinkedIn needs sign-in or verification — sign in on the LinkedIn window, then run the search again.');
    }
    // Re-hidden and authenticated — re-load the target search URL headlessly.
    await loadUrlAndWait(contents, url);
    landed = contents.getURL();
    if (linkedinGeoScrape.isLinkedinAuthWallUrl(landed)) {
      throw new Error('LinkedIn still needs sign-in or verification — run the search again once signed in.');
    }
  }
  // Wait for the client-rendered results to paint before we snapshot (bounded; falls through at the cap).
  await waitForResultsRendered(contents);
  const html = await contents.executeJavaScript(
    'document.documentElement ? document.documentElement.outerHTML : ""',
  );
  const out = typeof html === 'string' ? html : '';
  maybeDumpLinkedinHtml(url, out);
  return out;
}

// Ensure the isolated persist:linkedin session is signed in, reusing the ONE hidden window. When a
// valid session already exists the user sees NO window (pure background); only a real auth wall reveals
// a window for a one-time sign-in, which is then re-hidden the moment they land on a signed-in page.
// Blocks until sign-in completes (or the user abandons it) so the app's `authenticated` flag is honest.
ipcMain.handle('linkedin-geo-auth-open', async () => {
  try {
    const win = ensureLinkedinGeoWindow({ show: false });
    const state = { needsAuth: false };
    const auth = await ensureLinkedinSignedIn(win, state);
    // `authenticated:false` when the user closed/abandoned the sign-in window → the app prompts them.
    return { ok: true, authenticated: auth.ok && !state.needsAuth };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

// Run ONE user-initiated geo search: resolve the place → geoUrn, load the first-degree geo-filtered
// people-search page(s) in the persist:linkedin surface, scrape the result cards, match them by NAME
// against the user's existing friends, and enrich confident matches with a `source:'location'` tag.
// Returns lib/linkedinGeoScrape's summary { searched, geoUrn, scraped, matched, enriched, skipped, plan }
// (+ needsAuth when a login/CAPTCHA interrupted it). Never throws — failures come back as { error }.
ipcMain.handle('linkedin-geo-search', async (_event, args) => {
  const placeName = args && typeof args.placeName === 'string' ? args.placeName : '';
  if (!placeName.trim()) return { error: 'Enter a place to search for.' };
  // ONE search at a time — reject a concurrent click rather than firing overlapping scrapes.
  if (linkedinGeoSearchInFlight) {
    return { error: 'A LinkedIn search is already running — let it finish before starting another.' };
  }
  linkedinGeoSearchInFlight = true;
  const state = { needsAuth: false };
  try {
    const win = ensureLinkedinGeoWindow({ show: false });
    // Make sure we're on a signed-in linkedin.com origin FIRST (so typeahead + scrape use the session
    // cookies). Headless when a session exists; only a real auth wall reveals the window for a one-time
    // sign-in (then re-hides it). If the user abandons sign-in, stop cleanly with needsAuth — no scrape.
    const auth = await ensureLinkedinSignedIn(win, state);
    if (!auth.ok) {
      return {
        error: 'LinkedIn needs sign-in or verification — sign in on the LinkedIn window, then run the search again.',
        needsAuth: true,
        canceled: false,
      };
    }
    const summary = await linkedinGeoScrape.runGeoEnrichment({
      placeName,
      existingFriends: appdb.listContactsForSearch(),
      scrapePage: (url) => scrapeLinkedinPage(win, url, state),
      appdb,
      runExclusive,
      // Reserved: the app-view write bridge hardcodes source='linkedin' and cannot yet carry a
      // source='location' tag, so runGeoEnrichment writes the location tag directly via appdb. Passed
      // for interface parity + a future app-side follow-up (see the integration-gap note).
      forwardWrite: (op, input) => mcpWriteBridge.forwardWrite(op, input),
      // PREFERRED general resolver: drive LinkedIn's own Locations filter and read the ground-truth
      // geoUrn from the resulting URL — works for arbitrary cities, no private API, no curated entry.
      resolveViaLocationsFilter: (place) => resolveGeoViaLocationsFilter(win, place),
      // Best-effort authenticated typeahead resolution: GraphQL (live-discovered/sniffed queryId) →
      // REST → curated city map. Both seams run inside the signed-in page context and return null on
      // failure. The UI driver above primes the sniffed queryId as a side effect.
      fetchJson: (url) => linkedinFetchJson(win, url),
      discoverQueryId: () => linkedinDiscoverQueryId(win),
      log: (msg) => console.log(msg),
      // DUNBAR_DEBUG-gated raw typeahead diagnostics (element/geo counts + picked id) — off by default.
      dlog: (msg) => dlog(msg),
    });
    return { ...summary, needsAuth: state.needsAuth, canceled: false };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err), needsAuth: state.needsAuth };
  } finally {
    linkedinGeoSearchInFlight = false;
    // Never leave an orphan VISIBLE window on the normal path — the whole search runs headless. When the
    // run needs auth we intentionally keep the window up so the user can sign in and retry; otherwise
    // re-hide it (the persist:linkedin session lives on disk, so hiding never loses the login).
    if (
      !state.needsAuth &&
      linkedinGeoWindow &&
      !linkedinGeoWindow.isDestroyed() &&
      linkedinGeoWindow.isVisible()
    ) {
      linkedinGeoWindow.hide();
    }
  }
});

// The hosted Dunbar CSV template (columns: name, email, phone, birthday, mailing address, notes).
// Kept identical to the mobile onboarding link (dunbar-app: connect.tsx / connect-sources.tsx →
// SPREADSHEET_TEMPLATE_URL) so desktop and mobile hand users the SAME template.
const SPREADSHEET_TEMPLATE_URL = 'https://thedunbar.app/spreadsheet-template.csv';

// LinkedIn's "Get a copy of your data" export page (opened by the LinkedIn row's "Request my data"
// button, in the default browser — never the Electron window). Mirrors the Meta DYI deep links.
const LINKEDIN_DYI_URL = 'https://www.linkedin.com/mypreferences/d/download-my-data';

// App-specific-password help pages per email provider (opened from the Connect-email form).
const EMAIL_ASP_URLS = {
  'asp-gmail': 'https://myaccount.google.com/apppasswords',
  'asp-icloud': 'https://account.apple.com/account/manage',
  'asp-outlook': 'https://account.microsoft.com/security',
};

// Open a platform's "Download Your Information" page — or the Dunbar CSV template — in the default
// browser. Reused by the Spreadsheet row's "Download the template" link via the 'spreadsheet-template'
// key, so external opening always goes through shell.openExternal (never the Electron window).
ipcMain.handle('open-export-url', async (_event, platform) => {
  const url =
    platform === 'spreadsheet-template'
      ? SPREADSHEET_TEMPLATE_URL
      : platform === 'linkedin'
        ? LINKEDIN_DYI_URL
        : EMAIL_ASP_URLS[platform] || helper.META_DYI_URLS[platform];
  if (!url) return false;
  try {
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
});

// Open an arbitrary EXTERNAL URL in the default browser (Connections ▸ Mail's Gmail-settings
// deep-links) or a System Settings pane (the "Manage accounts in System Settings" ▸ Internet Accounts
// link). Allowlisted to http/https/mailto + the `x-apple.systempreferences:` scheme so the renderer
// can't route it into an arbitrary local scheme; always via shell.openExternal (never the Electron
// window). → { ok } / { ok:false }.
ipcMain.handle('open-external', async (_event, url) => {
  const raw = String(url || '');
  if (!/^(https?|mailto|x-apple\.systempreferences):/i.test(raw)) return { ok: false };
  try {
    await shell.openExternal(raw);
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

// Bring Apple Mail to the front (Connections ▸ Mail's "Open Mail" guidance step, so it can finish
// syncing). Tries the known bundle locations, then a mailto: fallback. → { ok } / { ok:false }.
ipcMain.handle('open-mail-app', async () => {
  for (const p of ['/System/Applications/Mail.app', '/Applications/Mail.app']) {
    try {
      const err = await shell.openPath(p);
      if (!err) return { ok: true };
    } catch {
      /* try the next location */
    }
  }
  try {
    await shell.openExternal('mailto:');
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

// Read this Mac's local Contacts (AddressBook) as importable people and return the CSV text so the
// renderer can feed it into the embedded app's import (guest __dunbarImportCsv → importCsvText) — the
// SAME pipeline the Mac→app handoff uses. Reading AddressBook is Full-Disk-Access-gated (like
// Messages), so no access degrades to count:0 and the UI hints at granting FDA. No file/LAN handoff.
ipcMain.handle('import-contacts', async () => {
  const { csv, count } = helper.buildContactsCsv();
  return { csv, count };
});

// ── Contacts WRITE-BACK ("Let Dunbar update my Contacts", Phase B step 1) ─────────────────────────
// Opt-in, OFF by default, DESKTOP-only. Pushes ONLY the name/phone/email the user manually edited in
// Dunbar back onto the matching macOS Contacts card (stable-id-matched, no-conflict-only). The native
// write goes through the signed `contacts-writer` Swift helper (lib/contactsWrite); the toggle +
// per-person watermark live in a desktop-local JSON file (lib/contactsWritebackState), never synced.

// Guard against overlapping passes (a manual "Sync my edits" click racing the post-sync auto-trigger).
let contactsWritebackRunning = false;

/**
 * Index each card's CURRENT name/phone/email/mailingAddress by its stable id (ZUNIQUEID) so the
 * orchestrator can make the no-conflict decision. FDA-gated like every other AddressBook read — a
 * missing grant / unreadable store degrades to an empty map (every person then counts as "not found"
 * and is retried next run, never overwritten blind). Never throws.
 *
 * `targetContactIds` scopes the read: for the AUTO (edit-triggered) path we pass the single candidate
 * card's id, which does a fast INDEXED point lookup that never touches likeness blobs or spawns
 * `sips` — so it can't stall the main event loop (the freeze this fixes). When omitted/null (the
 * manual/enable full reconcile) it reads the whole book, but with `withPhotos:false` so the photo
 * thumbnail pipeline (one `sips` subprocess per card) is skipped — write-back never needs faces.
 *
 * @param {string[]|null} [targetContactIds]
 */
function readContactsCardsById(targetContactIds) {
  const byId = {};
  try {
    if (Array.isArray(targetContactIds)) {
      for (const id of targetContactIds) {
        if (!id) continue;
        const card = readAddressBookCardById(id);
        if (card && card.contactId) {
          byId[card.contactId] = {
            name: card.name || '',
            phone: card.phone || '',
            email: card.email || '',
            mailingAddress: card.mailingAddress || '',
          };
        }
      }
      return byId;
    }
    // Full reconcile: read every card, but skip the (heavy) sips photo downscale (withPhotos:false).
    const people = listAddressBookPeople(null, { withPhotos: false });
    for (const p of people) {
      // `mailingAddress` is the card's postal address already composed into Dunbar's single-line format
      // by the helper's formatPostalAddress, so it compares apples-to-apples with the person's stored
      // mailingAddress in the no-conflict decision.
      if (p && p.contactId) {
        byId[p.contactId] = {
          name: p.name || '',
          phone: p.phone || '',
          email: p.email || '',
          mailingAddress: p.mailingAddress || '',
        };
      }
    }
  } catch {
    // Degrade to empty — the orchestrator treats an absent card as "not found" (safe skip).
  }
  return byId;
}

/**
 * Run ONE write-back pass. Collects candidates from the appdb under the shared write mutex (a
 * consistent read that can't race a full-DB hydrate), reads the current cards, then pushes the
 * no-conflict edits through the native bridge. Returns the result summary (or an `error`/`skipped`
 * envelope). Never throws.
 */
async function runContactsWriteback(trigger = 'manual', { personId } = {}) {
  if (!contactsWritebackState.isEnabled()) return { skipped: 'disabled' };
  if (contactsWritebackRunning) return { skipped: 'busy' };
  contactsWritebackRunning = true;
  try {
    // Re-confirm authorization each run so a permission revoked in System Settings surfaces as
    // "needs access" instead of a pile of failed writes. The AUTO (edit-triggered) path must never
    // spawn the `auth-status` helper on the hot path (it re-execs with a TCC disclaim and adds latency
    // to every keystroke-save), so it TRUSTS the last-known cached status and only falls back to a real
    // spawn when it's never been determined ('unknown'). Manual/enable/sync passes always re-check.
    let authStatus;
    if (trigger === 'auto') {
      authStatus = contactsWritebackState.load().authStatus;
      if (authStatus !== 'authorized' && (!authStatus || authStatus === 'unknown')) {
        authStatus = await contactsWrite.getAuthStatus();
        contactsWritebackState.setAuthStatus(authStatus);
      }
    } else {
      authStatus = await contactsWrite.getAuthStatus();
      contactsWritebackState.setAuthStatus(authStatus);
    }
    if (authStatus !== 'authorized') {
      return { skipped: 'needs-access', authStatus };
    }
    // Consistent snapshot of the write-back inputs (reads only; serialized against hydrateFromBytes).
    // `personId` scopes the appdb collect to a SINGLE person for the auto path (an edit-triggered run),
    // so it's a couple of point-lookups instead of a full-table scan; the manual/enable passes leave it
    // undefined for a full reconcile.
    const { people, importedBaselineByPerson } = await runExclusive(() =>
      contactsWriteback.collect(appdb, { personId }),
    );
    // Scope the (formerly whole-book, sips-spawning) card read to just the candidate card(s) on the
    // auto path so it's a fast indexed lookup that can't block the main event loop; a full reconcile
    // reads the whole book photo-free.
    const targetContactIds = personId ? people.map((p) => p.contactsId).filter(Boolean) : null;
    const cardsById = readContactsCardsById(targetContactIds);
    const result = await contactsWriteback.runWriteback({
      people,
      cardsById,
      importedBaselineByPerson,
      state: contactsWritebackState,
      writeContact: (fields) => contactsWrite.writeContactFields(fields),
      log: (entry) => console.log('[contacts-writeback]', trigger, JSON.stringify(entry)),
    });
    console.log(
      `[contacts-writeback] ${trigger}: updated=${result.updated} synced=${result.synced} ` +
        `needsReview=${result.needsReview} noAnchor=${result.noAnchor} notFound=${result.notFound} failed=${result.failed}`,
    );
    return { ok: true, authStatus, ...result };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  } finally {
    contactsWritebackRunning = false;
  }
}

/** Fire-and-forget opportunistic run: no-op unless the toggle is ON (auth is re-checked inside). */
async function maybeRunContactsWriteback(trigger) {
  if (!contactsWritebackState.isEnabled()) return { skipped: 'disabled' };
  return runContactsWriteback(trigger);
}

// ── AUTOMATIC per-person write-back (app-view edit → silent Contacts sync) ─────────────────────────
// When the user edits a name/phone/email/mailing-address on a person card in the embedded app AND
// write-back is enabled + authorized, the app fires `contacts-writeback-run-from-app` (see
// preload-app.js `window.__dunbarSyncContactsWriteback`). The scheduler DEBOUNCES per person so a
// burst of field edits (and the onSubmit+onBlur double-fire a single save produces) collapses into
// ONE scoped pass, and single-flights so overlapping triggers can't spawn duplicate concurrent runs.
// It is SILENT: it gates on the last-known cached auth status (never spawning the `auth-status` helper
// on the hot path, never prompting for permission). See lib/autoWriteback.js for the (tested) logic.
const autoWriteback = createAutoWriteback({
  run: (personId) => runContactsWriteback('auto', { personId }),
  isEnabled: () => contactsWritebackState.isEnabled(),
  getCachedAuthStatus: () => contactsWritebackState.load().authStatus,
  getAuthStatus: async () => {
    const status = await contactsWrite.getAuthStatus();
    contactsWritebackState.setAuthStatus(status);
    return status;
  },
});

// Read the write-back toggle + a FRESH auth status for the Settings UI. Never rejects.
ipcMain.handle('contacts-writeback-get-state', async () => {
  const enabled = contactsWritebackState.isEnabled();
  let authStatus = 'unknown';
  try {
    authStatus = await contactsWrite.getAuthStatus();
    contactsWritebackState.setAuthStatus(authStatus);
  } catch {
    authStatus = 'error';
  }
  return { enabled, authStatus };
});

// Turn write-back ON and LAZILY request Contacts write access (the system prompt shows the first time
// only); a granted enable also kicks off an opportunistic pass. Denied/restricted keeps the toggle ON
// but reports the status so the UI can show "needs access". Shared by the desktop Settings toggle and
// the app-view first-edit opt-in modal (see contacts-writeback-enable-from-app). Never rejects.
async function enableContactsWritebackAndRequestAccess() {
  contactsWritebackState.setEnabled(true);
  let authStatus;
  try {
    authStatus = await contactsWrite.requestAccess();
  } catch {
    authStatus = 'error';
  }
  contactsWritebackState.setAuthStatus(authStatus);
  // Concise trace of the request-access outcome. `authorized` means the prompt was answered (or access
  // was already granted); `helper-missing`/`error`/`denied`/`restricted` all flow back to the UI in the
  // returned object below (never silently swallowed) so the caller can show "needs access".
  console.log(`[contacts-writeback] enable → requestAccess status: ${authStatus}`);
  let run = null;
  if (authStatus === 'authorized') {
    run = await runContactsWriteback('enable');
  }
  return { enabled: true, authStatus, run };
}

// Flip the toggle from the desktop Settings UI. Enabling routes through the shared
// enableContactsWritebackAndRequestAccess (lazy permission + opportunistic pass); disabling just
// clears the flag. Never rejects.
ipcMain.handle('contacts-writeback-set-enabled', async (_event, enabled) => {
  const want = enabled === true;
  if (!want) {
    contactsWritebackState.setEnabled(false);
    return { enabled: false, authStatus: contactsWritebackState.load().authStatus };
  }
  return enableContactsWritebackAndRequestAccess();
});

// App-view first-edit opt-in: the embedded app (dunbar-app) calls window.__dunbarEnableContactsWriteback()
// (installed in preload-app.js) the FIRST time the user manually edits a write-back field on desktop and
// taps "Enable" in the modal. Turns the toggle ON via the SAME path as the Settings toggle (lazy
// Contacts permission request + opportunistic pass). Never rejects.
ipcMain.handle('contacts-writeback-enable-from-app', async () => enableContactsWritebackAndRequestAccess());

// Manual "Sync my edits to Contacts" affordance (and the opportunistic entry point). Runs one pass and
// returns the summary the renderer renders as a toast. Never rejects.
ipcMain.handle('contacts-writeback-run', async () => runContactsWriteback('manual'));

// AUTOMATIC per-person write-back: the embedded app fires this (window.__dunbarSyncContactsWriteback)
// right after it saves a name/phone/email/mailing-address edit on desktop. It only SCHEDULES a
// debounced, per-person pass — the actual run no-ops unless write-back is enabled + authorized and
// never prompts for permission (silent by design). Returns immediately; the run's outcome is logged
// (tagged `auto`), not surfaced back to the app. Never rejects.
ipcMain.handle('contacts-writeback-run-from-app', async (_event, personId) => {
  autoWriteback.schedule(typeof personId === 'string' ? personId : undefined);
  return { scheduled: true };
});

// Desktop-direct PHONE-CALL import: read the Mac's Call History read-only (incl. Continuity/iPhone-
// relayed cellular calls, which land in this DB) and turn each call into a deterministic 'Called'
// touchpoint that anchors last-connected/cadence EXACTLY like a text — written straight to appdb (no
// CSV/mergeContacts, no bridge), so calls only ENRICH existing people and NEVER create one. Idempotent
// by the deterministic id (INSERT OR IGNORE), so re-running — or the incremental self-update poll
// mining the same calls later — never double-counts. FDA-gated like Messages; a missing/unreadable DB
// degrades to count:0. Reuses the poll's phone→person handle index so numbers match people the same way.
// Returns { calls, matchedHandles, interactionsAdded } | { error }.
ipcMain.handle('import-call-history', async () => {
  try {
    const calls = callHistory.scanCalls({ since: helper.sinceDate() });
    const index = buildHandleIndex(appdb.listContactsForSearch());
    const summary = await callHistory.importCalls({
      appdb,
      runExclusive,
      resolvePersonId: (handle) => resolvePersonId(handle, index),
      calls,
    });
    return summary;
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
});

// Query-time message CONTENT search, scoped to the user's own contacts (incl. group chats). The
// renderer's app-view calls this via `window.__dunbarMessages.search(query, opts)` when the
// "Search all contacts" box is non-empty. Full-Disk-Access-gated exactly like the DB sources: with
// no FDA we return `available:false, needsFullDiskAccess:true` (no chat.db read attempted). The
// contact scope comes from the app DB (people + Part-A contact_points) via appdb.listContactsForSearch;
// the heavy scan + attributedBody decode live in the reused helper reader (lib/messages → dunbar-app).
//
// Pagination (lazy loading): `opts` is spread verbatim into `messages.search`, so the renderer's
// recency cursor (`beforeMacSeconds`) and any page-size overrides thread straight through, and the
// returned envelope carries `nextCursor` / `hasMore` back for the next (older) page.
ipcMain.handle('messages-search', async (_event, params = {}) => {
  const fda = probeFullDiskAccess();
  if (!fda.granted) return { available: false, hits: [], nextCursor: null, hasMore: false, needsFullDiskAccess: true };
  const query = typeof params.query === 'string' ? params.query : '';
  const opts = params.opts || {};
  const contacts = appdb.listContactsForSearch();
  return messages.search({ query, contacts, ...opts });
});

// Fetch ONE bounded page of a person's combined Messages + WhatsApp CONVERSATION for the friend
// card's "Conversation" section. The renderer calls this via `window.__dunbarMessages.getThread(...)`.
// Full-Disk-Access-gated exactly like the search handler: with no FDA we return
// `available:false, needsFullDiskAccess:true` (no DB read attempted). The person's contact scope
// (name + all phone/email points) comes from the app DB; the heavy scan + attributedBody decode +
// Messages/WhatsApp merge + zero-in windowing live in the reused helper reader
// (lib/messages → dunbar-app/src/sources/messagesThread).
//
// Deep-link ("zero in"): the renderer threads `chatId` + `aroundMessageRowId` + `aroundMacSeconds`
// from the clicked search hit so the reader centers the returned window on that exact message and
// returns its `focusId` for highlight + scroll. Older paging threads `beforeMacSeconds` back.
ipcMain.handle('messages-thread', async (_event, params = {}) => {
  const fda = probeFullDiskAccess();
  if (!fda.granted) {
    return { available: false, items: [], nextCursor: null, hasMore: false, whatsappAvailable: false, needsFullDiskAccess: true };
  }
  const contacts = appdb.listContactsForSearch();
  const {
    personId,
    handle,
    chatId,
    whatsappGroupJid,
    aroundMessageRowId,
    aroundMacSeconds,
    beforeMacSeconds,
    limit,
  } = params || {};
  // Async variant: the page's un-converted HEIC photos transcode in PARALLEL, and main's event loop
  // stays free to answer other invokes while `sips` runs instead of blocking on each one in turn.
  const thread = await messages.getThreadAsync({
    personId,
    handle,
    contacts,
    chatId,
    whatsappGroupJid,
    aroundMessageRowId,
    aroundMacSeconds,
    beforeMacSeconds,
    limit,
  });
  // Desktop activation funnel: the user opened a conversation and we served it (FDA already passed
  // above; `available !== false` means a real read, not a degraded stub). This is the "aha" step —
  // real messages on screen. Latched to emit once per launch; background badge scans use
  // `recentDirections`, not this handler, so they never trip it.
  if (thread && thread.available !== false && activationFunnel.noteThreadOpened()) {
    captureAppViewEvent(activationFunnel.EVENT_THREAD_OPENED);
  }
  return thread;
});

// Latest-message DIRECTION for a batch of people, so the Today unified inbox can order conversations
// by REAL Messages recency (the phone-imported `lastContactAt` is only as fresh as the last sync on
// desktop) and flag "they messaged last". The renderer calls this via
// `window.__dunbarMessages.recentDirections({ personIds })`. Full-Disk-Access-gated exactly like the
// other chat.db readers: with no FDA we return `available:false, needsFullDiskAccess:true` and never
// touch the DB. `personIds` narrows the appdb contact scope so we only resolve the people on screen.
ipcMain.handle('messages-recent-directions', async (_event, params = {}) => {
  // [perf] renderer→main IPC latency: the guest stamps `sentAt` (same wall clock on one machine), so this
  // delta is the time the invoke spent in transit + queued behind main's work BEFORE the handler ran. A
  // large value here (with a small serve time below) means the lag is main being busy when the invoke
  // arrives — NOT the scan and NOT the renderer. Gated on DUNBAR_DEBUG via dlog.
  if (typeof params.sentAt === 'number') {
    dlog(`[perf] messages-recent-directions IPC: received (queue ${Date.now() - params.sentAt}ms)`);
  }
  const fda = probeFullDiskAccess();
  if (!fda.granted) return { available: false, directions: [], unmatched: [], needsFullDiskAccess: true };
  // Cache-first (P1): the dock-badge refresher keeps a warm FULL scan in `recentDirectionsCache` (boot /
  // focus / resume / 30s), so the FIRST open of the Inbox is an instant cache hit instead of a cold
  // chat.db + WhatsApp scan. `personIds` is intentionally IGNORED on a hit — the cached result is
  // computed with ALL contacts, a superset the renderer maps by personId (extra rows are inert, and
  // `unmatched` is actually MORE accurate for being resolved against every contact, not just the subset
  // on screen). On a miss/stale entry we compute once and cache it; the next badge tick keeps it warm.
  const cached = recentDirectionsCache;
  if (cached && Date.now() - cached.at < RECENT_DIRECTIONS_CACHE_TTL_MS) {
    // [perf] cache hit → the Inbox first-paint should be near-instant (see the app's [perf] inbox logs).
    dlog(`[perf] messages-recent-directions IPC: cache hit (age ${Date.now() - cached.at}ms)`);
    return cached.result;
  }
  const contacts = getContactsForScan();
  const t0 = Date.now();
  const result = messages.recentDirections({ contacts });
  lastBadgeScanAt = Date.now();
  // [perf] cache MISS → this call paid the full chat.db + WhatsApp scan. If the Inbox feels slow to
  // open and this is large, the badge pre-warm didn't land first — check its cadence, not the renderer.
  dlog(
    `[perf] messages-recent-directions IPC: cache miss → scan ${Date.now() - t0}ms ` +
      `(contacts ${contacts.length}, dirs ${result?.directions?.length ?? 0}, unmatched ${result?.unmatched?.length ?? 0})`,
  );
  if (result && result.available !== false) {
    recentDirectionsCache = { at: Date.now(), result };
  }
  // Diagnostic (only when there ARE unsaved recent threads to file): confirms the "mirror Messages
  // inbox" reader is live and shows which handles the app will auto-file into the intake circle.
  if (result && Array.isArray(result.unmatched) && result.unmatched.length > 0) {
    const sample = result.unmatched.slice(0, 5).map((u) => u.handle).join(', ');
    console.log(
      `[messages] recent-directions: ${result.directions?.length ?? 0} matched, ${result.unmatched.length} unmatched → ${sample}`,
    );
  }
  return result;
});

// TRUE background SEND through macOS Messages for (a) the Info Assistant's "Request updated
// information" flow and (b) the single-friend "Messages" compose sending a photo/video. The renderer's
// app-view calls this via `window.__dunbarMessagesSend({ handle, body, attachment })` (installed in
// preload-app.js) AFTER the human has confirmed at the Preview step. Unlike the `sms:` clipboard+open
// hand-off, this drives Messages via AppleScript (argv-passed handle/body/path — never interpolated) so
// the message (and any file) is sent with no compose window and no paste; iMessage is tried first, then
// SMS. NOT Full-Disk-Access gated (it writes, doesn't read chat.db); instead the FIRST call triggers
// the one-time "Dunbar wants to control Messages" Automation prompt. The attachment arrives from the
// sandboxed <webview> as base64 bytes (it can't hand us a real path), so we materialize it to a private
// temp file for `send (POSIX file …)` and delete it right after. Always resolves (never throws) with a
// structured result: { ok:true, via } on send, or { ok:false, code, error, needsAutomationPermission? }
// (code:'denied' when Automation isn't authorized). See lib/messagesSend.js.
// Normalize a handle for equality: emails lowercased; phones reduced to their trailing 10 digits, so
// `+14379973912`, `4379973912`, and `(437) 997-3912` all compare equal. Empty when not handle-shaped.
function normalizeHandleKey(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) return '';
  if (v.includes('@')) return v.toLowerCase();
  const digits = v.replace(/[^0-9]/g, '');
  return digits.length >= 7 ? digits.slice(-10) : '';
}

// Resolve WHERE an inbox/compose Messages send should ACTUALLY go. The composer addresses the friend's
// STORED handle, which can be a number the live conversation isn't on — and may not even be iMessage-
// deliverable, in which case Messages accepts the AppleEvent (we report success) and the blue bubble
// then silently goes "Not Delivered" (Daniel Dubois: primary +1 437… bounced, real thread on +1 647…).
// We expand the given handle to the friend's full set of numbers/emails and ask chat.db which one their
// most-recent DELIVERED message is on, over which service — the number that demonstrably reaches them.
// FDA-gated (it reads chat.db); on anything unresolved we keep the given handle + default service, so
// this only ever narrows to a BETTER target, never blocks a send. See lib/outboundTarget.js.
function resolveComposeTarget(handle) {
  const fallback = { handle, service: '' };
  try {
    if (!handle || !probeFullDiskAccess().granted) return fallback;
    const key = normalizeHandleKey(handle);
    let candidates = [handle];
    if (key) {
      const owner = appdb
        .listContactsForSearch()
        .find((c) => Array.isArray(c.values) && c.values.some((v) => normalizeHandleKey(v) === key));
      if (owner && Array.isArray(owner.values) && owner.values.length > 0) candidates = owner.values;
    }
    const target = outboundTarget.resolveOutboundTarget({ handles: candidates });
    if (target && target.handle) {
      if (normalizeHandleKey(target.handle) !== key || target.service === 'sms') {
        console.log(
          `[messages-send] routed to live thread: ${handle} → ${target.handle} via ${target.service}`,
        );
      }
      return { handle: target.handle, service: target.service || '' };
    }
  } catch (err) {
    console.warn(`[messages-send] target resolution skipped: ${describeError(err)}`);
  }
  return fallback;
}

ipcMain.handle('messages-send', async (_event, params = {}) => {
  const handle = typeof params.handle === 'string' ? params.handle : '';
  const body = typeof params.body === 'string' ? params.body : '';
  const attachment =
    params.attachment && typeof params.attachment === 'object' ? params.attachment : null;
  // A caller may hand a real path directly (native), but the desktop <webview> can only send bytes.
  let attachmentPath = typeof params.attachmentPath === 'string' ? params.attachmentPath : '';
  let tempPath = '';
  try {
    if (!attachmentPath && attachment && typeof attachment.base64 === 'string' && attachment.base64) {
      tempPath = messagesSend.writeTempAttachment({
        base64: attachment.base64,
        filename: attachment.filename,
      });
      attachmentPath = tempPath;
    }
    // Route to the handle/service the live conversation is on (fixes wrong-number + force-iMessage
    // "Not Delivered"); falls back to the given handle when nothing resolves.
    const { handle: sendHandle, service } = resolveComposeTarget(handle);
    return await messagesSend.sendMessage({ handle: sendHandle, body, attachmentPath, service });
  } catch (err) {
    return { ok: false, code: 'failed', error: err && err.message ? err.message : String(err) };
  } finally {
    if (tempPath) messagesSend.cleanupTempAttachment(tempPath);
  }
});

// Whether THIS app currently holds macOS Accessibility (assistive) access — the grant a System Events
// keystroke needs. `isTrustedAccessibilityClient(false)` NEVER prompts (we drive the prompt separately
// from the startup nag), so this is a safe read to gate the WhatsApp Return keystroke. Non-macOS /
// older Electron → treat as trusted so we don't wrongly hold on a platform without the concept.
function isAccessibilityTrusted() {
  try {
    if (process.platform !== 'darwin') return true;
    const { systemPreferences } = require('electron');
    if (!systemPreferences || typeof systemPreferences.isTrustedAccessibilityClient !== 'function') {
      return true;
    }
    return systemPreferences.isTrustedAccessibilityClient(false) === true;
  } catch {
    return true;
  }
}

// WhatsApp aggressive-prefill auto-SEND for the AUTOMATIC "Request updated information" flow (the
// __dunbarWhatsappSend preload bridge). WhatsApp has no send API, so this opens `whatsapp://send?…`
// (prefilling the composer) and presses Return via System Events — which needs macOS ACCESSIBILITY.
// We FAIL FAST when that grant is missing (return prefilled-only WITHOUT opening WhatsApp) so a
// background retry never pops WhatsApp with an unsent draft; the app then HOLDS the request rather than
// crossing to iMessage, and the startup Accessibility prompt gets the grant. Always resolves (never
// throws) with the structured whatsappSend result. See lib/whatsappSend.js.
ipcMain.handle('whatsapp-send', async (_event, params = {}) => {
  const phone = typeof params.phone === 'string' ? params.phone : '';
  const body = typeof params.body === 'string' ? params.body : '';
  try {
    return await whatsappSend.sendWhatsapp({ phone, body }, { isTrusted: isAccessibilityTrusted });
  } catch (err) {
    return { ok: false, status: 'failed', code: 'failed', error: err && err.message ? err.message : String(err) };
  }
});

// Resolve the bundle id whose Apple Events (Automation) state we reset — it MUST be the identity macOS
// attributes our `osascript` sends to, i.e. THIS running app: `com.dunbar.desktop` when packaged, or
// `com.dunbar.desktop.dev` for the resigned dev Electron (see scripts/resign-dev-electron.sh). We read
// the REAL CFBundleIdentifier from the running bundle's Info.plist when we can (authoritative even if
// the resign id ever changes), falling back to the packaged/dev constants.
function getAutomationClientBundleId() {
  try {
    const marker = '.app/Contents/MacOS/';
    const execPath = process.execPath || '';
    const idx = execPath.indexOf(marker);
    if (idx !== -1) {
      const plistPath = require('path').join(execPath.slice(0, idx + 4), 'Contents', 'Info.plist');
      const out = require('child_process')
        .execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistPath], {
          encoding: 'utf8',
        })
        .trim();
      if (out) return out;
    }
  } catch {
    /* fall through to the known constants */
  }
  return app.isPackaged ? 'com.dunbar.desktop' : 'com.dunbar.desktop.dev';
}

// Reset THIS app's macOS Automation (Apple Events) permission for Messages. WHY THIS EXISTS: TCC owns
// that permission and, once the user clicks "Don't Allow" on the system prompt, records a DENY and NEVER
// re-prompts on its own — every `messages-send` then fails with -1743 and the app is a dead end until
// the user hunts through System Settings ▸ Automation. Dunbar can't write TCC (it's SIP-protected), but
// the user-scoped `tccutil reset AppleEvents <bundle>` CLEARS our own entry, so the very NEXT send
// re-triggers the native prompt. The app's pre-permission primer calls this on "Continue" (reset →
// send → prompt) so a stuck deny is recoverable in-app. Reset only ever touches OUR bundle's Apple
// Events state (not other apps'), and the app only calls it while a grant isn't confirmed working — so
// a working grant is never wiped mid-use. Reachable via `window.__dunbarMessages.resetAutomationPermission()`.
// Best-effort: always resolves with a serializable envelope, never throws.
ipcMain.handle('reset-automation-permission', async () => {
  if (process.platform !== 'darwin') return { ok: false, error: 'not-macos' };
  const bundleId = getAutomationClientBundleId();
  try {
    const { execFile } = require('child_process');
    await new Promise((resolve, reject) => {
      const child = execFile('tccutil', ['reset', 'AppleEvents', bundleId], (err) =>
        err ? reject(err) : resolve(),
      );
      child.on('error', reject);
    });
    console.log(`[dunbar] automation: reset AppleEvents for ${bundleId} — next send re-arms the OS prompt`);
    return { ok: true, bundleId };
  } catch (err) {
    console.log(`[dunbar] automation: tccutil reset failed for ${bundleId}:`, String(err));
    return { ok: false, bundleId, error: err && err.message ? err.message : String(err) };
  }
});

// Surface a tapped GROUP thread in its native app. Dunbar can't deep-link to a SPECIFIC group — WhatsApp
// exposes no group URL scheme, and Messages has no scriptable open-by-chat-guid — so the honest, reliable
// behavior is to bring the right app to the foreground, where that group (unread, so it sorts to the top)
// is one glance away. The renderer calls this via `window.__dunbarMessages.openGroup({ channel })`.
// Best-effort: always resolves with a serializable envelope, never throws.
ipcMain.handle('messages-open-group', async (_event, params = {}) => {
  const channel = params && params.channel === 'whatsapp' ? 'whatsapp' : 'messages';
  const appName = channel === 'whatsapp' ? 'WhatsApp' : 'Messages';
  try {
    const { execFile } = require('child_process');
    await new Promise((resolve) => {
      // `open -a <App>` just activates the app (no new window, no compose), which is exactly what a
      // "take me to this group" tap should do given we can't address the group itself.
      const child = execFile('open', ['-a', appName], (err) => resolve(err || null));
      child.on('error', () => resolve(null));
    });
    console.log(`[messages] open-group: brought ${appName} to the foreground (${channel})`);
    return { ok: true, channel };
  } catch (err) {
    return { ok: false, channel, error: err && err.message ? err.message : String(err) };
  }
});

// Shared-circle relay fetch, run in MAIN (plain Node, system trust store) on behalf of the embedded
// app view. The app's relay client normally calls the relay (thedunbar.app) directly from the
// <webview>, but Chromium's HTTPS is broken by a local TLS-inspection proxy that re-signs certs —
// every create/invite fails at TLS and no circle ever persists. Node's fetch uses the OS trust store
// and succeeds (like curl on the same machine), so we proxy the request here. The renderer reaches
// this via `window.__dunbarRelayFetch(url, init)` (installed in preload-app.js).
//
// SECURITY: scoped to the relay host + HTTPS only (see lib/relayFetch.js), so this can't be used as a
// general-purpose proxy out of the sandboxed app view. Always resolves (never throws) with a
// serializable envelope; a transport failure comes back as `status: 0` + `error`, which the app maps
// to its best-effort null.
ipcMain.handle('relay-fetch', async (_event, req = {}) => performRelayFetch(req));

// Forward-geocode a Where place-search query ("Calgary") to `{ lat, lng, bounds }` (or null) in the
// MAIN process. The app view's default browser `fetch` to Nominatim is fragile inside the <webview>
// (no settable User-Agent → throttling, corp TLS-inspection proxy, CORS); main uses Node `https` with
// a compliant User-Agent and the merged system CA set (see lib/forwardGeocode.js). The app's
// `forward-geocode.ts` calls this via `window.__dunbarForwardGeocode(query)` (installed in
// preload-app.js). Always resolves (never throws) — a failure comes back as null.
ipcMain.handle('forward-geocode', async (_event, query) =>
  forwardGeocode(typeof query === 'string' ? query : ''),
);

// Reverse-geocode a Where coordinate to the RAW Nominatim `reverse` payload (or null) in the MAIN
// process. The app view's default browser `fetch` to Nominatim's `/reverse` is BLOCKED inside the
// <webview>: the renderer is a web origin, so Chromium enforces CORS and `/reverse` returns no
// `Access-Control-Allow-Origin` header. Main uses Node `https` (not subject to browser CORS) with a
// compliant User-Agent and the merged system CA set (see lib/reverseGeocode.js). The app's
// `reverse-geocode.ts` calls this via `window.__dunbarReverseGeocode({ lat, lng })` (installed in
// preload-app.js) and runs its own `parseReverseGeocode` on the returned payload. Always resolves
// (never throws) — a failure comes back as null.
ipcMain.handle('reverse-geocode', async (_event, coord) =>
  reverseGeocode(coord && typeof coord === 'object' ? coord : {}),
);

// Desktop Google Calendar OAuth (Authorization Code + PKCE over a loopback listener). The app view
// calls this via `window.__dunbarDesktop.connectGoogleCalendar()` (installed in preload-app.js) when
// the user taps "Connect Google Calendar" on desktop, where the app's own expo-auth-session flow can't
// run (iOS custom-scheme redirect + window.open popup — neither works in the <webview>). We open
// Google's consent screen in the SYSTEM browser (shell.openExternal), capture the redirect on
// 127.0.0.1:<ephemeral-port>, and exchange the code for tokens in-process. Returns
// { ok, accessToken, refreshToken, expiresIn } — the app then runs its EXISTING importGoogleCalendar +
// saveCalendarRefreshToken path. Always resolves (never throws): a cancel/deny/timeout/error comes back
// as { ok:false, error }. No secrets are ever logged.
ipcMain.handle('gcal-connect', async () => {
  try {
    const tokens = await googleCalendarOauth.connectGoogleCalendar({
      openUrl: (url) => shell.openExternal(url),
      log: dlog,
    });
    return { ok: true, ...tokens };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

// Desktop CHROME "Connect Google Calendar" (the batch-import panel's Google Calendar row) — the
// one-shot connect+import the disabled "Coming soon" sub-option was replaced with. Unlike the app
// view's own connect (which drives `gcal-connect` from inside the <webview> and runs the import in
// React state), the chrome renderer can't run the import itself (the importer + repository live in the
// app view). So this handler orchestrates the whole flow in main: (1) run the SAME loopback + PKCE
// OAuth as `gcal-connect`, then (2) forward the tokens INTO the app view through the shared write
// bridge, where the REAL `importGoogleCalendar` + token-persist + background-sync path runs against
// appdb (dunbar-app `DesktopCalendarConnectBridge` → `__dunbarConnectGoogleCalendar`). We never
// duplicate the importer. Returns the app view's normalized result ({ ok, people, email, message }) or
// a clean { ok:false, error } on cancel/deny/timeout OR when the app view isn't loaded yet (the bridge
// resolves a "bridge unavailable" envelope rather than a false success). Never throws; no secrets or
// tokens are ever logged (the OAuth logs are gated + secret-free; forwardWrite logs nothing).
ipcMain.handle('gcal-connect-import', async () =>
  runGcalConnectImport({
    connect: () =>
      googleCalendarOauth.connectGoogleCalendar({
        openUrl: (url) => shell.openExternal(url),
        log: dlog,
      }),
    forwardToApp: (accessToken, refreshToken) =>
      mcpWriteBridge.forwardWrite('connectGoogleCalendar', { accessToken, refreshToken }),
    // Trace the post-token-exchange step (import via the app view) so a future hang is visible in the
    // logs instead of silently stopping after `token exchange ok`. Secret-free; forwards nothing.
    log: dlog,
  }),
);

// Persisted key for the Google Calendar "connected" marker in the shared `settings` table. This is
// the EXACT key dunbar-app writes on a successful connect (repository.ts `CAL_CONNECTED_SETTING_KEY`
// = 'connected_cal_google', via `serializeCalendarAccounts`). Mirrored here (main is plain Node and
// can't import the app's TS) so the chrome can read the SAME marker back on startup. If the app-side
// constant ever changes, mirror it here.
const CAL_CONNECTED_SETTING_KEY = 'connected_cal_google';

// Startup REHYDRATION for the desktop chrome's Google Calendar row. The renderer's connected flag is
// in-memory only (falsy on every load), so after a reload/restart the row wrongly showed "Connect…"
// even though the OAuth refresh token + connected-account marker were still on file. This reads that
// SAME persisted marker from the shared `settings` table (the app view wrote it through this exact
// appdb handle) and returns the compact { connected, count, label, title } the row paints — so the
// pill rehydrates to Connected/Reconnect… with no re-auth. Read-only + tolerant (a missing marker →
// { connected:false }). See lib/calendarConnectedState.js for the pure parse/format.
ipcMain.handle('gcal-connection-status', async () =>
  summarizeCalendarConnection(appdb.getSetting(CAL_CONNECTED_SETTING_KEY)),
);

// Provider presets (Gmail/iCloud/Outlook) for the Email connect form: host/port/secure only — never
// any credential. Lets the renderer prefill the form while staying provider-agnostic.
ipcMain.handle('email-presets', async () => helper.PROVIDER_PRESETS);

// Read the user's Email over IMAP (headers only, on-device) and return the merged CSV text so the
// renderer can fold it into Dunbar through the same __dunbarImportCsv bridge as every other source.
// SECURITY: the app-specific password arrives here per-call, is used only to connect, and is NEVER
// logged or persisted (session-only, in-memory). On failure we return a readable message WITHOUT
// echoing the credentials. Prefer keychain persistence as a follow-up (see the report).
ipcMain.handle('import-email', async (_event, creds = {}) => {
  try {
    const { csv, count } = await helper.buildEmailCsv(creds);
    return { csv, count };
  } catch (err) {
    // imapflow errors can carry host/user context but we never place the password in a message;
    // still, scrub defensively so a thrown value can't surface the secret to the renderer/logs.
    const raw = err && err.message ? err.message : String(err);
    const safe = creds.password ? raw.split(creds.password).join('•••') : raw;
    return { error: safe };
  }
});

// Let the user pick a spreadsheet (CSV) they exported elsewhere and return its text so the renderer
// can fold it into Dunbar through the same __dunbarImportCsv bridge (which parses it with the exact
// on-device spreadsheet parser). CSV only for now — the desktop bundles no XLSX reader, so .xls/.xlsx
// are out of scope here (the picker asks the user to save as CSV first). See the follow-up note.
ipcMain.handle('pick-spreadsheet', async () => {
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a spreadsheet (CSV)',
    properties: ['openFile'],
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
  try {
    const csv = fs.readFileSync(picked.filePaths[0], 'utf8');
    return { canceled: false, csv };
  } catch (err) {
    return { canceled: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('sync-to-phone', async (_event, payload = {}) => {
  const enabled = Array.isArray(payload.enabled) ? payload.enabled : ['imessage', 'whatsapp'];
  const years = Number.isFinite(payload.years) ? payload.years : helper.DEFAULT_LOOKBACK_YEARS;
  // Fold in whichever archive platforms the user enabled AND has picked a file for.
  const wantArchives = Array.isArray(payload.archives) ? payload.archives : [];
  const archives = wantArchives
    .filter((p) => pickedArchives[p])
    .map((platform) => ({ platform, path: pickedArchives[platform] }));

  closeActiveServer();
  const result = await helper.runSync({ enabled, archives, years });
  activeServer = result.server;

  // qrcode (npm) → PNG data URL rendered by an <img> in the renderer. (The helper's terminal
  // qrcode-terminal is CLI-only and not used here.)
  const qrDataUrl = result.deepLink
    ? await QRCode.toDataURL(result.deepLink, { margin: 1, width: 320 })
    : null;

  result.done
    .then((reason) => {
      activeServer = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('handoff-done', { reason });
      }
    })
    .catch(() => {});

  return {
    rows: result.rows,
    people: result.people,
    perSource: result.perSource,
    host: result.host,
    port: result.port,
    deepLink: result.deepLink,
    qrDataUrl,
  };
});

// Desktop-direct import: read the selected local sources on THIS Mac and merge them into a CSV using
// the EXACT same helper pipeline as the phone handoff — but instead of serving it over the LAN for a
// phone to scan, return the CSV text so the renderer can feed it straight into the embedded app's
// import (guest __dunbarImportCsv → importCsvText). No QR, no phone: the desktop already reads the
// Mac. Reuses helper.runSync (source detection + merge + writeCsv); we just don't keep its LAN server.
ipcMain.handle('import-from-mac', async (_event, payload = {}) => {
  const enabled = Array.isArray(payload.enabled) ? payload.enabled : ['imessage', 'whatsapp'];
  const wantArchives = Array.isArray(payload.archives) ? payload.archives : [];
  const archives = wantArchives
    .filter((p) => pickedArchives[p])
    .map((platform) => ({ platform, path: pickedArchives[platform] }));

  const result = await helper.runSync({ enabled, archives });
  // We don't hand off to a phone here, so tear the single-use LAN server down immediately and
  // swallow its done promise (it would otherwise reject/settle with no listener).
  try {
    if (result.server) result.server.close();
  } catch {
    // A close failure is harmless — the server idles out on its own timeout.
  }
  if (result.done && typeof result.done.catch === 'function') result.done.catch(() => {});
  const csv = fs.readFileSync(result.csvPath, 'utf8');
  return { csv, perSource: result.perSource, people: result.people, rows: result.rows };
});

// Phase 2 — full-DB sync (phone → desktop). Fetch the phone's whole dunbar.db over the LAN using the
// host/port/token from its QR, then re-hydrate the sql.js instance from those bytes (schema migrated
// idempotently). The renderer reloads the app <webview> on success so the app view reflects the
// phone's real circles/notes/touchpoints/settings. Errors reject with a readable message the overlay
// shows verbatim.
ipcMain.handle('sync-full-db', async (_event, params = {}) => {
  // Accept either an explicit { host, port, token } or the raw `dunbar://…` link to parse.
  const { host, port, token } = params.link
    ? dbSync.parseHandoffLink(params.link)
    : params;
  const bytes = await dbSync.fetchFullDb({ host, port, token });
  // Serialize the handle swap against any in-flight MCP write (same mutex the write bridge uses) so a
  // full-DB sync can't replace the live DB mid-write.
  const counts = await runExclusive(() => appdb.hydrateFromBytes(bytes));
  // A full-DB sync can replace `theme_pref`, so re-match the chrome to the newly hydrated DB.
  applyChromeThemeFromDb();
  // A sync can bring in NEW manual edits (name/phone/email) from the phone → opportunistically push
  // them to Contacts if the user turned write-back on. Fire-and-forget; never blocks the sync result.
  maybeRunContactsWriteback('sync').catch(() => {});
  return { ok: true, bytes: bytes.length, counts };
});

// Phase 2 (B1) — SUPPRESSION-LIST sync (phone → desktop). Fetch ONLY the phone's small
// `suppressed_identities` list over the LAN (same host/port/token as the full-DB link) and apply it
// to this Mac's DB, so desktop imports/display honour the same permanently-deleted contacts WITHOUT
// mirroring the whole database. Accepts either an explicit { host, port, token } or the raw
// `dunbar://…` link to parse. The renderer reloads the app view so any now-suppressed rows drop out.
ipcMain.handle('sync-suppressions-from-phone', async (_event, params = {}) => {
  const { host, port, token } = params.link ? dbSync.parseHandoffLink(params.link) : params;
  const rows = await dbSync.fetchSuppressedIdentities({ host, port, token });
  const { applied, total } = appdb.applySuppressedIdentities(rows);
  return { ok: true, received: rows.length, applied, total };
});

// Phase 2 — full-DB sync, OUTBOUND ("Mirror to my phone"). Start a single-use LAN server that serves
// THIS Mac's whole database at /db.sqlite?token=…, and return the QR/deep-link the phone scans. The
// phone's existing /import screen pulls it via mode=fulldb (the same contract the desktop uses to pull
// the phone). Bytes are exported live from the sql.js instance per request, so the phone always gets a
// current snapshot. When the phone fetches (or the server times out) we push 'handoff-done'.
ipcMain.handle('mirror-full-db-to-phone', async () => {
  closeFullDbMirrorServer();
  const started = await dbServe.startFullDbServer({ getBytes: () => appdb.exportBytes() });
  fullDbMirrorServer = started;
  // Advertise over mDNS so the phone can discover this Mac even if the QR's baked-in IP is unroutable.
  startSyncAdvertisement(started);

  const qrDataUrl = started.deepLink
    ? await QRCode.toDataURL(started.deepLink, { margin: 1, width: 320 })
    : null;

  started.done
    .then((reason) => {
      fullDbMirrorServer = null;
      stopSyncAdvertisement();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('handoff-done', { reason });
      }
    })
    .catch(() => {});

  return { host: started.host, port: started.port, deepLink: started.deepLink, qrDataUrl };
});

// "Sync devices" (non-destructive union), DESKTOP as the code-shower. Serve THIS Mac's DB as the JSON
// snapshot (mode=syncdevices) so the PHONE — which owns the tested merge engine in its app-view —
// pulls it, unions it with the phone DB, resolves any circle conflicts, and applies the union. The
// desktop deliberately does NOT run the merge itself (no Node re-implementation): after the phone holds
// the union, the desktop converges by pulling the phone's (now-merged) DB via the existing full-DB
// hydrate, which is non-destructive in effect since the phone's DB is a superset of this Mac's.
//
// REUSABLE (multi-sync): the dedicated Sync-devices overlay now shows the SAME always-on, reusable QR
// as Connect-sources — one shared server + persisted token via `ensureReusableSyncServer()` — instead
// of minting a single-use code that died after the first fetch/converge/timeout and regenerated on
// reopen. So ONE code supports MANY phone scans/converges, and closing + reopening the overlay never
// invalidates a previously-shown code (the server is not torn down on overlay close — see
// `sync-devices-stop`). The closed-loop converge (each scan → runDesktopConverge → progress/toast/
// backup) fires for every scan against the still-live token. The reusable server also advertises over
// mDNS (started inside `ensureReusableSyncServer`) so a paired phone's call-home can rediscover it.
ipcMain.handle('sync-devices-serve', async () => {
  // The user explicitly opened the Pair-devices overlay — an ACTIVE PAIRING. Mark it so a phone DB
  // received in the next few minutes announces its completion (confirming the pair), while routine
  // background reconciles outside this window stay silent. See `isPairingSessionActive`.
  lastPairDevicesOverlayAt = Date.now();
  // Desktop pairing funnel (intent): the user opened the dedicated Pair-devices overlay and is being
  // shown the QR. This is the first step of the desktop funnel (app_opened → here → sync_started →
  // paired). The always-on Connect-sources QR (`connect-sync-serve`) is deliberately NOT counted — it
  // renders eagerly at boot, so it isn't a reliable "the user is pairing right now" signal, the same
  // reason it doesn't arm `isPairingSessionActive`.
  captureAppViewEvent('desktop_pair_qr_shown');
  const started = await ensureReusableSyncServer();
  return reusableSyncQrPayload(started);
});

// "Sync devices" (non-destructive union), DESKTOP as the PULLER (the Mac pastes the phone's link). The
// webview can't CORS-fetch the phone, so Node pulls the phone's JSON snapshot here and returns it; the
// renderer hands it to the app-view's `__dunbarSyncDevices` bridge, which runs the SAME merge engine +
// CircleConflictResolver and applies the union to appdb (through the sql.js IPC). Returns the peer coords
// so the renderer can trigger the return hop once the app-view is done.
ipcMain.handle('sync-devices-pull', async (_event, params = {}) => {
  const { host, port, token } = params.link ? dbSync.parseHandoffLink(params.link) : params;
  const snapshotJson = await dbSync.fetchSyncSnapshot({ host, port, token });
  return { snapshotJson, peer: { host, port, token } };
});

// Return hop for the PULLER direction: once the app-view has applied the union to appdb, serve THIS
// Mac's (now-merged) snapshot and ask the phone to converge by pulling it. The phone's Sync devices
// server answers `/sync-converge`, pulls our `/sync-snapshot.json` union, and re-merges (idempotent,
// pinned circles) so it lands on the same union. Single-use serve: it tears down after the phone pulls.
ipcMain.handle('sync-devices-converge-peer', async (_event, peer = {}) => {
  closeFullDbMirrorServer();
  const started = await dbServe.startFullDbServer({
    getBytes: () => appdb.exportBytes(),
    getSnapshotJson: () => appdb.readSnapshotJson(),
  });
  fullDbMirrorServer = started;
  started.done
    .then(() => {
      fullDbMirrorServer = null;
    })
    .catch(() => {});

  if (!started.host) {
    return { ok: false, reason: 'no-lan' };
  }
  const ok = await dbSync.requestPeerConverge(
    { host: peer.host, port: peer.port, token: peer.token },
    { host: started.host, port: started.port, token: started.token },
  );
  return { ok };
});

// Called by the renderer when the dedicated Sync devices overlay closes. It tears down only any
// SINGLE-USE mirror server (`fullDbMirrorServer` — e.g. a lingering paste-link return hop from
// `sync-devices-converge-peer`) + its mDNS advertisement, so an unscanned single-use server doesn't
// linger on the LAN until its timeout. It intentionally does NOT touch the always-on REUSABLE sync
// server behind the overlay QR (that lives in `reusableSyncServer` and only ends on quit), so closing
// and reopening the overlay never invalidates a previously-shown code — the same QR keeps working for
// repeated phone scans. Idempotent when nothing single-use is running.
ipcMain.handle('sync-devices-stop', async () => {
  closeFullDbMirrorServer();
  return { ok: true };
});

// ALWAYS-ON, REUSABLE Sync-devices QR for the Connect-sources panel. Shares the SAME reusable server +
// persisted token as the dedicated Sync-devices overlay via `ensureReusableSyncServer()` (see its doc
// for the idempotency, permission, mDNS, and security-tradeoff notes), so both entry points render the
// same byte-identical QR that stays valid across multiple phone scans and across reopening the panel.
ipcMain.handle('connect-sync-serve', async () => {
  const started = await ensureReusableSyncServer();
  return reusableSyncQrPayload(started);
});

// ── Left-rail invite (bottom of the .sidenav): an App Store QR that becomes a "Share Dunbar" badge
//    once a phone is paired. All three handlers below are permission-free and read no other-app data. ──

// Render the App Store listing as an OFFLINE PNG data URL (via the bundled `qrcode` npm dep — the SAME
// generator the pairing/sync QRs use, so no new dependency and no remote image service). Encodes the
// locale-neutral URL so a scan opens the scanner's own App Store storefront. `margin:1` keeps a tight
// quiet zone; the renderer sits it on a fixed light card so its dark modules stay legible in dark mode.
ipcMain.handle('get-app-store-qr', async () => {
  try {
    const qrDataUrl = await QRCode.toDataURL(APP_STORE_URL, { margin: 1, width: 320 });
    return { qrDataUrl, url: APP_STORE_URL };
  } catch (err) {
    return { qrDataUrl: null, url: APP_STORE_URL, error: describeError(err) };
  }
});

// Has a phone paired with this Mac? Durable, permission-free proof: at least one phone snapshot exists
// under userData/backups (written on every converge/push BEFORE hydrate — see lib/phoneBackup.js). The
// renderer polls this to swap the rail QR for the Share badge; a missing/unreadable dir → not paired.
ipcMain.handle('get-pairing-state', async () => {
  let names = [];
  try {
    names = fs.readdirSync(phoneBackupDir());
  } catch {
    // no backups directory yet (never paired) — treat as unpaired, never throw
  }
  return { paired: pairedFromSnapshotNames(names) };
});

// Copy arbitrary text to the OS clipboard for the renderer (the sandboxed page can't reach Electron's
// clipboard directly). Used by the "Share Dunbar" badge to put the App Store link on the clipboard.
ipcMain.handle('copy-text', async (_event, text) => {
  try {
    clipboard.writeText(String(text == null ? '' : text));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
});
