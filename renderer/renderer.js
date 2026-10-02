'use strict';

// Renderer: pure UI. All privileged work happens in main via the `window.dunbar` bridge.

// ── Crash reporting ─────────────────────────────────────────────────────────
// Installed FIRST, before any other statement in this file, so a throw while the rest of the module
// is evaluating is still caught — that failure mode (a blank window, nothing in any log) is precisely
// the one this exists for. main's `uncaughtException` handler cannot see a sandboxed page's errors.
//
// This forwards; it does not decide. The consent gate (Settings ▸ Privacy ▸ Diagnostics, on by
// default), the scrubbers and the per-run budget all live in main (lib/errorReport), so nothing is
// transmitted merely because these listeners fired. The Error is flattened to three plain strings
// because contextBridge cannot clone an Error, and because those three ARE the whole allowed payload.
(() => {
  const forward = (origin, value) => {
    try {
      if (!window.dunbar || typeof window.dunbar.reportRendererError !== 'function') return;
      const err = value instanceof Error ? value : null;
      window.dunbar.reportRendererError({
        origin,
        name: err ? err.name : 'NonError',
        message: err ? err.message : String(value),
        stack: err && typeof err.stack === 'string' ? err.stack : '',
      });
    } catch {
      // An error handler that can itself throw is worse than no error handler.
    }
  };
  window.addEventListener('error', (event) => forward('renderer.error', event.error ?? event.message));
  window.addEventListener('unhandledrejection', (event) => forward('renderer.rejection', event.reason));
})();

// Every source the checklist shows, all inside the one "Import from this Mac" card:
//   - `db`         iMessage + WhatsApp read a local DB (Phase 1), Full-Disk-Access-gated.
//   - `mail`       Apple Mail body mining (Assistant source): a checkbox-less opt-in "connection"
//                  (renderMailRow) with a local-coverage readout, FDA-gated. Distinct from `email`.
//   - `archive`    Instagram + Facebook — the user picks a Meta "Download Your Information" ZIP/folder
//                  (Phase 2). Archive rows carry short guided steps for the "Request my data" flow.
//   - `contacts`   this Mac's AddressBook (Full-Disk-Access-gated like the DB sources).
//   - `spreadsheet` a CSV the user exported elsewhere — needs a file pick before it can be included.
//   - `email`      IMAP (headers-only, on-device): the user connects with server + email + an
//                  app-specific password; staged in-session and folded into the batch import.
//   - Calendar is split into TWO standalone top-level rows (no accordion):
//       • Apple Calendar (id 'calendar', kind 'db') — the existing local macOS Calendar store import
//         (a `db` source, FDA-gated), keeping its checkbox/"Ready" status/import behavior unchanged.
//       • Google Calendar (id 'gcal', kind 'gcal') — a real "Connect" button (NOT a batch checkbox):
//         it runs the desktop loopback + PKCE OAuth in main and forwards the tokens to the app view's
//         EXISTING importGoogleCalendar path, reusing the same flow the in-app connect uses (never a
//         duplicate importer). See renderGcalRow / onConnectGcal.
const CATALOG = [
  { id: 'imessage', label: 'iMessage / SMS', kind: 'db' },
  { id: 'whatsapp', label: 'WhatsApp', kind: 'db' },
  {
    // Apple Mail body mining (Assistant source, Option A): a STANDARD connection row (kind 'mail')
    // that opts the Assistant's on-device Discover into reading the email Apple Mail has ALREADY
    // downloaded to this Mac (~/Library/Mail), Full-Disk-Access-gated. It uses the SHARED checkbox +
    // logo + label + inline-ⓘ layout (renderMailRow, dispatched like the db rows) — the leading
    // checkbox is the persistent opt-in toggle; the row shows Ready + an available-email count; and
    // ALL the coverage detail + Gmail/Mail actions live in the inline ⓘ popover. DISTINCT from the
    // headers-only IMAP "Email" row below (which never reads bodies and needs a password). Nothing is
    // uploaded; mail is read from the local Mail.app store only. See lib/mailCandidates / lib/mailCoverage.
    //
    // No `steps` here: renderMailRow builds a RICH ⓘ (live coverage figure + caveat + actions) instead
    // of the static one-liner the shared path would render from `steps`.
    id: 'mail',
    label: 'Mail',
    kind: 'mail',
  },
  {
    // Phone calls read the Mac's Call History (incl. Continuity/iPhone-relayed calls). It uses the same
    // FDA-gated availability treatment as the `db` sources (renderDbRow), but its own `kind` so it is
    // NOT swept into selectedDbSources() → importFromMac/mergeContacts: calls only enrich/anchor
    // EXISTING people via touchpoints, never create a person. Its own import branch runs importCallHistory.
    id: 'callhistory',
    label: 'Phone calls',
    kind: 'callhistory',
    steps:
      'Reads your Mac’s call history — including calls made or received on your iPhone via Continuity ' +
      '— to update when you last connected with each contact. Counts a call the same as a text; uses ' +
      'the same Full Disk Access you grant above, and never stores any call content.',
  },
  {
    // Apple (local Mac) Calendar — a standalone top-level `db` row (formerly the "Desktop" sub-option
    // of the Calendar accordion). It keeps id 'calendar' + data-kind="db", so renderDbRow's per-source
    // availability + "No Calendar data found" messaging and its inclusion in selectedDbSources() /
    // setActionsEnabled() / the import batch are all UNCHANGED from before.
    id: 'calendar',
    label: 'Apple Calendar',
    kind: 'db',
    steps:
      'Reads the people you meet with from your Mac’s Calendar (small meetings only, never big ' +
      'all-hands). Uses the same Full Disk Access you grant above; nothing leaves your Mac.',
  },
  {
    // Google Calendar — a standalone top-level row (formerly the accordion's second sub-option). It is
    // NOT a batch "check → Import" source: connecting is an INTERACTIVE OAuth action that imports on its
    // own, so the row carries a dedicated "Connect" button (no checkbox) instead. `kind: 'gcal'` is a
    // dispatch marker so renderSources builds it via renderGcalRow. See renderGcalRow / onConnectGcal.
    id: 'gcal',
    label: 'Google Calendar',
    kind: 'gcal',
    steps:
      'Connect Google Calendar with Google sign-in — this opens your browser to grant read-only ' +
      'access. Dunbar reads your meetings to find the people you meet with and keeps them updated ' +
      'in the background. Or use Apple Calendar above to import your Mac’s Calendar instead.',
  },
  {
    id: 'contacts',
    label: 'Contacts',
    kind: 'contacts',
    steps:
      'Reads the names, phone numbers, emails and photos in your Mac’s Contacts app. Uses the same ' +
      'Full Disk Access you grant above; nothing leaves your Mac.',
  },
  {
    id: 'instagram',
    label: 'Instagram',
    kind: 'archive',
    steps:
      'Request my data → Instagram Accounts Center → Download your information. ' +
      'Pick Messages, set format to JSON (not HTML) and date range to All time, then request.',
  },
  {
    id: 'facebook',
    label: 'Facebook',
    kind: 'archive',
    steps:
      'Request my data → Facebook Settings & privacy → Accounts Center → Your information and ' +
      'permissions → Download your information. Pick Messages, set format to JSON (not HTML) and ' +
      'date range to All time, then request.',
  },
  {
    id: 'linkedin',
    label: 'LinkedIn',
    kind: 'linkedin',
    steps:
      'On LinkedIn: Settings ▸ Data privacy ▸ Get a copy of your data ▸ choose the larger archive ' +
      '(so Connections, messages and Profile are all included), then Request archive. LinkedIn ' +
      'emails you a .zip (often within minutes, up to ~24h). Download it, then pick it here — your ' +
      'connections become contacts and your 1:1 message history fills in when you last talked.',
  },
  {
    id: 'spreadsheet',
    label: 'Spreadsheet',
    kind: 'spreadsheet',
    steps:
      'Import a .csv you exported from another app (columns like name, email, phone, birthday, ' +
      'mailing address, notes). Have an Excel file? Save it as CSV first. ' +
      'Use “Download template” for a sample with the exact columns.',
  },
  {
    id: 'email',
    label: 'Email',
    kind: 'email',
    steps:
      'Connect an email account to pull contacts from the people you email most. Reads only ' +
      'message headers (who and when) over a secure connection — never message contents. Use an ' +
      'app-specific password; it’s used only for this session and never saved.',
  },
];

// Per-source brand/system logo shown in a colored rounded-square badge beside each row label, so the
// desktop import panel matches the mobile connect-sources rows. The SVGs are vendored locally under
// `renderer/assets/logos/` (no runtime network fetch) and the colors mirror the mobile badge palette
// in `dunbar-app/src/app/onboarding/connect-sources.tsx`. Marks are Simple Icons v16.27.0 (WhatsApp,
// Instagram, Facebook, Gmail→Email, Google Sheets→Spreadsheet, Google Calendar→Calendar); iMessage
// and Contacts use generic system glyphs (no Apple marks) — see renderer/assets/logos/SOURCES.md.
const SOURCE_LOGOS = {
  imessage: { file: 'imessage.svg', color: '#34DA50' },
  whatsapp: { file: 'whatsapp.svg', color: '#25D366' },
  callhistory: { file: 'phone.svg', color: '#30B94D' },
  calendar: { file: 'googlecalendar.svg', color: '#7C8B6B' },
  // Google Calendar reuses the same vendored calendar mark, but in Google Calendar's blue so the
  // standalone Google Calendar row reads distinctly from the (Apple) Calendar row above it.
  gcal: { file: 'googlecalendar.svg', color: '#4285F4' },
  contacts: { file: 'contacts.svg', color: '#C0714B' },
  // Apple Mail row — a generic envelope glyph (NOT Apple's mark, like contacts/imessage) on a mail-blue
  // tile, kept visually distinct from the Gmail-marked headers-only "Email" row below.
  mail: { file: 'mail.svg', color: '#3A76F0' },
  instagram: { file: 'instagram.svg', color: '#E1306C' },
  facebook: { file: 'facebook.svg', color: '#1877F2' },
  linkedin: { file: 'linkedin.svg', color: '#0A66C2' },
  spreadsheet: { file: 'googlesheets.svg', color: '#3F8E7D' },
  email: { file: 'gmail.svg', color: '#B5635A' },
};

/** Build the colored rounded-square logo badge for a source row (decorative — the label names it). */
function sourceLogo(src) {
  const spec = SOURCE_LOGOS[src.id];
  if (!spec) return null;
  const badge = document.createElement('span');
  badge.className = 'source-logo';
  badge.style.backgroundColor = spec.color;
  const img = document.createElement('img');
  img.src = `assets/logos/${spec.file}`;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  badge.append(img);
  return badge;
}

const els = {
  sourceList: document.getElementById('source-list'),
  importMac: document.getElementById('import-mac'),
  status: document.getElementById('status'),
  counts: document.getElementById('counts'),
  continueCircles: document.getElementById('continue-circles'),
  // Onboarding-only nav affordances (Back → previous onboarding step; Skip → Circles). Hidden unless
  // the panel is opened from the onboarding handoff (openConnect(true)); never shown from Settings.
  onboardingBack: document.getElementById('onboarding-back'),
  skipOnboarding: document.getElementById('skip-onboarding'),
  // Sync devices overlay (dedicated, separate from Connect & Sync): the auto-started QR + its status/
  // error affordances, plus the reverse paste-link fallback (Flow D).
  syncOverlay: document.getElementById('sync-overlay'),
  handoff: document.getElementById('handoff'),
  qr: document.getElementById('qr'),
  noLan: document.getElementById('no-lan'),
  syncDevicesStatus: document.getElementById('sync-devices-status'),
  syncError: document.getElementById('sync-error'),
  syncErrorText: document.getElementById('sync-error-text'),
  syncRetry: document.getElementById('sync-retry'),
  syncPasteInput: document.getElementById('sync-paste-input'),
  syncPasteSubmit: document.getElementById('sync-paste-submit'),
  syncPasteStatus: document.getElementById('sync-paste-status'),
  // Always-on, REUSABLE phone-sync QR living in the Connect sources overlay (its own elements so it
  // never collides with the dedicated Sync devices overlay's #qr/#handoff).
  connectHandoff: document.getElementById('connect-handoff'),
  connectQr: document.getElementById('connect-qr'),
  connectNoLan: document.getElementById('connect-no-lan'),
  connectSyncStatus: document.getElementById('connect-sync-status'),
  // "No Dunbar on your phone yet?" install helper on the Pair-with-your-phone panel: a small App Store
  // QR + a link to the listing, so a user without the app can install then re-scan the pairing QR.
  connectAppstoreQr: document.getElementById('connect-appstore-qr'),
  connectAppstoreLink: document.getElementById('connect-appstore-link'),
  suppressionsSync: document.getElementById('suppressions-sync'),
  // Bottom-of-rail invite: a 3-state CTA — "Set up Assistant" (Assistant not set up), the App Store QR
  // (set up, unpaired), and the "Share Dunbar" badge (set up, paired). One shows at a time;
  // renderRailInvite() picks via the pure DunbarRailBadge.selectRailCta({ paired, assistantSetUp, ... }).
  railInvite: document.querySelector('.rail-invite'),
  railSetup: document.getElementById('rail-setup'),
  railQr: document.querySelector('.rail-qr[data-rail-mode="qr"]'),
  railQrImg: document.getElementById('rail-qr-img'),
  // Step ② of the unpaired invite: the Mac's reusable pairing QR (from connectSyncServe) + its no-LAN
  // note. The rail only DISPLAYS what main hands it — it never builds the pairing token/link itself.
  railPairQrImg: document.getElementById('rail-pair-qr-img'),
  railPairNoLan: document.getElementById('rail-pair-no-lan'),
  railShare: document.getElementById('rail-share'),
  railPreviewHint: document.getElementById('rail-preview-hint'),
  fdaIndicator: document.getElementById('fda-indicator'),
  fdaGrant: document.getElementById('fda-grant'),
  fdaNote: document.getElementById('fda-note'),
  emailConnect: document.getElementById('email-connect'),
  emailForm: document.getElementById('email-form'),
  emailProvider: document.getElementById('email-provider'),
  emailHost: document.getElementById('email-host'),
  emailPort: document.getElementById('email-port'),
  emailUser: document.getElementById('email-user'),
  emailPass: document.getElementById('email-pass'),
  emailAspHelp: document.getElementById('email-asp-help'),
  emailAspSteps: document.getElementById('email-asp-steps'),
  emailAspLink: document.getElementById('email-asp-link'),
  emailError: document.getElementById('email-error'),
  emailCancel: document.getElementById('email-cancel'),
  emailCancel2: document.getElementById('email-cancel-2'),
  // Chrome-level toast stack (outside #views, so it survives every overlay open/close). `toastRegion`
  // is the bottom-right stack (sync + Assistant progress + import readout); `toastRegionCenter` is the
  // centered-popup placement for the same toast component (showToast placement:'center').
  toastRegion: document.getElementById('toast-region'),
  toastRegionCenter: document.getElementById('toast-region-center'),
  toastRegionBottomCenter: document.getElementById('toast-region-bottom-center'),
  // Assistant view (WS-A chrome shell): the overlay + its prereq rows, selectors, and actions.
  assistantView: document.getElementById('view-assistant'),
  assistantAiDesc: document.getElementById('assistant-req-ai-desc'),
  assistantAiControls: document.getElementById('assistant-req-ai-controls'),
  assistantFdaDesc: document.getElementById('assistant-req-fda-desc'),
  assistantFdaControls: document.getElementById('assistant-req-fda-controls'),
  assistantModelProvider: document.getElementById('assistant-model-provider'),
  assistantReviewMode: document.getElementById('assistant-review-mode'),
  assistantScanScope: document.getElementById('assistant-scan-scope'),
  assistantAutoRequest: document.getElementById('assistant-auto-request'),
  assistantAutoRequestHint: document.getElementById('assistant-auto-request-hint'),
  // Assistant settings accordion: the heading toggles the reqs + fields body (open by default).
  assistantSettingsAccordion: document.getElementById('assistant-settings-accordion'),
  assistantSettingsToggle: document.getElementById('assistant-settings-toggle'),
  assistantSettingsBody: document.getElementById('assistant-settings-body'),
  // Connect an AI client (MCP) card: a click-to-expand disclosure, MINIMIZED by default.
  assistantMcp: document.getElementById('assistant-mcp'),
  assistantMcpToggle: document.getElementById('assistant-mcp-toggle'),
  assistantMcpCollapse: document.getElementById('assistant-mcp-collapse'),
  // The former Search/Request description cards were removed; these ids no longer exist in the DOM
  // (getElementById → null). Every read is guarded with `if (els.assistantDiscover)` etc., so the
  // legacy gating/job code no-ops safely. The Search PILL below is now the live entry point + gate
  // surface (see setSearchPillGate / updateAssistantDiscoverGate).
  assistantDiscover: document.getElementById('assistant-discover'),
  assistantDiscoverHint: document.getElementById('assistant-discover-hint'),
  assistantRequestInfo: document.getElementById('assistant-request-info'),
  // Quick-action pills beside the chat input (the real Search/Request entry points).
  assistantChatToolSearch: document.getElementById('assistant-chat-tool-search'),
  assistantChatToolRequest: document.getElementById('assistant-chat-tool-request'),
  // Provider sub-UI (WS-D): MLX one-click download + BYO local-endpoint config.
  assistantMlxStatus: document.getElementById('assistant-mlx-status'),
  assistantMlxDetail: document.getElementById('assistant-mlx-detail'),
  assistantMlxControls: document.getElementById('assistant-mlx-controls'),
  assistantMlxProgress: document.getElementById('assistant-mlx-progress'),
  assistantMlxProgressFill: document.getElementById('assistant-mlx-progress-fill'),
  assistantMlxProgressLabel: document.getElementById('assistant-mlx-progress-label'),
  assistantByoConfig: document.getElementById('assistant-byo-config'),
  assistantByoEndpoint: document.getElementById('assistant-byo-endpoint'),
  assistantByoModel: document.getElementById('assistant-byo-model'),
  assistantByoTest: document.getElementById('assistant-byo-test'),
  // Cloud provider UI (WS-D): the Model cell of the 2×2 grid doubles as the per-provider model picker.
  // For cloud providers it lists their models live; for on-device providers it shows a single fixed,
  // disabled entry. The cloud data-egress warning is raised as a persistent toast (showCloudToast),
  // not shown inline. Detection runs automatically on settings open.
  assistantCloudModelSelect: document.getElementById('assistant-cloud-model-select'),
  assistantModelHint: document.getElementById('assistant-model-hint'),
  assistantByoDetail: document.getElementById('assistant-byo-detail'),
  assistantByoWarning: document.getElementById('assistant-byo-warning'),
  assistantByoWarningText: document.getElementById('assistant-byo-warning-text'),
  assistantByoAllow: document.getElementById('assistant-byo-allow'),
  // Discover results (WS-E): progress bar + per-contact review list.
  assistantResults: document.getElementById('assistant-results'),
  assistantProgressPanel: document.getElementById('assistant-progress-panel'),
  assistantHouseholdPrompt: document.getElementById('assistant-household-prompt'),
  assistantHouseholdSetup: document.getElementById('assistant-household-setup'),
  assistantHouseholdSkip: document.getElementById('assistant-household-skip'),
  assistantProgressTitle: document.getElementById('assistant-progress-title'),
  // The inline Discover progress bar + count label were removed from the results card (the persistent
  // progress toast already carries them), so these three ids no longer exist in the DOM (→ null). Every
  // read in updateAssistantScanProgress is guarded with `if (…)`, so those updates safely no-op.
  assistantScanProgressBar: document.getElementById('assistant-scan-progress-bar'),
  assistantScanProgressFill: document.getElementById('assistant-scan-progress-fill'),
  assistantScanProgressLabel: document.getElementById('assistant-scan-progress-label'),
  assistantCancelScan: document.getElementById('assistant-cancel-scan'),
  assistantErrorPanel: document.getElementById('assistant-error-panel'),
  assistantErrorDetail: document.getElementById('assistant-error-detail'),
  assistantErrorClear: document.getElementById('assistant-error-clear'),
  assistantReviewPanel: document.getElementById('assistant-review-panel'),
  assistantReviewSummary: document.getElementById('assistant-review-summary'),
  assistantReviewList: document.getElementById('assistant-review-list'),
  assistantReviewEmpty: document.getElementById('assistant-review-empty'),
  assistantClearScan: document.getElementById('assistant-clear-scan'),
  // X dismiss in the review-panel header — clears the staged run (→ idle) so the results collapse.
  assistantReviewDismiss: document.getElementById('assistant-review-dismiss'),
  // Text-back review (WS-F): the confirm-then-apply card surfacing answers friends texted back.
  assistantTextback: document.getElementById('assistant-textback'),
  assistantTextbackHeading: document.getElementById('assistant-textback-heading'),
  assistantTextbackSummary: document.getElementById('assistant-textback-summary'),
  assistantTextbackList: document.getElementById('assistant-textback-list'),
  // "Updated friends": the running list of friends who responded + had their details saved (accepted).
  // Assistant "Recently updated": friends whose info_updated_at was stamped by a completed friend-update.
  assistantRecentlyUpdated: document.getElementById('assistant-recently-updated'),
  assistantRecentlyUpdatedSummary: document.getElementById('assistant-recently-updated-summary'),
  assistantRecentlyUpdatedList: document.getElementById('assistant-recently-updated-list'),
  assistantNavtab: document.querySelector('.navtab[data-view="assistant"]'),
};

// ── Toasts ────────────────────────────────────────────────────────────────────────────────────────
// A reusable, overlay-INDEPENDENT notification stack in the desktop chrome. It exists because the
// phone↔Mac converge finishes asynchronously: the result used to be a status line inside the Sync
// devices overlay, which most people have already closed by the time the Mac finishes pulling — so a
// completed (or failed) sync was effectively invisible.
//
// Message content is PLUGGABLE by design: a toast takes a composed `{ kind, title, body, details }`
// (built by lib/syncNotify.js in main and shipped over IPC) and renders whatever it's given — the
// headline plus one line per `details` entry. Nothing about people/touchpoints/circles is hardcoded
// here, so new summary lines need no change in this file.

/** Auto-dismiss fallback when a message doesn't carry `dismissAfterMs` (mirrors syncNotify's policy:
 *  successes retire on their own, failures are actionable and persist until dismissed). */
const TOAST_FALLBACK_MS = { success: 8000, error: 0 };
const TOAST_ICON = { success: '✓', error: '!' };
const TOAST_LEAVE_MS = 200;

// key -> { el, timer, remaining, startedAt }. A key identifies a REPLACEABLE slot: a second sync
// result supersedes the first instead of stacking a near-identical card.
const liveToasts = new Map();

/** Remove a toast (animating out) and forget its slot. Safe to call twice. */
function dismissToast(key) {
  const entry = liveToasts.get(key);
  if (!entry) return;
  liveToasts.delete(key);
  if (entry.timer) clearTimeout(entry.timer);
  entry.el.classList.add('toast--leaving');
  setTimeout(() => entry.el.remove(), TOAST_LEAVE_MS);
}

/** (Re)arm a toast's auto-dismiss countdown. `remaining <= 0` means "persist until dismissed". */
function armToastTimer(key) {
  const entry = liveToasts.get(key);
  if (!entry || entry.remaining <= 0) return;
  entry.startedAt = Date.now();
  entry.timer = setTimeout(() => dismissToast(key), entry.remaining);
}

/** Pause the countdown while the user is reading/interacting (hover or keyboard focus). */
function pauseToastTimer(key) {
  const entry = liveToasts.get(key);
  if (!entry || !entry.timer) return;
  clearTimeout(entry.timer);
  entry.timer = null;
  entry.remaining = Math.max(0, entry.remaining - (Date.now() - entry.startedAt));
  // A fully-elapsed countdown must not become "persist forever" on the next resume.
  if (entry.remaining === 0) entry.remaining = 1;
}

/**
 * Show a toast in the desktop chrome.
 *
 * @param {{
 *   kind?: 'success'|'error',
 *   title?: string,
 *   body?: string,
 *   details?: string[],
 *   dismissAfterMs?: number,
 *   key?: string,
 *   placement?: 'center'|'bottom-center',
 *   onClick?: () => void,
 *   onClose?: () => void,
 *   closeLabel?: string,
 * }} message  Composed message (see lib/syncNotify.js `composeSyncMessage`). `placement:'center'`
 *   renders the card in the centered-popup region; `placement:'bottom-center'` renders it centered along
 *   the window's bottom edge; anything else uses the bottom-right stack. `details` renders one
 *   line per entry under the body — the seam for additional sync reporting. `onClick` makes the whole
 *   card activatable (click / Enter / Space) → runs the handler then dismisses (used by the Assistant
 *   "ready" toast to jump to review). `onClose` overrides what the ✕ does (e.g. cancel a running job
 *   instead of merely dismissing); `closeLabel` sets its accessible name.
 * @returns {() => void} dismiss handle
 */
function showToast(message) {
  const msg = message || {};
  // Route by placement — all three regions render the SAME card/animation/dismiss logic; only the
  // fixed container anchor differs. `center` = middle popup; `bottom-center` = centered bottom strip;
  // default = bottom-right stack.
  let region = els.toastRegion;
  if (msg.placement === 'center' && els.toastRegionCenter) region = els.toastRegionCenter;
  else if (msg.placement === 'bottom-center' && els.toastRegionBottomCenter) region = els.toastRegionBottomCenter;
  const kind = msg.kind === 'error' ? 'error' : 'success';
  const key = msg.key || 'default';
  if (!region) return () => {};
  // Replace any previous toast in this slot outright (no animation) so the new one reads as the
  // current truth rather than the second of two contradictory cards.
  const previous = liveToasts.get(key);
  if (previous) {
    if (previous.timer) clearTimeout(previous.timer);
    previous.el.remove();
    liveToasts.delete(key);
  }

  const el = document.createElement('div');
  el.className = `toast toast--${kind} toast--entering`;
  // Errors are assertive (they're actionable and the user may be about to act on stale info);
  // successes ride the region's polite live setting.
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');

  const icon = document.createElement('span');
  icon.className = 'toast-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = TOAST_ICON[kind];

  const content = document.createElement('div');
  content.className = 'toast-content';
  if (msg.title) {
    const title = document.createElement('p');
    title.className = 'toast-title';
    title.textContent = msg.title;
    content.append(title);
  }
  if (msg.body) {
    const body = document.createElement('p');
    body.className = 'toast-body';
    body.textContent = msg.body;
    content.append(body);
  }
  const details = Array.isArray(msg.details) ? msg.details.filter(Boolean) : [];
  if (details.length) {
    const list = document.createElement('ul');
    list.className = 'toast-details';
    details.forEach((line) => {
      const li = document.createElement('li');
      li.textContent = line;
      list.append(li);
    });
    content.append(list);
  }

  // Secondary progress bar (e.g. the LinkedIn import running below the Mac-source readout lines).
  // Reuses the shared `.toast-progress` styling; its label is caller-supplied text (not the sync
  // percent copy). Distinct from `progressBar` below, which owns the whole card for phone-sync.
  if (msg.subProgress) {
    const label = document.createElement('p');
    // `toast-subprogress-label` pins this line to the SAME font-size/color as the `.toast-details`
    // tally lines above it (iMessage/WhatsApp/Calendar/…) — plain `.toast-body` renders a size larger.
    label.className = 'toast-body toast-subprogress-label';
    content.append(label);
    const track = document.createElement('div');
    track.className = 'toast-progress toast-progress-track';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', msg.subProgress.label || 'Import progress');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    const fill = document.createElement('div');
    fill.className = 'toast-progress-fill';
    track.append(fill);
    content.append(track);
    applyProgressBar(track, fill, label, msg.subProgress.progress, () => msg.subProgress.label || '');
  }

  // Progress variant: a determinate/indeterminate bar under the title, updated IN PLACE on later ticks
  // (see updateSyncProgressToast) so a running transfer doesn't recreate/flash the card each tick. The
  // body line doubles as the accessible percent label.
  if (msg.progressBar) {
    el.classList.add('toast--progress');
    const label = document.createElement('p');
    label.className = 'toast-body';
    content.append(label);
    const track = document.createElement('div');
    track.className = 'toast-progress toast-progress-track';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', msg.progressLabel || 'Reading your phone’s data');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    const fill = document.createElement('div');
    fill.className = 'toast-progress-fill';
    track.append(fill);
    content.append(track);
    applyProgressBar(track, fill, label, msg.progress, msg.describeProgress);
  }

  // A clickable card (e.g. the Assistant "ready" toast) reads as a button to assistive tech and lands
  // keyboard focus on the content, so it activates with click / Enter / Space. The ✕ stays a separate
  // control: a click on it is excluded below so dismissing never also fires the card action.
  if (typeof msg.onClick === 'function') {
    el.classList.add('toast--clickable');
    content.setAttribute('role', 'button');
    content.setAttribute('tabindex', '0');
    const activate = () => {
      msg.onClick();
      dismissToast(key);
    };
    el.addEventListener('click', (e) => {
      if (e.target.closest('.toast-close')) return;
      activate();
    });
    content.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activate();
      }
    });
  }

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'icon-btn toast-close';
  close.setAttribute('aria-label', msg.closeLabel || `Dismiss: ${msg.title || 'notification'}`);
  close.textContent = '✕';
  // `onClose` lets a caller repurpose the ✕ (e.g. cancel a running Discover job); it owns the teardown
  // (the resulting state change dismisses the toast), so we don't also auto-dismiss here.
  close.addEventListener('click', () => {
    if (typeof msg.onClose === 'function') msg.onClose();
    else dismissToast(key);
  });

  el.append(icon, content, close);
  region.append(el);
  // Next frame: drop the entering class so the CSS transition runs from its start state.
  requestAnimationFrame(() => el.classList.remove('toast--entering'));

  const dismissAfterMs = Number.isFinite(msg.dismissAfterMs)
    ? msg.dismissAfterMs
    : TOAST_FALLBACK_MS[kind];
  liveToasts.set(key, { el, timer: null, remaining: dismissAfterMs, startedAt: Date.now() });
  armToastTimer(key);

  // Don't yank a toast out from under someone reading it or tabbing to its dismiss button.
  el.addEventListener('mouseenter', () => pauseToastTimer(key));
  el.addEventListener('focusin', () => pauseToastTimer(key));
  el.addEventListener('mouseleave', () => armToastTimer(key));
  el.addEventListener('focusout', (e) => {
    if (!el.contains(e.relatedTarget)) armToastTimer(key);
  });

  return () => dismissToast(key);
}

/** Every device-sync result shares one toast slot, so a retry REPLACES the previous card instead of
 *  leaving two contradictory sync messages stacked on screen. */
function showSyncToast(message) {
  return showToast({ ...message, key: 'sync' });
}

// ── Sync transfer progress ─────────────────────────────────────────────────────────────────────────
// While the Mac pulls the phone's DB during a converge, main forwards throttled byte progress (the
// pure `{ indeterminate, percent, received, total }` shape). We render it in a single place: a
// progress toast in the always-visible 'sync' slot (the redundant in-window overlay bar was removed).
// It resolves cleanly into the completion state: the success/failure toast REPLACES the 'sync' slot,
// so a failed transfer never leaves a stuck bar.

/**
 * Apply a determinate/indeterminate state to a progressbar (track + fill + optional label). Used by
 * the progress toast so it reads accessibly: a known percent sets the fill width + `aria-valuenow`;
 * an unknown total drops `aria-valuenow` and shows a sweeping indeterminate bar via the
 * `progress--indeterminate` class.
 *
 * `describe(percent|null)` is an optional label builder so a non-sync caller (the Assistant Discover
 * toast) can supply its own copy; it defaults to the phone-sync wording.
 */
function applyProgressBar(track, fill, label, progress, describe) {
  if (!track || !fill) return;
  const percent = progress && typeof progress.percent === 'number' ? progress.percent : null;
  const indeterminate = !progress || progress.indeterminate || percent === null;
  const labelFor = typeof describe === 'function'
    ? describe
    : (pct) => (pct === null ? 'Reading your phone’s data…' : `Reading your phone’s data… ${pct}%`);
  if (indeterminate) {
    track.classList.add('progress--indeterminate');
    track.removeAttribute('aria-valuenow');
    fill.style.width = '40%';
    if (label) label.textContent = labelFor(null);
  } else {
    track.classList.remove('progress--indeterminate');
    track.setAttribute('aria-valuenow', String(percent));
    fill.style.width = `${percent}%`;
    if (label) label.textContent = labelFor(percent);
  }
}

/** Update (creating on the first tick) the progress toast in the shared 'sync' slot, in place so a
 *  running transfer doesn't recreate/flash the card each tick. Persists (no auto-dismiss) until the
 *  completion toast replaces it. */
function updateSyncProgressToast(progress) {
  const existing = liveToasts.get('sync');
  if (existing && existing.el && existing.el.classList.contains('toast--progress')) {
    applyProgressBar(
      existing.el.querySelector('.toast-progress-track'),
      existing.el.querySelector('.toast-progress-fill'),
      existing.el.querySelector('.toast-body'),
      progress,
    );
    return;
  }
  showToast({
    kind: 'success',
    key: 'sync',
    title: 'Pairing with your phone',
    progressBar: true,
    progress,
    dismissAfterMs: 0,
  });
}

/** Render a transfer-progress tick to the always-visible progress toast (the only pairing progress
 *  surface — the redundant in-window overlay bar was removed). */
function updateSyncProgress(progress) {
  updateSyncProgressToast(progress);
}

// Host-side hook (same spirit as __dunbarOpenSync): lets a QA/dev console fire a toast without a real
// phone on the LAN — e.g. window.__dunbarShowToast({ kind: 'error', title: "Sync didn't finish", … }).
window.__dunbarShowToast = showToast;

// ── Bottom-of-rail CTA: "Set up Assistant" → App Store QR (unpaired) → "Share Dunbar" badge ─────────
//
// The pure decision — which of the three states to render, and the share-confirmation toast copy —
// lives in renderer/railBadge.js (window.DunbarRailBadge.selectRailCta), unit-tested under node. Here
// we do only the DOM/IPC glue: fetch the offline QR once, poll main for the paired flag + the app
// capabilities (Assistant-setup gate), swap Setup ↔ QR ↔ badge, and wire each state's action.
//
// Inputs to the selector:
//   - paired         : window.dunbar.getPairingState (polled ~2s), a phone paired with this Mac. Held
//                      as a TRI-state — unknown until the first answer, so the rail shows no invite at
//                      all rather than flashing the unpaired QR block at paired users on every launch.
//   - assistantSetUp : fda && llm from window.dunbar.appCapabilities() (async → cached like the poll).
//   - previewOverride: railPreviewMode, forced by the designer hook window.__dunbarRailPreview(mode).

// The last (paired, assistantSetUp) we rendered, so the poll only touches the DOM when the resolved
// mode can actually change. null until the first read; for `paired` that null is MEANINGFUL — it's the
// "not known yet" tri-state the selector renders as no invite at all, not as unpaired.
let lastRailPaired = null;
let lastRailAssistantSetUp = null;

// When the renderer booted, i.e. how long the pairing probe has had to answer. Feeds settleRailPaired
// so a probe that never answers still lands the rail somewhere instead of leaving it blank forever.
const railPairingWaitStartedAt = Date.now();

// Designer preview override: 'setup' | 'qr' | 'share' forces that state regardless of the real
// paired/assistantSetUp values; null (the default) returns to the real state. Set via
// window.__dunbarRailPreview(mode) — see below.
let railPreviewMode = null;

/** The grace window before an unanswered pairing probe settles to "unpaired", from the pure module (or
 *  the same literal the hand-rolled fallback below uses, if the UMD script didn't load). */
function railPairingGraceMs() {
  const railBadge = window.DunbarRailBadge;
  return railBadge && Number.isFinite(railBadge.RAIL_PAIRING_GRACE_MS)
    ? railBadge.RAIL_PAIRING_GRACE_MS
    : 4000;
}

/** Compute the current rail mode from the cached inputs via the pure selector (with a safe fallback).
 *  Returns null while pairing status is still unknown — see renderRailInvite. */
function currentRailMode() {
  const railBadge = window.DunbarRailBadge;
  const waitedMs = Date.now() - railPairingWaitStartedAt;
  if (railBadge && typeof railBadge.selectRailCta === 'function') {
    return railBadge.selectRailCta({
      // Tri-state: undefined while the probe is still out (→ no mode), a real boolean once it answers
      // or once it has had RAIL_PAIRING_GRACE_MS to and clearly never will.
      paired: railBadge.settleRailPaired(lastRailPaired, waitedMs),
      // undefined (not yet probed) → selector defaults to "set up" so an existing user lands on qr/share.
      assistantSetUp: lastRailAssistantSetUp === null ? undefined : lastRailAssistantSetUp,
      previewOverride: railPreviewMode,
    });
  }
  // Minimal fallback if the UMD module didn't load: honor an override, else the same precedence by hand.
  if (railPreviewMode === 'setup' || railPreviewMode === 'qr' || railPreviewMode === 'share') {
    return railPreviewMode;
  }
  if (lastRailAssistantSetUp === false) return 'setup';
  if (lastRailPaired === null) return waitedMs >= railPairingGraceMs() ? 'qr' : null;
  return lastRailPaired ? 'share' : 'qr';
}

/** Show exactly the child matching the resolved mode ('setup'|'qr'|'share') and hide the rest. A null
 *  mode means pairing status hasn't resolved: hide the whole invite rather than guess at one, and fade
 *  it in (like a toast) on the reveal, since `margin-top:auto` means it grows upward into empty rail
 *  space and moves nothing above it. */
function renderRailInvite() {
  if (!els.railInvite) return;
  const mode = currentRailMode();
  if (mode === null) {
    els.railInvite.hidden = true;
    return;
  }
  const revealing = els.railInvite.hidden;
  if (revealing) els.railInvite.classList.add('rail-invite--entering');
  if (els.railSetup) els.railSetup.hidden = mode !== 'setup';
  if (els.railQr) els.railQr.hidden = mode !== 'qr';
  if (els.railShare) els.railShare.hidden = mode !== 'share';
  els.railInvite.hidden = false;
  // Next frame: drop the entering class so the CSS transition runs from its start state.
  if (revealing) requestAnimationFrame(() => els.railInvite.classList.remove('rail-invite--entering'));
}

/**
 * Poll main for the pairing state AND re-probe the Assistant-setup capability, re-rendering only when
 * the resolved mode's inputs actually change. Never throws — a failed probe leaves the current state
 * and the next tick retries. Treats "Assistant is set up" as `fda && llm` (same gate as the app view).
 */
async function refreshRailPairing() {
  let changed = false;

  if (window.dunbar && typeof window.dunbar.getPairingState === 'function') {
    try {
      const state = await window.dunbar.getPairingState();
      const paired = Boolean(state && state.paired);
      if (paired !== lastRailPaired) {
        lastRailPaired = paired;
        changed = true;
      }
    } catch {
      // best-effort — leave the last paired flag; the next tick retries
    }
  }

  if (window.dunbar && typeof window.dunbar.appCapabilities === 'function') {
    try {
      const caps = await window.dunbar.appCapabilities();
      const assistantSetUp = Boolean(caps && caps.fda && caps.llm);
      if (assistantSetUp !== lastRailAssistantSetUp) {
        lastRailAssistantSetUp = assistantSetUp;
        changed = true;
      }
    } catch {
      // best-effort — leave the last capability read; the next tick retries
    }
  }

  // A preview override pins the mode, so real-state changes shouldn't repaint over it; still cache them
  // (above) so clearing the override returns to the true state on the next render.
  if (changed && railPreviewMode === null) renderRailInvite();
}

/**
 * Fill step ②'s pairing QR (the reusable Sync/pairing code the phone scans to pair with this Mac) from
 * main's connectSyncServe(). Reuses the EXISTING pairing payload + QR generator (no new protocol, no
 * token logic in the renderer): main serves the persisted-token LAN server and renders the PNG; we only
 * set the <img> src. Best-effort — a no-LAN result or a failed probe hides the QR and shows the calm
 * "join Wi-Fi" note so the card never reads as broken. Safe to call once at boot.
 */
function initRailPairingQr() {
  if (!els.railPairQrImg) return;
  if (!(window.dunbar && typeof window.dunbar.connectSyncServe === 'function')) return;
  window.dunbar
    .connectSyncServe()
    .then((res) => {
      if (res && res.qrDataUrl) {
        els.railPairQrImg.src = res.qrDataUrl;
        els.railPairQrImg.hidden = false;
        if (els.railPairNoLan) els.railPairNoLan.hidden = true;
      } else {
        // No LAN address (e.g. Wi-Fi off): keep the QR hidden and surface the join-Wi-Fi note instead.
        els.railPairQrImg.hidden = true;
        if (els.railPairNoLan) els.railPairNoLan.hidden = false;
      }
    })
    .catch(() => {
      els.railPairQrImg.hidden = true;
      if (els.railPairNoLan) els.railPairNoLan.hidden = false;
    });
}

/**
 * Wire the bottom-of-rail invite: fill the QRs (App Store + pairing) from their offline data URLs, wire
 * the Share badge to copy the App Store link, then start the pairing poll (same spirit as the 700ms
 * guest poll). Idempotent enough for a single boot call; degrades quietly if the preload API or elements
 * are missing.
 */
function initRailInvite() {
  if (!els.railInvite) return;

  // Fill step ①'s QR image once from the offline data URL (main's qrcode dep). If it fails, the QR card
  // simply shows no image; the Share path (once paired) is unaffected.
  if (els.railQrImg && window.dunbar && typeof window.dunbar.getAppStoreQr === 'function') {
    window.dunbar
      .getAppStoreQr()
      .then((res) => {
        if (res && res.qrDataUrl) els.railQrImg.src = res.qrDataUrl;
      })
      .catch(() => {});
  }

  // Fill step ②'s PAIRING QR from the always-on, reusable Sync server (connectSyncServe). This is the
  // SAME byte-identical payload the Connect-sources / Sync-devices panels show — main generates the
  // token/link and the QR PNG; the rail only displays it. The server is started at boot and this IPC is
  // idempotent (it reuses the running server), so the code is available at rail-render time without a
  // panel ever being opened, and it's permission-free (no Full Disk Access / TCC prompt). On no-LAN
  // (e.g. Wi-Fi off) it comes back with no qrDataUrl → keep the img hidden and show the join-Wi-Fi note.
  initRailPairingQr();

  // "Set up Assistant" pill → open the Assistant chrome view (same entry as the left-nav Assistant tab).
  if (els.railSetup) {
    els.railSetup.addEventListener('click', () => {
      if (typeof window.__dunbarOpenAssistant === 'function') window.__dunbarOpenAssistant();
    });
  }

  // Share badge → copy the App Store link to the clipboard with a confirmation toast.
  if (els.railShare) {
    els.railShare.addEventListener('click', async () => {
      const url = (window.dunbar && window.dunbar.appStoreUrl) || '';
      const railBadge = window.DunbarRailBadge;
      try {
        if (window.dunbar && typeof window.dunbar.copyText === 'function') {
          await window.dunbar.copyText(url);
        }
        showToast(
          railBadge
            ? railBadge.shareConfirmationToast()
            : { kind: 'success', key: 'rail-share', title: 'Link copied', body: 'The App Store link is on your clipboard.' },
        );
      } catch {
        showToast({ kind: 'error', key: 'rail-share', title: 'Couldn’t copy the link', body: 'Try again in a moment.' });
      }
    });
  }

  // Hold the invite back until the pairing probe answers — it takes milliseconds, and painting a guess
  // first is what flashed the QR block past paired users. Then reconcile and keep it in step on a light
  // cadence. The one-shot timer covers the probe never answering at all: settleRailPaired settles on
  // the unpaired invite at the grace deadline, and this makes sure we repaint the moment it does.
  renderRailInvite();
  refreshRailPairing();
  setInterval(refreshRailPairing, 2000);
  setTimeout(renderRailInvite, railPairingGraceMs());
}

/**
 * Wire the "Don't have Dunbar on your phone yet?" install helper on the Pair-with-your-phone panel.
 * The pairing QR is a universal link, so a scan with no app installed already lands on the App Store;
 * this makes the same install→re-scan flow one screen by reusing the SAME offline App Store QR + link
 * as the left-rail invite (window.dunbar.getAppStoreQr / appStoreUrl — no new dependency or service).
 * Best-effort + idempotent for a single boot call; degrades quietly if the preload API or elements are
 * missing (the disclosure still shows the install copy, just without the QR/link).
 */
function initConnectNoAppHint() {
  if (els.connectAppstoreLink && window.dunbar && window.dunbar.appStoreUrl) {
    els.connectAppstoreLink.href = window.dunbar.appStoreUrl;
  }
  if (els.connectAppstoreQr && window.dunbar && typeof window.dunbar.getAppStoreQr === 'function') {
    window.dunbar
      .getAppStoreQr()
      .then((res) => {
        if (res && res.qrDataUrl) {
          els.connectAppstoreQr.src = res.qrDataUrl;
          els.connectAppstoreQr.hidden = false;
        }
      })
      .catch(() => {
        // Leave the QR hidden; the install copy + the App Store link still stand on their own.
      });
  }
}

// The on-screen shortcut that cycles the rail preview (⌃⇧P). Kept next to the hint copy so both move
// together if the combo ever changes.
const RAIL_PREVIEW_COMBO_LABEL = '⌃⇧P';

/** Show/refresh (or hide) the bottom-left "Rail preview" badge to match the current override. Reflects
 *  the forced state and how to cycle/exit, so the feature is discoverable with no console. Hidden (and
 *  emptied) whenever the override is off (real state). */
function renderRailPreviewHint() {
  const hint = els.railPreviewHint;
  if (!hint) return;
  if (railPreviewMode === null) {
    hint.hidden = true;
    hint.textContent = '';
    return;
  }
  hint.textContent = '';
  const line = document.createElement('span');
  line.append('Rail preview: ');
  const strong = document.createElement('strong');
  strong.textContent = String(railPreviewMode).toUpperCase();
  line.append(strong);
  const keys = document.createElement('span');
  keys.className = 'rail-preview-hint-keys';
  keys.textContent = `Press ${RAIL_PREVIEW_COMBO_LABEL} to cycle · Esc to exit`;
  hint.append(line, keys);
  hint.hidden = false;
}

// Designer preview hook (host-side, same spirit as __dunbarShowToast / __dunbarOpenConnect): force the
// bottom-of-rail CTA into any of its three states — WITHOUT needing to unpair or tear down the
// Assistant — so every state is reviewable even while paired/already-set-up. Passing null clears the
// override and returns to the real (paired + assistantSetUp) state. Drives both the console hook and
// the on-screen ⌃⇧P cycle; always refreshes the discoverability badge to match.
//   window.__dunbarRailPreview('setup'|'qr'|'share'|null)
window.__dunbarRailPreview = function railPreview(mode) {
  railPreviewMode = mode === 'setup' || mode === 'qr' || mode === 'share' ? mode : null;
  renderRailInvite();
  renderRailPreviewHint();
  return railPreviewMode;
};

/** Advance the preview to the next state in the pure cycle (OFF→setup→qr→share→OFF) and re-render. The
 *  ⌃⇧P shortcut and any other caller share this one path so behavior can't drift. */
function cycleRailPreview() {
  const railBadge = window.DunbarRailBadge;
  const next =
    railBadge && typeof railBadge.nextRailPreviewMode === 'function'
      ? railBadge.nextRailPreviewMode(railPreviewMode)
      : // Inline fallback if the UMD module didn't load: OFF→setup→qr→share→OFF.
        { 'null': 'setup', setup: 'qr', qr: 'share', share: null }[String(railPreviewMode)];
  window.__dunbarRailPreview(next == null ? null : next);
}

// On-screen, no-console cycle: ⌃⇧P steps the rail CTA preview through real→setup→qr→share→real. The
// combo is intercepted in the MAIN process (before-input-event on BOTH the app <webview> guest and the
// shell chrome) and forwarded here as a single IPC nudge — a plain renderer keydown never fired in
// normal use because the guest webview owns keyboard focus. This is the designer-facing counterpart to
// the window.__dunbarRailPreview console hook. (State + cycle logic stay here; main only says "cycle".)
if (window.dunbar && typeof window.dunbar.onCycleRailPreview === 'function') {
  window.dunbar.onCycleRailPreview(() => cycleRailPreview());
}

// Unread badge on the "Today" sidebar tab — the embedded app reports its unread-conversation count and
// main forwards it here (the Dock badge is painted in main). Mirrors Messages / WhatsApp: a red pill
// with the count, capped at "99+", hidden at 0.
if (window.dunbar && typeof window.dunbar.onUnreadCount === 'function') {
  window.dunbar.onUnreadCount((count) => {
    const badge = document.getElementById('today-badge');
    if (!badge) return;
    const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    if (n <= 0) {
      badge.hidden = true;
      badge.textContent = '';
      return;
    }
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.hidden = false;
  });
}

console.info(
  `[rail] preview: press ${RAIL_PREVIEW_COMBO_LABEL} to cycle (real→setup→qr→share), Esc to exit — or window.__dunbarRailPreview('setup'|'qr'|'share'|null)`,
);

// The embedded app <webview>, shared across the shell so the full-DB sync can reload it after a
// hydrate (assigned by initShell once the guest is dom-ready).
let appWebview = null;
let appWebviewReady = false;
// The app view's ROOT url (the local static server's origin) and the guest's last-published route,
// both needed to rebuild a panel route's stack after a reload — see `reloadAppView`.
let appViewBaseUrl = null;
let lastGuestPath = '';

/**
 * Reload the embedded app view, preserving an open panel route's context.
 *
 * A plain reload is right for tabs. For a panel route (`/person/<id>`, `/search`, `/shared-circle/…`)
 * a plain reload reboots expo-router into a stack whose only entry IS the panel — leaving its scrim
 * dimming an empty navigator instead of the board (see `lib/appViewRoute.js`). For those we reload
 * at the ROOT and replay the route through the same `dunbar:navigate` bridge the top-bar tabs use,
 * so the tab renders behind the drawer exactly as it does in normal use. Falls back to a plain
 * reload whenever the base url, the guest's route, or the helper is unavailable.
 */
function reloadAppView() {
  if (!appWebview || !appWebviewReady) return;
  const replayRoute = window.dunbar && window.dunbar.appViewReplayRoute;
  const replay =
    appViewBaseUrl && typeof replayRoute === 'function' ? replayRoute(lastGuestPath) : null;
  if (!replay) {
    appWebview.reload();
    return;
  }
  const wv = appWebview;
  // Forget the panel route NOW: the guest is about to be replaced, and a reload that raced in before
  // the new document publishes its own route must not replay this one a second time.
  lastGuestPath = '';
  // Wait for the NEW document before polling. The outgoing page still answers executeJavaScript for
  // a moment, and it already has a `__dunbarPathname`, so polling immediately would dispatch the
  // replay into the document being torn down and it would be lost.
  wv.addEventListener(
    'dom-ready',
    () => {
      // The guest publishes `window.__dunbarPathname` from a DesktopNavBridge effect, so its presence
      // means the router is mounted and listening for `dunbar:navigate`. dom-ready alone is too early
      // — it fires before React commits. Give up quietly after ~10s; the user is then simply on the
      // tab they'd have landed on anyway, which is still whole.
      const deadline = Date.now() + 10000;
      const tick = () => {
        if (wv !== appWebview) return;
        wv.executeJavaScript('(typeof window.__dunbarPathname === "string")')
          .then((mounted) => {
            if (wv !== appWebview) return;
            if (mounted) {
              const js = `window.dispatchEvent(new CustomEvent('dunbar:navigate', { detail: ${JSON.stringify(replay)} }));`;
              wv.executeJavaScript(js).catch(() => {});
              return;
            }
            if (Date.now() < deadline) setTimeout(tick, 120);
          })
          .catch(() => {
            if (Date.now() < deadline) setTimeout(tick, 120);
          });
      };
      tick();
    },
    { once: true },
  );
  wv.loadURL(appViewBaseUrl);
}

// id -> availability info from the last checkSources() probe (DB sources only).
let availabilityById = {};
// Signature of the availability/FDA snapshot the source rows were last rendered from. A PASSIVE probe
// (window focus, reopening Connections) usually returns the SAME snapshot; rebuilding the list anyway
// (renderSources → replaceChildren) tears down every row node — which lost the FIRST click on a
// freshly-refocused "Choose export…" button (LinkedIn/archive rows), forcing a second click. Guarding
// the rebuild on this signature keeps the button (and its listener) alive so one click opens the chooser.
let lastSourceRenderSignature = null;
// App-wide Full Disk Access state. FDA is a single macOS (TCC) permission for this process, NOT
// per-source, and it's decided in main by probing DEFINITIVELY TCC-gated paths (Safari / Messages /
// the TCC store) — never an app source DB. That matters because WhatsApp's group container reads
// WITHOUT FDA, so "any source readable ⇒ granted" false-positives. We never render contradictory
// per-source "grant FDA" buttons; one section-level control governs the whole group.
let fdaGranted = false;
// PRIVACY GATE (macOS TCC "App Data" prompt): reading another app's data — Messages' chat.db,
// WhatsApp's/Calendar's Group Container, or the AddressBook — makes macOS Sequoia pop
// "Dunbar would like to access data from other apps". So the app-data SOURCE probe (`check-sources`
// / checkSources()) may run ONLY when Full Disk Access is already granted (FDA suppresses that
// prompt) or on an explicit user action; this flag flips true once either holds.
//
// The PROMPT-FREE FDA probe (`check-fda`) is EXEMPT and may run passively on boot/focus/panel-open:
// it reads only definitively FDA-gated canary paths (Messages/Safari/the TCC store), never an
// app-data container, and those reads fail silently without FDA (FDA is not a promptable
// permission), so it can auto-detect an existing grant without ever firing the App Data prompt.
// syncPermissionsPassively() encodes that split: FDA probe always, source probe only once granted.
let hasUserInitiatedProbe = false;
async function refreshFda() {
  try {
    const fda = await window.dunbar.checkFullDiskAccess();
    fdaGranted = Boolean(fda && fda.granted);
  } catch {
    fdaGranted = false;
  }
  return fdaGranted;
}
// platform -> { count } for a picked+parsed archive (Instagram/Facebook).
const pickedArchives = {};
// The CSV the user picked for the Spreadsheet row, folded into the batch on "Import to Dunbar":
// { csv } once chosen, else null. Kept in module state so it survives a renderSources() re-render.
let pickedSpreadsheet = null;
// The LinkedIn export the user staged for the batch (path lives in main, like pickedArchives). This
// renderer-side handle holds only the light validation summary { connections, hasMessages } so the
// row can show a count + auto-check its checkbox; the actual import runs in the "Import to Dunbar"
// batch (mirrors the Facebook/Instagram archive rows). null until an export is chosen.
let pickedLinkedin = null;
// User selection for the checkbox-only sources that carry no availability probe. Persisted across
// re-renders (focus re-probe rebuilds the rows) so a manual check isn't lost: Contacts and
// Spreadsheet (auto-selected the moment a file is chosen). Contacts defaults CHECKED — mirroring how
// the FDA-gated `db` rows (Apple Calendar, iMessage, …) auto-check once Ready — so a fresh state
// includes it in the batch; renderContactsRow still gates it on availability (only checked when the
// AddressBook is readable), and a deliberate uncheck flips this to false and persists for the session.
let contactsSelected = true;
let spreadsheetSelected = false;
// Contacts write-back ("Let Dunbar update my Contacts") — Phase B step 1. Loaded lazily from main
// (contactsWritebackGetState). `auth` is the Contacts WRITE authorization; `status` is the transient
// line shown under the toggle (toast text / "needs access" hint). Kept in module state so a
// renderSources() rebuild (focus re-probe) doesn't drop it.
let contactsWritebackEnabled = false;
let contactsWritebackAuth = 'unknown';
let contactsWritebackStatus = '';
let contactsWritebackLoaded = false;
let contactsWritebackBusy = false;
// Email (IMAP) connect state. Creds are staged in the renderer ONLY for the session (never written
// to disk); they're sent to main per-import and never logged there. `emailSelected` mirrors the
// other opt-in rows so a focus re-probe (which rebuilds the rows) doesn't drop the selection.
let stagedEmailCreds = null;
let emailSelected = false;
// Cache of provider presets (host/port/secure only — no credentials) from main, loaded on demand.
let emailPresets = null;
// Google Calendar (gcal) connect state for the standalone Google Calendar row. Unlike the batch
// "check → Import" sources, Google Calendar connect is an INTERACTIVE OAuth action that imports on its
// own (see renderGcalRow / onConnectGcal), so it carries a dedicated Connect button rather than a
// checkbox in the batch. `gcalBusy` disables the button while the OAuth + import run; `gcalConnected`
// + `gcalStatusMessage` drive the row's status pill after a run. Kept in module state so a
// renderSources() rebuild (focus re-probe) doesn't drop the result.
let gcalBusy = false;
let gcalConnected = false;
let gcalStatusMessage = '';
// The connected Google Calendar row's pill is driven by the PERSISTED connected-accounts marker (read
// from main via `getGoogleCalendarStatus`), not just this session's connect result — so the row shows
// "Connected/Reconnect…" after a reload/restart without re-authing (the connected flag itself is
// in-memory, which is why it needs rehydrating on boot). `gcalAccountsLabel` is the compact pill text
// (primary account + "+N more", shared-calendar ids shown friendly); `gcalAccountsTitle` is the full
// raw list surfaced as the pill's hover tooltip so no detail is lost. See rehydrateGcalConnection.
let gcalAccountsLabel = '';
let gcalAccountsTitle = '';

function badge(text, kind) {
  const span = document.createElement('span');
  span.className = `badge${kind ? ' ' + kind : ''}`;
  span.textContent = text;
  return span;
}

function button(text, kind, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn small${kind ? ' ' + kind : ''}`;
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

/**
 * The per-source Full Disk Access control. The single button reflects state (no separate status
 * badge): GRANTED (source readable) → a GREEN ✓ confirmation (sage 'ok' token), non-actionable;
 * NOT granted → the actionable "Grant Full Disk Access…" button whose click opens the FDA pane.
 * Flips automatically via the window-focus re-probe once the user grants access and returns.
 */
/**
 * Render the SINGLE app-wide Full Disk Access affordance for the whole "Import from this Mac"
 * section (FDA is one macOS/TCC permission for the process, not per-source). Granted → a green
 * "✓ Full Disk Access granted" indicator; not granted → one actionable grant button (which opens
 * the FDA pane) plus a short note. The per-source rows never carry their own grant buttons.
 */
function renderFdaSection() {
  if (fdaGranted) {
    els.fdaIndicator.hidden = false;
    els.fdaGrant.hidden = true;
    els.fdaNote.hidden = true;
  } else {
    els.fdaIndicator.hidden = true;
    els.fdaGrant.hidden = false;
    els.fdaNote.hidden = false;
  }
}

function renderDbRow(li, checkbox, src) {
  const info = availabilityById[src.id];

  // App-wide FDA not granted → lock EVERY local row (greyed, checkbox off/disabled). Granting is
  // handled once by the section-level control above, so rows never show a "grant FDA" button that
  // could contradict a sibling. The checkbox is source SELECTION only, decoupled from FDA.
  if (!fdaGranted) {
    li.classList.add('locked');
    checkbox.checked = false;
    checkbox.disabled = true;
    li.append(badge('Locked'));
    return;
  }

  // FDA granted → each row shows its OWN availability, never FDA.
  if (info && info.available) {
    checkbox.checked = true;
    li.append(badge('Ready', 'ok'));
    return;
  }

  // The DB file is present but the native SQLite driver failed to LOAD (better-sqlite3 built for the
  // wrong ABI — e.g. a plain-Node build running under Electron after an `npm install`). This is NOT a
  // missing DB and NOT a permissions problem; showing "No Messages database found" here sends the
  // user chasing a phantom. Surface the real fix instead, with the underlying error in the tooltip.
  if (info && info.driverError) {
    checkbox.checked = false;
    checkbox.disabled = true;
    const b = badge('Database driver needs rebuild — run npm run rebuild', 'warn');
    b.title = info.driverError;
    li.append(b);
    return;
  }

  // Readable-app but this source is unreadable → it simply has no usable DB on this Mac (empty or
  // absent chat.db / WhatsApp not synced). This is the case the old code mislabeled as "needs FDA".
  checkbox.checked = false;
  checkbox.disabled = true;
  let msg = 'Not installed or synced';
  if (src.id === 'imessage') msg = 'No Messages database found';
  else if (src.id === 'calendar') msg = 'No Calendar data found';
  else if (src.id === 'callhistory') msg = 'No call history found';
  li.append(badge(msg, 'warn'));
}

/**
 * The user clicked the single "Grant Full Disk Access…" control. FDA is the ONE gate that unlocks
 * every local source (Messages, WhatsApp, Calendar, Contacts), so this speaks to Full Disk Access —
 * not any single source. Main decides purely from the safe FDA probe and opens the FDA pane once
 * when it isn't granted; it never touches another app's data here, so no "App Data" prompt fires.
 * After the request we probe ALL sources so every row reflects reality once access is returned.
 */
async function onRequestSource(id) {
  els.status.textContent = 'Checking Full Disk Access…';
  try {
    // Explicit user action: ask main to open the FDA pane when the single gate isn't granted yet.
    const info = await window.dunbar.requestSource(id);
    // Opted in → probe ALL sources so every row reflects reality (Ready / needs-FDA / not-installed).
    // With FDA granted these reads succeed silently under the one grant; without it, main returns the
    // locked snapshot and touches no other app's data. Done BEFORE the status line so its guidance
    // isn't overwritten by refreshAvailability's fallback message.
    await refreshAvailability();
    if (info.reason === 'granted') {
      els.status.textContent = 'Full Disk Access granted — all sources unlocked.';
    } else {
      // fda-missing. In dev (npm start) FDA is attributed to the RESPONSIBLE PARENT process — the
      // terminal that launched the app, not a "Dunbar Desktop" entry (which only exists once packaged).
      els.status.textContent = info.openedFda
        ? 'Opened Full Disk Access — enable Dunbar, then relaunch. This one grant unlocks every source.'
        : 'Open Privacy & Security → Full Disk Access and enable Dunbar, then relaunch. This one grant unlocks every source.';
    }
  } catch (err) {
    els.status.textContent = `Couldn't check access: ${err && err.message ? err.message : err}`;
  }
}

/**
 * Enable the "Import to Dunbar" action once at least one row is actually SELECTED — i.e. any enabled
 * checkbox in the list is checked (DB sources auto-check when ready, archives/spreadsheet check once a
 * file is picked, Contacts is a manual opt-in). Disabled rows can't be checked, so they never count;
 * the Google Calendar sub-option has no checkbox at all (it connects via its own OAuth button, outside
 * the batch). This drives the single batch import across every source in the card.
 */
function setActionsEnabled() {
  const anySelected = [...els.sourceList.querySelectorAll('input[type="checkbox"]')].some(
    // Google Calendar's checkbox is a read-only connected-state indicator (not `disabled`, so it reads
    // accent-blue), driven by its own Connect button — it must NOT count toward the batch import gate.
    // Mail's checkbox is a persistent Assistant opt-in (not a one-shot import), so it's excluded too.
    (c) => c.checked && !c.disabled && c.dataset.kind !== 'gcal' && c.dataset.kind !== 'mail',
  );
  els.importMac.disabled = !anySelected;
  return anySelected;
}

/**
 * A right-aligned controls group for the header row: the action buttons FIRST, then the status
 * badge(s). Buttons sit BESIDE the badge (no longer stacked below it). Returns the group so extra
 * badges (e.g. the HTML-export nudge) can be appended by the caller.
 */
function controlsGroup(buttons, badges) {
  const group = document.createElement('div');
  group.className = 'source-controls';
  for (const b of buttons) group.append(b);
  for (const b of badges) group.append(b);
  return group;
}

// Per-row instruction copy used to live in a full-width paragraph beneath each row, which made the
// card very tall. It now lives in a small info affordance ('ⓘ') placed inline in the row: the row
// stays a SINGLE line and the exact same instruction text is revealed in a popover on hover, and on
// click/keyboard-focus. The wording is unchanged — only its placement moved.
let infoPopSeq = 0;

/**
 * An inline info button that reveals `text` in a popover. Accessible: the button is a real,
 * keyboard-focusable <button> with an aria-label and aria-describedby wiring to the popover
 * (role="tooltip"); the popover shows on hover and on click/focus, and dismisses on blur or Escape.
 * Positioned absolutely so it overlays rather than growing the row, and isn't clipped by the card.
 *
 * Optional `link` ({ label, onClick }) appends an inline text link after the copy (used by the
 * Spreadsheet row to offer the CSV template). Its click is handled in JS only — it never navigates
 * the shell window; the caller routes it through the external-open IPC (shell.openExternal in main).
 *
 * `text` may also be a DOM Node (not just a string) when a row needs RICH popover content — multiple
 * paragraphs plus action buttons (the Mail row's coverage readout + Gmail/Mail deep-links). The node
 * is appended verbatim, so its own click handlers work while the popover is open.
 */
function infoAffordance(text, link) {
  const wrap = document.createElement('span');
  wrap.className = 'source-info';

  const popId = `src-info-${(infoPopSeq += 1)}`;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'info-btn';
  btn.textContent = 'ⓘ';
  btn.setAttribute('aria-label', 'Instructions');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-describedby', popId);

  const pop = document.createElement('span');
  pop.className = 'info-pop';
  pop.id = popId;
  pop.setAttribute('role', 'tooltip');
  pop.append(text instanceof Node ? text : document.createTextNode(text));

  // Optional inline link (e.g. the Spreadsheet row's CSV template). Rendered as a <button> styled as
  // a text link so it's a JS-only action — clicking runs `link.onClick` (which opens the URL in the
  // default browser via main's open-export-url IPC) and NEVER navigates the Electron window.
  if (link) {
    const a = document.createElement('button');
    a.type = 'button';
    a.className = 'info-link';
    a.textContent = link.label;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      link.onClick();
    });
    pop.append(' ', a);
  }

  // Click-to-open/pin (not hover): once open the popover stays put so the pointer can travel onto it
  // and click the links/buttons inside. It closes on the ⓘ again, click-outside (a captured
  // document pointerdown while open), keyboard focus leaving the whole affordance, or Escape.
  let onDocPointerDown = null;
  const setOpen = (open) => {
    if (open === wrap.classList.contains('open')) return;
    wrap.classList.toggle('open', open);
    btn.setAttribute('aria-expanded', String(open));
    if (open) {
      onDocPointerDown = (ev) => {
        if (!wrap.contains(ev.target)) setOpen(false);
      };
      // Defer so the very click that opened the popover doesn't immediately close it.
      setTimeout(() => document.addEventListener('pointerdown', onDocPointerDown, true), 0);
    } else if (onDocPointerDown) {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      onDocPointerDown = null;
    }
  };

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    setOpen(!wrap.classList.contains('open'));
  });
  // Keyboard: close when focus TABS out of the whole affordance (relatedTarget is a real element
  // elsewhere). A null relatedTarget — e.g. a mouse click on the popover's own text — must NOT close
  // it, or the panel would vanish before the user reaches a button (that's the click-outside case,
  // handled by the captured pointerdown above).
  wrap.addEventListener('focusout', (e) => {
    if (e.relatedTarget && !wrap.contains(e.relatedTarget)) setOpen(false);
  });
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && wrap.classList.contains('open')) {
      // Close only the popover — don't let Escape bubble up and also dismiss the Connections overlay.
      e.stopPropagation();
      setOpen(false);
      btn.focus();
    }
  });

  wrap.append(btn, pop);
  return wrap;
}

function renderArchiveRow(li, checkbox, src) {
  li.classList.add('archive');
  const picked = pickedArchives[src.id];
  checkbox.disabled = !picked; // can't include until a valid archive is parsed
  checkbox.checked = Boolean(picked);

  // Action row order (left → right): "Request my data" | "I have the ZIP" | status badge. The ZIP
  // button sits BESIDE the badge on the same right-aligned header row instead of stacked below it.
  const badges = [
    // A parsed archive only lands in `pickedArchives` when count > 0 (empty archives are rejected in
    // onPickArchive), so a picked archive is always a success → green 'ok' badge (sage token).
    picked ? badge(`${picked.count} people from export`, 'ok') : badge('no export yet'),
  ];
  // Meta's DEFAULT export is HTML; it imports but is parsed best-effort. Nudge toward JSON.
  if (picked && picked.format === 'html') {
    badges.push(badge('HTML export — JSON is more reliable', 'warn'));
  }
  li.append(
    controlsGroup(
      [
        button('Request my data', 'ghost', () => window.dunbar.openExportUrl(src.id)),
        button('Choose export…', 'secondary', () => onPickArchive(src.id)),
      ],
      badges,
    ),
  );
}

// ── Contacts write-back ("Let Dunbar update my Contacts", Phase B step 1) ─────────────────────────
// Load the toggle + Contacts WRITE auth once from main, then re-render so the row reflects it.
async function loadContactsWritebackState() {
  try {
    const st = await window.dunbar.contactsWritebackGetState();
    contactsWritebackEnabled = st.enabled === true;
    contactsWritebackAuth = st.authStatus || 'unknown';
  } catch {
    // Leave defaults (OFF) — the feature simply stays hidden/inactive.
  } finally {
    renderSources();
  }
}

/** "M skipped" rolls up every considered person that wasn't written this pass. */
function writebackSkippedCount(r) {
  return (r.synced || 0) + (r.needsReview || 0) + (r.noAnchor || 0) + (r.notFound || 0) + (r.failed || 0);
}

/** The concise toast line for a run result / skip / error. */
function formatWritebackResult(r) {
  if (!r) return '';
  if (r.error) return `Couldn’t sync to Contacts: ${r.error}`;
  if (r.skipped === 'needs-access') {
    return 'Needs Contacts access — grant it in System Settings ▸ Privacy & Security ▸ Contacts.';
  }
  if (r.skipped === 'busy') return 'A sync is already running…';
  if (r.skipped === 'disabled') return '';
  const updated = r.updated || 0;
  const skipped = writebackSkippedCount(r);
  return `Updated ${updated} contact${updated === 1 ? '' : 's'} · ${skipped} skipped`;
}

// Toggle "Let Dunbar update my Contacts". Enabling lazily requests Contacts write access in main.
async function onToggleContactsWriteback(checked) {
  contactsWritebackBusy = true;
  contactsWritebackStatus = checked ? 'Requesting Contacts access…' : '';
  renderSources();
  try {
    const res = await window.dunbar.contactsWritebackSetEnabled(checked);
    contactsWritebackEnabled = res.enabled === true;
    contactsWritebackAuth = res.authStatus || 'unknown';
    if (checked && res.authStatus !== 'authorized') {
      contactsWritebackStatus =
        'Needs Contacts access — grant it in System Settings ▸ Privacy & Security ▸ Contacts.';
    } else if (checked && res.run) {
      contactsWritebackStatus = formatWritebackResult(res.run);
    } else {
      contactsWritebackStatus = '';
    }
  } catch (err) {
    contactsWritebackStatus = `Couldn’t update the setting: ${err && err.message ? err.message : err}`;
  } finally {
    contactsWritebackBusy = false;
    renderSources();
  }
}

// One-shot full reconcile ("Sync all now"). Edits sync automatically now, but this stays for a manual
// full pass — e.g. right after granting access, to push edits made while write-back was off.
async function onSyncEditsToContacts() {
  contactsWritebackBusy = true;
  contactsWritebackStatus = 'Syncing your edits to Contacts…';
  renderSources();
  try {
    const res = await window.dunbar.contactsWritebackRun();
    if (res && res.authStatus) contactsWritebackAuth = res.authStatus;
    contactsWritebackStatus = formatWritebackResult(res);
  } catch (err) {
    contactsWritebackStatus = `Couldn’t sync to Contacts: ${err && err.message ? err.message : err}`;
  } finally {
    contactsWritebackBusy = false;
    renderSources();
  }
}

/**
 * The write-back opt-in as a SECONDARY, clearly-labelled control that sits ON the Contacts row (in the
 * right-aligned controls group), rather than a separate sub-block below it. Distinct from the row's
 * PRIMARY (left, unlabeled) connect/import checkbox: this one is explicitly captioned "Let Dunbar
 * update my Contacts". Same persistence + behaviour as before — the change routes through
 * onToggleContactsWriteback (lazy Contacts write-access request in main); OFF by default; nothing
 * writes until ON. The passive "edits sync automatically" note rides along as the label's tooltip so
 * the row stays a single clean line.
 */
function contactsWritebackControl() {
  const label = document.createElement('label');
  label.className = 'wb-inline';
  label.title = 'Your edits sync to Contacts automatically.';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = contactsWritebackEnabled;
  cb.disabled = contactsWritebackBusy;
  cb.addEventListener('change', () => onToggleContactsWriteback(cb.checked));
  const text = document.createElement('span');
  text.textContent = 'Let Dunbar update my Contacts';
  label.append(cb, text);
  return label;
}

/**
 * Contacts row — this Mac's AddressBook, Full-Disk-Access-gated like the DB sources. `checkSources`
 * now probes the AddressBook (open + trivial SELECT) so this row mirrors the DB rows' status:
 *   - FDA not granted → the row locks with the section (the app-wide control handles granting).
 *   - FDA granted + AddressBook readable → the SAME green "Ready" pill (`badge('Ready', 'ok')`) the
 *     DB sources show; the checkbox is an opt-in (folded into the "Import to Dunbar" batch).
 *   - FDA granted but the AddressBook still can't be read → the existing "grant Full Disk Access"
 *     style hint, matching how a locked DB row surfaces the permission gate.
 */
function renderContactsRow(li, checkbox, src) {
  li.classList.add('archive');
  const info = availabilityById[src.id];

  if (!fdaGranted) {
    li.classList.add('locked');
    checkbox.checked = false;
    checkbox.disabled = true;
    li.append(controlsGroup([], [badge('Locked')]));
    return;
  }

  // FDA granted + the AddressBook opened → reuse the DB sources' green 'Ready' pill (sage 'ok' token).
  if (info && info.available) {
    checkbox.disabled = false;
    checkbox.checked = contactsSelected;
    // Contacts write-back opt-in lives ON the readable Contacts row now (Mac-only, OFF by default).
    if (!contactsWritebackLoaded) {
      contactsWritebackLoaded = true;
      loadContactsWritebackState();
    }

    // TWO controls share this one row, disambiguated by role + labelling:
    //   • the LEFT checkbox (`checkbox`, id src-contacts) is the PRIMARY connect/import selection —
    //     unlabeled, in the same column as every other source row's selection checkbox.
    //   • the write-back opt-in below is a SECONDARY, explicitly-labelled toggle ("Let Dunbar update
    //     my Contacts") in the right-aligned controls group, so the two can never be confused: one
    //     imports Contacts INTO Dunbar, the other lets Dunbar write edits BACK to Contacts.
    const controls = [contactsWritebackControl()];
    const badges = [badge('Ready', 'ok')];
    if (contactsWritebackEnabled && contactsWritebackAuth !== 'authorized') {
      badges.push(badge('Needs Contacts access', 'warn'));
    }
    if (contactsWritebackEnabled && contactsWritebackAuth === 'authorized') {
      const b = button('Sync all now', 'ghost', onSyncEditsToContacts);
      b.disabled = contactsWritebackBusy;
      controls.push(b);
    }
    li.append(controlsGroup(controls, badges));

    if (contactsWritebackStatus) {
      const status = document.createElement('p');
      status.className = 'wb-status';
      status.textContent = contactsWritebackStatus;
      li.append(status);
    }
    return;
  }

  // FDA granted but the AddressBook still isn't readable → surface the same grant-FDA hint the DB
  // rows use for a permission gate (needsFullDiskAccess), rather than a green "Ready".
  checkbox.checked = false;
  checkbox.disabled = true;
  li.append(controlsGroup([], [badge('Grant Full Disk Access to read Contacts', 'warn')]));
}

/**
 * Spreadsheet row — a CSV the user exported elsewhere. Unlike the other rows it needs a FILE before it
 * can be imported, so the checkbox stays disabled until "Choose a CSV…" picks one; picking auto-selects
 * it (mirrors the archive "I have the ZIP" affordance). Not FDA-gated (it's a user-picked file). The
 * picked CSV is folded into the "Import to Dunbar" batch alongside the other selected sources.
 */
function renderSpreadsheetRow(li, checkbox, src) {
  li.classList.add('archive');
  checkbox.disabled = !pickedSpreadsheet; // can't include until a file is chosen
  checkbox.checked = Boolean(pickedSpreadsheet) && spreadsheetSelected;
  li.append(
    controlsGroup(
      [
        button('Download template', 'ghost', () => window.dunbar.openExportUrl('spreadsheet-template')),
        button('Choose a CSV…', 'secondary', onPickSpreadsheet),
      ],
      [pickedSpreadsheet ? badge('CSV chosen ✓', 'ok') : badge('no file chosen')],
    ),
  );
}

/**
 * Email (IMAP) row — needs credentials before it can import, so (like the Spreadsheet row) the
 * checkbox stays disabled until the user connects via the "Connect" button. Connecting stages the
 * creds in-session and auto-selects the row; it's then folded into the "Import to Dunbar" batch.
 * Not FDA-gated (it's a network account, not a local file). The app-specific password never leaves
 * the session and is never persisted.
 */
function renderEmailRow(li, checkbox, src) {
  li.classList.add('archive');
  checkbox.disabled = !stagedEmailCreds; // can't include until an account is connected
  checkbox.checked = Boolean(stagedEmailCreds) && emailSelected;
  li.append(
    controlsGroup(
      [button(stagedEmailCreds ? 'Reconnect…' : 'Connect…', 'secondary', openEmailForm)],
      [stagedEmailCreds ? badge(`Connected: ${stagedEmailCreds.user}`, 'ok') : badge('not connected')],
    ),
  );
}

/**
 * LinkedIn row — the user's downloaded LinkedIn data EXPORT (.zip or a bare Connections.csv). Follows
 * the SAME pattern as the Facebook/Instagram archive rows (renderArchiveRow): the checkbox is disabled
 * until a file is STAGED via "Choose export…", then auto-checked, and the actual import runs as part
 * of the batched "Import to Dunbar" action (not on pick). Not FDA-gated — it's a user-picked file.
 * The staged export's light summary lives in `pickedLinkedin` so it survives a renderSources()
 * re-render (its path is held in main, like pickedArchives).
 */
function renderLinkedinRow(li, checkbox, src) {
  li.classList.add('archive');
  const picked = pickedLinkedin;
  checkbox.disabled = !picked; // can't include until a valid export is staged
  checkbox.checked = Boolean(picked);

  const badges = [
    picked
      ? badge(`${picked.connections} connections${picked.hasMessages ? ' + messages' : ''} from export`, 'ok')
      : badge('no export yet'),
  ];
  li.append(
    controlsGroup(
      [
        button('Request my data', 'ghost', () => window.dunbar.openExportUrl('linkedin')),
        button('Choose export…', 'secondary', () => onPickLinkedin()),
      ],
      badges,
    ),
  );
}

// Pick a LinkedIn export the user downloaded. Like the archive "I have the ZIP" affordance, this only
// STAGES the file (main remembers the path + validates it); the import itself is folded into the
// "Import to Dunbar" batch when the row's checkbox is checked. Choosing a file auto-selects the row.
async function onPickLinkedin() {
  els.status.textContent = 'Choosing your LinkedIn export…';
  try {
    const res = await window.dunbar.pickLinkedin();
    if (!res || res.canceled) {
      els.status.textContent = '';
      return;
    }
    if (res.error) {
      els.status.textContent = `Couldn’t read that LinkedIn export: ${res.error}`;
      return;
    }
    if (res.empty) {
      els.status.textContent =
        'No Connections.csv or messages.csv found in that file. Choose the larger LinkedIn archive.';
      return;
    }
    pickedLinkedin = { connections: res.connections, hasMessages: res.hasMessages };
    // Surface the "ready" confirmation as the bottom-centered white toast strip (reusing the shared
    // toast component's bottom-center placement) rather than the middle-of-screen popup, shown once
    // per successful pick.
    els.status.textContent = '';
    showToast({
      key: 'linkedin-staged',
      placement: 'bottom-center',
      title: 'LinkedIn export ready — it’ll import when you press Import.',
    });
    renderSources();
    setActionsEnabled();
  } catch (err) {
    els.status.textContent = `Couldn’t read that LinkedIn export: ${err && err.message ? err.message : err}`;
  }
}

/**
 * The standalone Google Calendar row (top-level sibling of Apple Calendar / Contacts). WIRED: this
 * runs the REAL desktop Google Calendar connect — the SAME capability the app view's own connect uses
 * — via a dedicated "Connect" button (no checkbox in the batch, because connecting is an interactive
 * OAuth that imports on its own). Clicking it calls `window.dunbar.connectGoogleCalendar()`, which in
 * main runs the loopback + PKCE OAuth in the system browser (lib/googleCalendarOauth.js) and then
 * forwards the tokens INTO the app view, where the EXISTING `importGoogleCalendar` + refresh-token
 * persist + background-sync registration run against appdb (dunbar-app `DesktopCalendarConnectBridge`
 * → `__dunbarConnectGoogleCalendar`). The import is NOT duplicated in the chrome. See onConnectGcal.
 *
 * Reuses the shared `.source` row layout (checkbox + logo + label + inline info + right-aligned
 * controls) so it matches the other top-level rows. The leading checkbox is a STATUS MIRROR of the
 * connected state — checked once Google Calendar is connected, unchecked before — and is DISABLED in
 * both states, because connecting/disconnecting is governed by the interactive OAuth "Connect…" button
 * (this row imports on connect and is NOT part of the batch `selectedDbSources()` selection). Keeping
 * it disabled + free of `data-kind` means it can't be swept into `setActionsEnabled()` /
 * `selectedDbSources()`, so the checkbox stays a purely visual consistency cue and never changes the
 * import batch or the Connect/pill flow.
 */
function renderGcalRow(src) {
  const li = document.createElement('li');
  li.className = 'source';

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.id = `src-${src.id}`;
  checkbox.dataset.sourceId = src.id;
  // Reflects connected state. The Connect… button (not this checkbox) drives connect, so the checkbox
  // is READ-ONLY rather than `disabled`: a disabled checkbox renders grey, but we want it to read the
  // same accent-blue as the other source rows. `data-kind="gcal"` keeps it out of the batch gate
  // (setActionsEnabled), and the click guard + tabindex make it non-interactive without the grey look.
  checkbox.checked = gcalConnected;
  checkbox.dataset.kind = 'gcal';
  checkbox.tabIndex = -1;
  checkbox.setAttribute('aria-readonly', 'true');
  checkbox.addEventListener('click', (e) => e.preventDefault());
  checkbox.setAttribute(
    'aria-label',
    gcalConnected ? 'Google Calendar connected' : 'Google Calendar not connected — use Connect to enable',
  );

  const label = document.createElement('label');
  label.className = 'label';
  label.setAttribute('for', checkbox.id);
  label.textContent = src.label;

  const logo = sourceLogo(src);
  if (logo) li.append(checkbox, logo, label);
  else li.append(checkbox, label);

  if (src.steps) li.append(infoAffordance(src.steps));

  const connectBtn = button(
    gcalBusy ? 'Connecting…' : gcalConnected ? 'Reconnect…' : 'Connect…',
    'secondary',
    onConnectGcal,
  );
  connectBtn.disabled = gcalBusy;

  const badges = [];
  if (gcalConnected) {
    // Compact connected pill: the connected-accounts label (primary + "+N more", shared-calendar ids
    // shown friendly), CSS-ellipsised so a long email / group id can't overflow or wrap the row. The
    // full raw account list stays available on hover via `title`.
    const connectedBadge = badge(gcalAccountsLabel || gcalStatusMessage || 'Connected ✓', 'ok');
    connectedBadge.classList.add('badge-accounts');
    if (gcalAccountsTitle) connectedBadge.title = gcalAccountsTitle;
    badges.push(connectedBadge);
  } else if (gcalStatusMessage) {
    badges.push(badge(gcalStatusMessage, 'warn'));
  }

  li.append(controlsGroup([connectBtn], badges));
  return li;
}

// ── Connections ▸ Mail (Apple Mail body mining, Option A) ─────────────────────────────────────────
// State backing the Mail connection row: the opt-in toggle (null = not yet read from settings) and
// the last local-coverage report from main. Both survive renderSources() rebuilds (module scope).
let mailEnabled = null; // tri-state: null unknown → resolved to boolean once mailConnectionGet lands
let mailEnabledLoading = false;
let mailCoverageReport = null; // { available, enabled, state, totalKnown, fullyCached, partial, percent, caveat, ... }
let mailCoverageLoading = false;

// Gmail deep-links that fix the two settings gating a full local history:
//   * Folder Size Limits → "Do not limit"  (Forwarding and POP/IMAP tab)
//   * "Show in IMAP" for the All Mail label (Labels tab)
// NOTE: no `/u/0/` account index — that pins the link to the FIRST signed-in Gmail, which opens the
// WRONG account (or a chooser) for anyone with multiple Google logins. Omitting it lets Gmail route to
// the currently-active/default account. The `#settings/...` fragment is Gmail's own settings router
// (verified current form) and is opened in the system browser via the open-external IPC.
const GMAIL_IMAP_SETTINGS_URL = 'https://mail.google.com/mail/#settings/fwdandpop';
const GMAIL_LABELS_SETTINGS_URL = 'https://mail.google.com/mail/#settings/labels';
// System Settings ▸ Internet Accounts (Ventura+ deep-link; verified current for Sonoma/Sequoia). Opened
// via the open-external IPC — its `x-apple.systempreferences:` scheme is allowlisted in main.js beside
// http/https/mailto — so the user can see/manage which mail accounts feed Dunbar.
const INTERNET_ACCOUNTS_URL = 'x-apple.systempreferences:com.apple.Internet-Accounts-Settings.extension';

/** Read the persisted Mail opt-in once (best-effort) so the toggle reflects its saved state. */
async function ensureMailEnabledLoaded() {
  if (mailEnabled !== null || mailEnabledLoading) return;
  mailEnabledLoading = true;
  try {
    const res = await window.dunbar.mailConnectionGet();
    mailEnabled = Boolean(res && res.enabled);
  } catch {
    mailEnabled = false;
  } finally {
    mailEnabledLoading = false;
    renderSources();
  }
}

/**
 * (Re)load the local-mail coverage from main. `force` re-fetches even when a report is cached (used on
 * every availability probe so re-opening Connections shows any improvement after the user syncs Mail).
 * Read-only + best-effort; a failure degrades to an 'unreadable' report. Re-renders on completion.
 */
async function loadMailCoverage(force = false) {
  if (mailCoverageLoading) return;
  if (mailCoverageReport && !force) return;
  mailCoverageLoading = true;
  try {
    mailCoverageReport = await window.dunbar.mailCoverage();
    if (mailCoverageReport && typeof mailCoverageReport.enabled === 'boolean') {
      mailEnabled = mailCoverageReport.enabled;
    }
  } catch {
    mailCoverageReport = { available: false, state: 'unreadable', totalKnown: 0, fullyCached: 0, partial: 0, percent: null };
  } finally {
    mailCoverageLoading = false;
    renderSources();
  }
}

/** Persist + apply the Mail opt-in toggle. Enabling kicks a fresh coverage read when FDA is granted. */
async function onToggleMail(checked) {
  mailEnabled = checked;
  try {
    await window.dunbar.mailConnectionSet(checked);
  } catch {
    /* best-effort — the toggle still reflects the user's choice in-session */
  }
  renderSources();
  if (checked && fdaGranted) loadMailCoverage(true);
}

/**
 * Build the RICH content node for the Mail row's inline ⓘ popover. ALL the coverage detail lives here
 * (the row itself stays compact — just Ready + a count). Copy is chosen from the coverage `state`:
 *   needs-fda / no-mail-store / unreadable → a single explanatory line (the actionable next step),
 *   healthy/partial → the honest "N of ~M (~P%)" figure, the "synced to this Mac" caveat, the
 *     download-more guidance, and the three Gmail/Mail deep-link actions.
 * The actions are ALWAYS present whenever there's local mail (not gated on a degraded state), so the
 * user can always reach the Gmail settings that widen their local history.
 */
function mailInfoContent(r) {
  const frag = document.createElement('span');
  frag.className = 'mail-info';
  const line = (text, cls) => {
    const d = document.createElement('div');
    d.className = cls ? `mail-info-line ${cls}` : 'mail-info-line';
    d.textContent = text;
    return d;
  };

  if (!fdaGranted || !r || r.state === 'needs-fda') {
    frag.append(line('Grant Full Disk Access above so Dunbar can read the email Apple Mail has already downloaded to this Mac.'));
    return frag;
  }
  if (r.state === 'no-mail-store') {
    frag.append(line('Apple Mail isn’t set up on this Mac, so there’s no local mail to read. Add your account in Mail, let it sync, then check back.'));
    return frag;
  }
  if (r.state === 'unreadable') {
    frag.append(line('Couldn’t read the local Mail database. Make sure Full Disk Access is granted and Mail has run at least once.'));
    return frag;
  }

  const known = Number(r.totalKnown || 0);
  const full = Number(r.fullyCached || 0);
  const pct = typeof r.percent === 'number' ? Math.round(r.percent * 100) : (known ? Math.round((full / known) * 100) : 0);
  frag.append(line(`Dunbar can read ${full.toLocaleString()} of ~${known.toLocaleString()} emails already on this Mac (~${pct}%).`));
  frag.append(line(
    r.caveat || 'This counts mail already synced to this Mac by Apple Mail — which can be fewer than everything on Gmail.',
    'mail-info-muted',
  ));
  frag.append(line('To download more of your mail locally, set Gmail’s folder size limits to “Do not limit”, then open Mail and let it finish syncing.'));

  const accountsBlock = mailAccountsBlock(r);
  if (accountsBlock) frag.append(accountsBlock);

  frag.append(mailTouchpointsSection());

  const actions = controlsGroup(
    [
      button('Gmail: don’t limit folder size', 'ghost', () => window.dunbar.openExternal(GMAIL_IMAP_SETTINGS_URL)),
      button('Gmail: show All Mail in IMAP', 'ghost', () => window.dunbar.openExternal(GMAIL_LABELS_SETTINGS_URL)),
      button('Manage accounts in System Settings', 'ghost', () => window.dunbar.openExternal(INTERNET_ACCOUNTS_URL)),
      button('Open Mail', 'ghost', () => window.dunbar.openMailApp()),
    ],
    [],
  );
  actions.classList.add('mail-info-actions');
  frag.append(actions);
  return frag;
}

/**
 * The "which mailboxes am I reading" block for the ⓘ popover: one line per connected account with its
 * resolved email address (from coverage metadata) and its own coverage figure. Accounts whose address
 * couldn't be resolved fall back to a truthful "Gmail account" / "Mail account" label. Returns null
 * when the report carries no per-account breakdown.
 */
function mailAccountsBlock(r) {
  const accounts = Array.isArray(r.accounts) ? r.accounts : [];
  if (!accounts.length) return null;
  const wrap = document.createElement('div');
  wrap.className = 'mail-info-line mail-info-accounts';

  const head = document.createElement('div');
  head.className = 'mail-info-accounts-head';
  head.textContent = accounts.length === 1 ? 'Reading this account:' : `Reading these ${accounts.length} accounts:`;
  wrap.append(head);

  const list = document.createElement('ul');
  list.className = 'mail-info-accounts-list';
  for (const a of accounts) {
    const item = document.createElement('li');
    const label = a && a.address ? a.address : (a && a.isGmail ? 'Gmail account' : 'Mail account');
    const full = Number((a && a.fullyCached) || 0).toLocaleString();
    const known = Number((a && a.known) || 0).toLocaleString();
    const name = document.createElement('span');
    name.className = 'mail-info-account-name';
    name.textContent = label;
    const count = document.createElement('span');
    count.className = 'mail-info-muted';
    count.textContent = ` — ${full} of ~${known}`;
    item.append(name, count);
    list.append(item);
  }
  wrap.append(list);
  return wrap;
}

/** Format an epoch-ms last-contacted as YYYY-MM-DD (or '—' when absent). */
function mailTpDate(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  return new Date(Number(ms)).toISOString().slice(0, 10);
}

/**
 * The OPT-IN "update last-contacted from email" flow inside the Mail ⓘ. Off by default: nothing runs
 * until the user clicks Preview (a read-only dry-run). The preview renders the impact + a list of top
 * movers and only THEN offers Apply (the sole write). Apply is idempotent/re-runnable and only ever
 * advances a person's last-contacted, never regresses it.
 */
function mailTouchpointsSection() {
  const wrap = document.createElement('div');
  wrap.className = 'mail-info-line mail-tp';

  const head = document.createElement('div');
  head.className = 'mail-info-accounts-head';
  head.textContent = 'Update last-contacted from email';

  const desc = document.createElement('div');
  desc.className = 'mail-info-muted';
  desc.textContent =
    'Uses email send/receive dates for ~100% of known mail (vs ~71% for Discover’s body reading). '
    + 'This changes last-contacted, which drives Today nudges and the Circles “days ago”. It’s off by '
    + 'default — preview the impact first. Applying only ever moves a date forward, and is re-runnable.';

  const body = document.createElement('div');
  body.className = 'mail-tp-body';

  const previewBtn = button('Preview last-contacted updates', 'ghost', async () => {
    body.textContent = 'Computing preview…';
    let res;
    try {
      res = await window.dunbar.mailTouchpointsPreview();
    } catch {
      body.textContent = 'Preview failed — please try again.';
      return;
    }
    renderMailTouchpointsPreview(body, res);
  });
  const actions = controlsGroup([previewBtn], []);
  actions.classList.add('mail-info-actions');

  wrap.append(head, desc, actions, body);
  return wrap;
}

/** Render a completed dry-run preview into `container`, with an Apply button when there are changes. */
function renderMailTouchpointsPreview(container, res) {
  container.textContent = '';
  const line = (text, cls) => {
    const d = document.createElement('div');
    d.className = cls ? `mail-info-line ${cls}` : 'mail-info-line';
    d.textContent = text;
    return d;
  };

  if (!res || res.available === false) {
    container.append(line(res && res.state === 'needs-fda' ? 'Grant Full Disk Access first.' : 'Couldn’t read local Mail.'));
    return;
  }

  const s = res.stats || {};
  container.append(line(
    `${Number(res.totalChanged || 0).toLocaleString()} people would get a newer last-contacted `
    + `(${Number(res.movedGt30 || 0).toLocaleString()} by more than 30 days).`,
  ));
  container.append(line(
    `Matched ${Number(res.matchedPeople || 0).toLocaleString()} people · `
    + `${Number(res.unmatchedAddresses || 0).toLocaleString()} addresses matched no one. `
    + `Excluded ${Number(s.bulkDropped || 0).toLocaleString()} bulk, `
    + `${Number(s.fanoutDropped || 0).toLocaleString()} fan-out, `
    + `${Number(s.listOnlyDropped || 0).toLocaleString()} list-only.`,
    'mail-info-muted',
  ));

  const movers = Array.isArray(res.movers) ? res.movers : [];
  if (movers.length) {
    const list = document.createElement('ul');
    list.className = 'mail-tp-movers';
    for (const m of movers.slice(0, 8)) {
      const li = document.createElement('li');
      const delta = m.deltaDays == null ? 'new' : `+${Number(m.deltaDays).toLocaleString()}d`;
      const who = m.name || m.matchedAddress || '(unknown)';
      li.textContent = `${who}: ${mailTpDate(m.currentLastContactedAt)} → ${mailTpDate(m.proposedLastContactedAt)} (${delta}, ${Number(m.messageCount || 0).toLocaleString()} msgs)`;
      list.append(li);
    }
    container.append(list);
  }

  if (Number(res.totalChanged || 0) > 0) {
    const applyBtn = button('Apply to my data', 'primary', async () => {
      applyBtn.disabled = true;
      applyBtn.textContent = 'Applying…';
      let ap;
      try {
        ap = await window.dunbar.mailTouchpointsApply();
      } catch {
        applyBtn.textContent = 'Apply failed';
        applyBtn.disabled = false;
        return;
      }
      container.textContent = '';
      container.append(line(
        ap && ap.ok
          ? `Updated ${Number(ap.peopleChanged || 0).toLocaleString()} people. Re-run anytime — it only advances dates, never regresses them.`
          : `Apply failed: ${ap && ap.error ? ap.error : 'unknown error'}`,
      ));
    });
    const applyRow = controlsGroup([applyBtn], []);
    applyRow.classList.add('mail-info-actions');
    container.append(applyRow);
  } else {
    container.append(line('Nothing to change — every matched person already has a newer last-contacted.', 'mail-info-muted'));
  }
}

/** The compact warn-pill text for a degraded coverage state (detail stays in the ⓘ popover). */
function mailShortStatus(r) {
  if (!r || r.state === 'needs-fda') return 'Grant Full Disk Access';
  if (r.state === 'no-mail-store') return 'Apple Mail not set up';
  if (r.state === 'unreadable') return 'Can’t read local mail';
  return 'Not available';
}

/**
 * The Mail connection row — now the SAME standard pattern as the db/Contacts rows (shared checkbox +
 * logo + label built by renderSources; this fills in the inline ⓘ + right-aligned status badges).
 * The leading checkbox is the persistent Assistant opt-in (onToggleMail → persisted in main), NOT a
 * batch-import selection. FDA-gated exactly like the db rows: locked until Full Disk Access is granted.
 * When available the row shows a green "Ready" pill + a compact available-email count; every other
 * detail (coverage figure, caveat, Gmail/Mail actions) lives in the inline ⓘ popover.
 */
function renderMailRow(li, checkbox, src) {
  ensureMailEnabledLoaded();

  // FDA is the one gate for reading the local Mail store — lock the row with the section like db rows.
  if (!fdaGranted) {
    li.classList.add('locked');
    checkbox.checked = false;
    checkbox.disabled = true;
    li.append(infoAffordance(mailInfoContent(null)));
    li.append(controlsGroup([], [badge('Locked')]));
    return;
  }

  if (!mailCoverageReport && !mailCoverageLoading) loadMailCoverage(false);
  const r = mailCoverageReport;

  // The checkbox is the persistent opt-in (enable mining), not a one-shot selection.
  checkbox.disabled = false;
  checkbox.checked = Boolean(mailEnabled);
  checkbox.setAttribute('aria-label', mailEnabled ? 'Mail connected' : 'Mail not connected');
  checkbox.addEventListener('change', (e) => onToggleMail(e.target.checked));

  // Inline ⓘ holds ALL the detail; the row stays compact.
  li.append(infoAffordance(mailInfoContent(r)));

  // Right-aligned status badges: Ready + an available-email count (mirrors the other rows' pills).
  const badges = [];
  const degraded = !r || r.state === 'needs-fda' || r.state === 'no-mail-store' || r.state === 'unreadable';
  if (mailCoverageLoading && !r) {
    badges.push(badge('Checking…'));
  } else if (degraded) {
    badges.push(badge(mailShortStatus(r), 'warn'));
  } else {
    // Count on the LEFT, Ready pill on the RIGHT (swapped per feedback).
    badges.push(badge(`${Number(r.fullyCached || 0).toLocaleString()} emails`));
    badges.push(badge('Ready', 'ok'));
  }
  li.append(controlsGroup([], badges));
}

/**
 * Run the Google Calendar connect from the row's Connect button. Delegates the whole flow to
 * main via `window.dunbar.connectGoogleCalendar()` (OAuth in the system browser → forward tokens to the
 * app view's importer), then reflects the outcome with the panel's shared status + toast surfaces —
 * exactly like the other rows. On a user cancel / denied consent / timeout, or when the app view isn't
 * loaded yet, main resolves { ok:false, error } and we degrade gracefully (no crash, clear message,
 * and NEVER "Coming soon"). On success we reload the app view so the imported meeting contacts show.
 */
async function onConnectGcal() {
  if (gcalBusy) return;
  gcalBusy = true;
  gcalStatusMessage = '';
  renderSources();
  els.status.textContent = 'Opening Google to connect your Calendar…';
  try {
    const res = await window.dunbar.connectGoogleCalendar();
    if (!res || !res.ok) {
      // Cancel/deny/timeout, or the app view wasn't ready — soft, retry-oriented copy (mirrors how the
      // in-app connect surfaces a failed/cancelled attempt). `res.error` is a diagnostic string.
      gcalConnected = false;
      gcalStatusMessage = 'Not connected';
      els.status.textContent = '';
      showToast({
        kind: 'error',
        key: 'gcal-connect',
        title: 'Couldn’t connect Google Calendar',
        body: 'Connecting was cancelled or didn’t finish. You can try again.',
      });
      return;
    }
    gcalConnected = true;
    const people = typeof res.people === 'number' ? res.people : 0;
    // The connected pill is driven by the compact connected-accounts summary, not the raw app message
    // (which can be a long "N Google accounts · a@x, family…@group.calendar.google.com"). Re-read the
    // freshly-persisted marker so the pill shows the same clean label a restart would. If the marker
    // isn't readable yet (rare race), fall back to a compact label derived from this run's result.
    gcalStatusMessage = '';
    const refreshed = await refreshGcalStatus();
    if (!refreshed) {
      gcalConnected = true;
      gcalAccountsLabel = compactGcalLabelFallback(res.email);
      gcalAccountsTitle = typeof res.email === 'string' ? res.email : '';
    }
    els.status.textContent = '';
    showToast({
      kind: 'success',
      key: 'gcal-connect',
      title: 'Google Calendar connected',
      body:
        people > 0
          ? `Sorted ${fmtCount(people)} people from your meetings.`
          : 'Connected — no new meeting contacts this time.',
    });
    // The events were imported into the shared app DB inside the app view — reload it so Circles/Today
    // reflect the new people, and reveal the post-import "Continue" affordance like the batch import.
    reloadAppView();
    revealPostImport();
  } catch (err) {
    // The bridge is designed to never reject, but guard anyway so the button always re-enables.
    gcalConnected = false;
    gcalStatusMessage = 'Not connected';
    els.status.textContent = `Couldn’t connect Google Calendar: ${err && err.message ? err.message : err}`;
  } finally {
    gcalBusy = false;
    renderSources();
  }
}

/**
 * A compact, never-ugly fallback pill label from a single connect result's account id — used only in
 * the rare case the persisted marker isn't readable immediately after connect. A Google group/shared-
 * calendar resource id (`…@group.calendar.google.com`) is a machine identifier, so it's shown as a
 * friendly "Shared calendar" rather than the raw id; a real inbox is shown as-is. The normal path uses
 * the main-computed label from refreshGcalStatus instead.
 */
function compactGcalLabelFallback(email) {
  const value = typeof email === 'string' ? email.trim() : '';
  if (!value) return 'Connected';
  return value.toLowerCase().endsWith('@group.calendar.google.com') ? 'Shared calendar' : value;
}

/**
 * Read the PERSISTED Google Calendar connected state from main and reflect it in module state
 * (`gcalConnected` + the compact `gcalAccountsLabel` / `gcalAccountsTitle` pill). Returns true when a
 * connection is on file. This is the seam that fixes the "connected state doesn't survive a reload"
 * bug: the flag is otherwise in-memory only, so without reading the persisted marker the row always
 * booted to "Connect…". Never throws — a read failure leaves the current state untouched and returns
 * false. Does NOT itself re-render; callers decide when to repaint.
 */
async function refreshGcalStatus() {
  try {
    const status = await window.dunbar.getGoogleCalendarStatus();
    if (status && status.connected) {
      gcalConnected = true;
      gcalAccountsLabel = status.label || 'Connected';
      gcalAccountsTitle = status.title || '';
      return true;
    }
  } catch {
    // Best-effort rehydration — a read hiccup just leaves the row in its current (default) state.
  }
  return false;
}

/**
 * Startup rehydration: if Google Calendar is already connected (a persisted refresh-token/connected-
 * account marker exists), flip the row to its Connected/Reconnect… pill — with the compact accounts
 * label + tooltip — instead of the default "Connect…" button, WITHOUT re-authing. Re-renders only when
 * a connection is actually found so it never disturbs the not-connected default. Called once on boot.
 */
async function rehydrateGcalConnection() {
  const connected = await refreshGcalStatus();
  if (connected) renderSources();
}

function renderSources() {
  els.sourceList.replaceChildren();
  for (const src of CATALOG) {
    // Google Calendar is a checkbox-less "Connect" row (interactive OAuth, not a batch source), so it
    // builds its own <li> via renderGcalRow rather than the shared checkbox path below.
    if (src.kind === 'gcal') {
      els.sourceList.append(renderGcalRow(src));
      continue;
    }
    const li = document.createElement('li');
    li.className = 'source';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = `src-${src.id}`;
    checkbox.dataset.sourceId = src.id;
    checkbox.dataset.kind = src.kind;

    const label = document.createElement('label');
    label.className = 'label';
    label.setAttribute('for', checkbox.id);
    label.textContent = src.label;

    // Brand/system logo badge beside the label (matches the mobile connect-source rows).
    const logo = sourceLogo(src);
    if (logo) li.append(checkbox, logo, label);
    else li.append(checkbox, label);

    // Instruction copy (when a source has any) is revealed from an inline info popover so the row
    // stays a single line — see infoAffordance. Sits right after the label, before the controls.
    if (src.steps) li.append(infoAffordance(src.steps));

    if (src.kind === 'archive') renderArchiveRow(li, checkbox, src);
    // Phone calls reuse the FDA-gated `db` row treatment (auto-check when Ready, availability badges).
    else if (src.kind === 'callhistory') renderDbRow(li, checkbox, src);
    else if (src.kind === 'mail') renderMailRow(li, checkbox, src);
    else if (src.kind === 'contacts') renderContactsRow(li, checkbox, src);
    else if (src.kind === 'spreadsheet') renderSpreadsheetRow(li, checkbox, src);
    else if (src.kind === 'email') renderEmailRow(li, checkbox, src);
    else if (src.kind === 'linkedin') renderLinkedinRow(li, checkbox, src);
    else renderDbRow(li, checkbox, src);

    els.sourceList.append(li);
  }
}

/** DB source ids the user has selected (checked + enabled). */
function selectedDbSources() {
  return [...els.sourceList.querySelectorAll('input[data-kind="db"]')]
    .filter((c) => c.checked && !c.disabled)
    .map((c) => c.dataset.sourceId);
}

/** Archive platform ids the user has selected (checked + a parsed archive present). */
function selectedArchives() {
  return [...els.sourceList.querySelectorAll('input[data-kind="archive"]')]
    .filter((c) => c.checked && !c.disabled)
    .map((c) => c.dataset.sourceId);
}

/** Whether a given source id's checkbox is currently checked AND enabled. */
function isSourceChecked(id) {
  const cb = document.getElementById(`src-${id}`);
  return Boolean(cb && cb.checked && !cb.disabled);
}

async function onPickArchive(platform) {
  els.status.textContent = `Reading ${platform} archive…`;
  try {
    const res = await window.dunbar.pickArchive(platform);
    if (res.canceled) {
      els.status.textContent = '';
      return;
    }
    if (res.empty || !res.count) {
      els.status.textContent = `No messages or friends found in that ${platform} archive.`;
      return;
    }
    pickedArchives[platform] = { count: res.count, format: res.format };
    els.status.textContent =
      res.format === 'html'
        ? `${platform}: ${res.count} people from archive (HTML export — imported, but JSON is more reliable).`
        : `${platform}: ${res.count} people from archive.`;
    renderSources();
    setActionsEnabled();
  } catch (err) {
    els.status.textContent = `Couldn't read that archive: ${err && err.message ? err.message : err}`;
  }
}

// Pick a CSV the user exported elsewhere. Unlike an import-on-click, this only STAGES the file: we
// keep its text in `pickedSpreadsheet` and auto-select the row, so it's folded into the batch when the
// user presses "Import to Dunbar" (reconciling the checkbox pattern with the required file selection).
async function onPickSpreadsheet() {
  els.status.textContent = 'Choosing a spreadsheet…';
  try {
    const res = await window.dunbar.pickSpreadsheet();
    if (!res || res.canceled) {
      els.status.textContent = '';
      return;
    }
    if (res.error) {
      els.status.textContent = `Couldn’t read that file: ${res.error}`;
      return;
    }
    pickedSpreadsheet = { csv: res.csv };
    spreadsheetSelected = true;
    els.status.textContent = 'Spreadsheet ready — it’ll import when you press Import.';
    renderSources();
    setActionsEnabled();
  } catch (err) {
    els.status.textContent = `Couldn’t read that file: ${err && err.message ? err.message : err}`;
  }
}

// ── Email (IMAP) connect form ─────────────────────────────────────────────────────
// A small modal collects server + email + an app-specific password. Submitting STAGES the creds in
// the renderer (session-only) and auto-selects the Email row; the actual headers-only fetch happens
// in main when the user presses "Import to Dunbar". The password is never persisted or logged.

// Per-provider "how to create an app-specific password" help shown in the Connect-email form.
// Links open in the default browser via the open-export-url IPC (never the Electron window).
const EMAIL_ASP_HELP = {
  gmail: {
    steps:
      'Gmail requires 2-Step Verification. Turn it on, then create a 16-character app password ' +
      'at Google Account ▸ Security ▸ App passwords and paste it above.',
    linkLabel: 'Open Google app passwords',
    linkKey: 'asp-gmail',
  },
  icloud: {
    steps:
      'With two-factor authentication on, sign in at account.apple.com ▸ Sign-In and Security ▸ ' +
      'App-Specific Passwords ▸ Generate, then paste that password above (not your Apple ID password).',
    linkLabel: 'Open Apple app-specific passwords',
    linkKey: 'asp-icloud',
  },
  outlook: {
    steps:
      'If your account uses two-step verification, create an app password at account.microsoft.com ▸ ' +
      'Security ▸ Advanced security options ▸ App passwords. (Work/school 365 accounts may have this ' +
      'disabled by an admin.)',
    linkLabel: 'Open Microsoft app passwords',
    linkKey: 'asp-outlook',
  },
};

/** Populate the provider dropdown from main's presets (host/port/secure only — no credentials). */
async function ensureEmailPresets() {
  if (emailPresets) return emailPresets;
  try {
    emailPresets = (await window.dunbar.emailPresets()) || {};
  } catch {
    emailPresets = {};
  }
  els.emailProvider.replaceChildren();
  const custom = document.createElement('option');
  custom.value = '';
  custom.textContent = 'Custom / other';
  els.emailProvider.append(custom);
  for (const [key, preset] of Object.entries(emailPresets)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = preset.label || key;
    els.emailProvider.append(opt);
  }
  return emailPresets;
}

/** Prefill host/port from the chosen provider preset (leaves the address/password untouched). */
function applyEmailPreset() {
  const preset = emailPresets && emailPresets[els.emailProvider.value];
  if (preset) {
    els.emailHost.value = preset.host || '';
    els.emailPort.value = preset.port || 993;
  }
}

/** Show provider-specific app-password steps + link (hidden for Custom / unknown providers). */
function updateEmailAspHelp() {
  const help = EMAIL_ASP_HELP[els.emailProvider.value];
  if (!help) {
    els.emailAspHelp.hidden = true;
    return;
  }
  els.emailAspSteps.textContent = help.steps;
  els.emailAspLink.textContent = help.linkLabel;
  els.emailAspLink.hidden = false;
  els.emailAspHelp.hidden = false;
}

async function openEmailForm() {
  await ensureEmailPresets();
  els.emailError.hidden = true;
  // Prefill from any previously-staged creds (password intentionally NOT restored into the field).
  if (stagedEmailCreds) {
    els.emailHost.value = stagedEmailCreds.host || '';
    els.emailPort.value = stagedEmailCreds.port || 993;
    els.emailUser.value = stagedEmailCreds.user || '';
  }
  els.emailPass.value = '';
  updateEmailAspHelp();
  els.emailConnect.hidden = false;
  els.emailUser.focus();
}

function closeEmailForm() {
  els.emailConnect.hidden = true;
  // Clear the password field the moment the modal closes so it doesn't linger in the DOM.
  els.emailPass.value = '';
}

/** Stage the entered creds (session-only) and select the Email row; import happens on the batch. */
function onEmailSubmit(event) {
  event.preventDefault();
  const host = els.emailHost.value.trim();
  const user = els.emailUser.value.trim();
  const password = els.emailPass.value; // not trimmed — passwords may include spaces
  const port = Number(els.emailPort.value) || 993;
  if (!host || !user || !password) {
    els.emailError.textContent = 'Enter the IMAP server, your email address and an app-specific password.';
    els.emailError.hidden = false;
    return;
  }
  stagedEmailCreds = { host, port, secure: true, user, password };
  emailSelected = true;
  closeEmailForm();
  els.status.textContent = `Email connected (${user}) — it’ll import when you press Import.`;
  renderSources();
  setActionsEnabled();
}

/**
 * Render the whole "Import from this Mac" section from the LAST-KNOWN state WITHOUT probing any
 * source — no `check-sources`, so nothing reads/stats another app's data. Used as the immediate
 * (synchronous) boot paint and as the FDA-ABSENT branch of syncPermissionsPassively(): when Full
 * Disk Access is not granted we render the locked default without ever touching another app's data,
 * so the macOS "…access data from other apps" (TCC App Data) prompt can't fire. Retained module
 * state means a source already granted + probed earlier THIS session still shows "Ready" on reopen;
 * a fresh launch shows the locked default with the single "Grant Full Disk Access…" control.
 */
function renderSectionFromCache() {
  renderFdaSection();
  renderSources();
  setActionsEnabled();
}

/**
 * SOURCE PROBING path — reads other apps' data (Messages/WhatsApp/Calendar/Contacts) via
 * `check-sources`. This app-data read is what can surface the TCC "App Data" prompt, so it must run
 * ONLY when Full Disk Access is already granted (FDA suppresses that prompt) or from an explicit
 * user action (Grant / connect / import). It is DISTINCT from the prompt-free `check-fda` probe
 * (refreshFda) that may run passively. The passive path reaches this only via
 * syncPermissionsPassively() once FDA is confirmed granted. Calling it marks the session as
 * user-initiated so later refreshes are allowed. Belt-and-suspenders: main.js `check-sources` also
 * returns the locked snapshot unless FDA is granted, so even this call reads no app-data without FDA.
 */
async function refreshAvailability() {
  hasUserInitiatedProbe = true;
  try {
    const sources = await window.dunbar.checkSources();
    availabilityById = Object.fromEntries(sources.map((s) => [s.id, s]));
  } catch {
    availabilityById = {};
  }
  await refreshFda();
  renderFdaSection();
  // Only rebuild the source rows when the availability/FDA snapshot actually changed. This keeps a
  // no-op passive refresh (e.g. the window-focus probe that fires when the user returns from "Request
  // my data" in the browser) from destroying the row the user is about to click — the race that made
  // the LinkedIn/archive "Choose export…" button need two clicks. A genuine change (FDA newly granted,
  // a source becoming readable) still re-renders. Direct pick handlers call renderSources() themselves,
  // so a newly-staged export still shows immediately.
  const signature = JSON.stringify({ fda: fdaGranted, sources: availabilityById });
  if (signature !== lastSourceRenderSignature) {
    lastSourceRenderSignature = signature;
  renderSources();
  }
  // Re-read local-mail coverage on each availability probe (overlay open / window focus / FDA grant)
  // so the Mail row reflects any newly-synced mail. Read-only + best-effort; it re-renders on its own.
  if (fdaGranted) loadMailCoverage(true);
  const anyReady = setActionsEnabled();
  if (!anyReady) {
    els.status.textContent = 'No readable sources yet — connect a source or pick an archive.';
  }
}

/**
 * Passive permission sync — the entry point for boot, window focus, and Connect & Sync panel open.
 * It ALWAYS runs the PROMPT-FREE FDA probe (`check-fda` → definitively FDA-gated canary paths only,
 * never an app-data container), so it can auto-detect an existing Full Disk Access grant WITHOUT
 * firing the macOS "…access data from other apps" (TCC App Data) prompt. Then:
 *   - FDA granted   → mark the session user-initiated and run the SOURCE probe (refreshAvailability),
 *                     so every row reflects its real availability (green "Ready" etc.) with NO click.
 *                     Reading app-data is prompt-free here because FDA already suppresses the prompt.
 *   - FDA not granted → render the locked state from cache only; NEVER call the app-data source probe,
 *                     so no other app's data is read while FDA is absent.
 * This is what makes "grant FDA in System Settings, return to the app / reopen Connections" unlock
 * automatically, while preserving the invariant that we never touch app-data without FDA.
 */
async function syncPermissionsPassively() {
  await refreshFda();
  if (fdaGranted) {
    hasUserInitiatedProbe = true;
    await refreshAvailability();
  } else {
    renderSectionFromCache();
  }
}

// ── Assistant (WS-A chrome shell) ───────────────────────────────────────────────────────────────
// The Assistant view is desktop CHROME (not an embedded app route). This block owns its prereq
// probes (Apple Intelligence + Full Disk Access), the Discover gate, and the persisted selector
// scaffolding. The crawl, model-provider logic, and review UI are later workstreams (WS-D/WS-E) —
// the seams are marked with TODO(WS-*).

// Persisted selector keys (synced `settings` table) + their WS-A defaults. Only the Apple FM provider
// + review/scan defaults are live for WS-A; the other provider options are disabled placeholders.
const ASSISTANT_SETTING_KEYS = {
  provider: 'assistant_model_provider',
  reviewMode: 'assistant_review_mode',
  scanScope: 'assistant_scan_scope',
};

/**
 * Automatic "Assistant Request" for newly-added contacts. Kept OUT of ASSISTANT_SETTING_KEYS above
 * because those are `<select>`s driven by a shared loop with a "default value" string; this is a
 * boolean whose UNSET state means OFF (strictly opt-in), which needs its own load/persist. Mirrors
 * main.js (lib/autoInfoRequest.js AUTO_REQUEST_ENABLED_KEY) — only the literal 'true' is on.
 */
const ASSISTANT_AUTO_REQUEST_KEY = 'assistant_auto_request_enabled';
const ASSISTANT_SETTING_DEFAULTS = {
  [ASSISTANT_SETTING_KEYS.provider]: 'apple-fm',
  [ASSISTANT_SETTING_KEYS.reviewMode]: 'review',
  [ASSISTANT_SETTING_KEYS.scanScope]: '2y',
};
// BYO (bring-your-own) provider config keys — text/checkbox, handled separately from the selects.
const ASSISTANT_BYO_KEYS = {
  endpoint: 'assistant_byo_endpoint',
  model: 'assistant_byo_model',
  allowNonLoopback: 'assistant_byo_allow_nonloopback',
};

// Last known Apple Intelligence availability + FDA grant + the SELECTED provider's availability, so
// the Discover gate can be recomputed without re-probing. Mirrors the module-level `fdaGranted`.
let assistantAiAvailable = false;
let assistantFdaGranted = false;
let assistantSelectedProviderAvailable = false;
let assistantDownloadInProgress = false;

/**
 * Render one Requirements row: a description line plus a status badge and (when not satisfied) a fix
 * button that deep-links the right System Settings pane. Reuses the shared badge()/button() helpers,
 * mirroring the Connect panel's FDA affordance.
 */
function renderAssistantReq(descEl, controlsEl, { descText, badgeText, badgeKind, fixLabel, onFix }) {
  if (descEl) descEl.textContent = descText || '';
  if (!controlsEl) return;
  controlsEl.replaceChildren();
  controlsEl.append(badge(badgeText, badgeKind));
  if (fixLabel && typeof onFix === 'function') controlsEl.append(button(fixLabel, 'secondary', onFix));
}

/**
 * Probe BOTH Assistant prerequisites, paint their badges, and toggle the Discover button.
 *   - Apple Intelligence via `check-apple-intelligence` (spawns the native helper in main).
 *   - Full Disk Access via the existing prompt-free `check-fda` probe (refreshFda).
 * Discover is enabled only when the selected provider is ready (Apple FM = available for WS-A) AND
 * FDA is granted. Run on view open + on window focus (so granting a prereq and returning unlocks it
 * with no extra click), mirroring syncPermissionsPassively. Never throws.
 */
async function refreshAssistantPrereqs() {
  if (els.assistantAiDesc) els.assistantAiDesc.textContent = 'Checking…';
  if (els.assistantFdaDesc) els.assistantFdaDesc.textContent = 'Checking…';

  // Apple Intelligence (on-device model) via the native helper.
  let ai = { available: false, detail: '', enableSteps: '' };
  try {
    ai = await window.dunbar.checkAppleIntelligence();
  } catch {
    ai = { available: false, detail: 'Could not check Apple Intelligence on this Mac.' };
  }
  assistantAiAvailable = Boolean(ai && ai.available);
  if (assistantAiAvailable) {
    renderAssistantReq(els.assistantAiDesc, els.assistantAiControls, {
      descText: 'On-device model ready — nothing leaves your Mac.',
      badgeText: '✓ Ready',
      badgeKind: 'ok',
    });
  } else {
    renderAssistantReq(els.assistantAiDesc, els.assistantAiControls, {
      descText: (ai && ai.detail) || 'Apple Intelligence is not available on this Mac.',
      badgeText: 'Needs setup',
      badgeKind: 'warn',
      fixLabel: 'Open settings…',
      onFix: () => {
        window.dunbar.openAppleIntelligenceSettings().catch(() => {});
      },
    });
  }

  // Full Disk Access via the prompt-free probe (sets the module-level fdaGranted too).
  const fda = await refreshFda();
  if (fda) {
    renderAssistantReq(els.assistantFdaDesc, els.assistantFdaControls, {
      descText: 'Dunbar can read your local Messages on this Mac.',
      badgeText: '✓ Granted',
      badgeKind: 'ok',
    });
  } else {
    renderAssistantReq(els.assistantFdaDesc, els.assistantFdaControls, {
      descText: 'Dunbar needs Full Disk Access to read Messages on this Mac.',
      badgeText: 'Needs setup',
      badgeKind: 'warn',
      fixLabel: 'Grant access…',
      onFix: async () => {
        // Opens the Full Disk Access pane (main decides purely from the safe FDA probe), then re-checks.
        try {
          await window.dunbar.requestSource('imessage');
        } catch {
          /* ignore — re-probe below reflects reality */
        }
        refreshAssistantPrereqs();
      },
    });
  }

  assistantFdaGranted = Boolean(fda);

  // Discover gate is now provider-aware: it needs FDA granted AND the SELECTED provider available.
  // refreshAssistantProviderUi probes the selected provider (Apple FM / MLX / BYO), paints its
  // sub-UI, and calls updateAssistantDiscoverGate.
  await refreshAssistantProviderUi();
}

// The live gate for the Search pill: whether Discover can run, and (when it can't) the reason to show.
// updateAssistantDiscoverGate owns the prereq math; renderAssistantJob also calls setSearchPillGate to
// disable it mid-run. The pill's click handler reads these to decide run-vs-explain.
let assistantSearchGateEnabled = false;
let assistantSearchGateReason = 'Assistant Search unlocks once Full Disk Access is granted and your selected model is ready in Settings.';

/**
 * Reflect the Search pill's gate: enable/disable it, keep the stored reason in sync for the click
 * handler + the hover tooltip's title, and toggle a muted `.is-disabled` look. Safe before the pill
 * exists (guarded). `reason` is only meaningful when disabled.
 */
function setSearchPillGate(enabled, reason) {
  assistantSearchGateEnabled = Boolean(enabled);
  if (!enabled && reason) assistantSearchGateReason = reason;
  const pill = els.assistantChatToolSearch;
  if (!pill) return;
  pill.classList.toggle('is-disabled', !enabled);
  pill.setAttribute('aria-disabled', enabled ? 'false' : 'true');
}

// Discover unlocks when Full Disk Access is granted AND the selected model provider is available
// (Apple FM ready / MLX downloaded + runner present / BYO endpoint reachable).
function updateAssistantDiscoverGate() {
  const discoverEnabled = Boolean(assistantFdaGranted && assistantSelectedProviderAvailable);
  if (els.assistantDiscover) els.assistantDiscover.disabled = !discoverEnabled;
  if (els.assistantDiscoverHint) {
    els.assistantDiscoverHint.textContent = discoverEnabled
      ? ''
      : 'Discover unlocks once Full Disk Access is granted and your selected model is ready above.';
  }
  // Mirror the gate onto the Search pill (the real entry point now).
  setSearchPillGate(
    discoverEnabled,
    'Assistant Search unlocks once Full Disk Access is granted and your selected model is ready in Settings.',
  );
  // The automatic-request row's active/inert state follows the SAME model availability.
  updateAssistantAutoRequestUi();
}

/**
 * Reflect the automatic-request setting's real state.
 *
 * The tick is the user's PREFERENCE; whether it does anything also needs an available on-device model
 * (main.js `resolveAutoOutboundActive` is the authority — this is only the honest UI mirror of it).
 * With no model the row is disabled and says so, rather than showing a tick that quietly does nothing.
 * The stored preference is deliberately NOT rewritten when the model is missing, so a user who has
 * this on keeps it on and it resumes when their model is ready.
 *
 * This hint carries only the STATE that the static markup can't: no model available, or switched off.
 * What the setting DOES is stated in the disclosure paragraph above it (.assistant-toggle-detail), so
 * the on-and-ready case adds nothing here rather than repeating that paragraph in miniature.
 */
function updateAssistantAutoRequestUi() {
  const modelReady = Boolean(assistantSelectedProviderAvailable);
  if (els.assistantAutoRequest) els.assistantAutoRequest.disabled = !modelReady;
  if (!els.assistantAutoRequestHint) return;
  if (!modelReady) {
    els.assistantAutoRequestHint.textContent =
      'Needs an on-device model. Until one is ready above, Dunbar sends nothing automatically.';
    return;
  }
  els.assistantAutoRequestHint.textContent = els.assistantAutoRequest && els.assistantAutoRequest.checked
    ? ''
    : 'Dunbar won’t message anyone automatically. You can still send requests yourself.';
}

// Show the sub-UI for the SELECTED provider and refresh its availability, then re-gate Discover.
// Apple FM reuses the already-probed availability; MLX/BYO probe via the provider IPC. Never throws.
async function refreshAssistantProviderUi() {
  const provider = els.assistantModelProvider ? els.assistantModelProvider.value : 'apple-fm';
  const isCloud = provider === 'openai' || provider === 'anthropic';
  if (els.assistantMlxStatus) els.assistantMlxStatus.hidden = provider !== 'mlx';
  if (els.assistantByoConfig) els.assistantByoConfig.hidden = provider !== 'byo';

  // The 2×2 grid's Model cell: cloud providers list their models live; on-device providers show a
  // single fixed, disabled entry so the cell always reads sensibly next to Provider.
  setGridModelForProvider(provider);

  // The cloud data-egress warning is a persistent, ONCE-EVER toast (see maybeShowCloudToast): raised the
  // first time a cloud provider is ever chosen, then never again — not on later loads or re-probes.
  // Leaving cloud just clears the on-screen card; the durable "already warned" flag persists.
  if (!isCloud) {
    dismissToast(ASSISTANT_CLOUD_TOAST_KEY);
  }

  if (provider === 'mlx') {
    assistantSelectedProviderAvailable = await refreshMlxStatus();
  } else if (provider === 'byo') {
    assistantSelectedProviderAvailable = await refreshByoStatus();
  } else if (isCloud) {
    assistantSelectedProviderAvailable = await refreshCloudStatus(provider);
  } else {
    assistantSelectedProviderAvailable = assistantAiAvailable; // apple-fm
  }
  updateAssistantDiscoverGate();
}

// Fill the grid's Model cell for the chosen provider. Cloud → enable + populate live; on-device →
// disable and show the one fixed model that provider runs, so the cell is never blank or misleading.
function setGridModelForProvider(provider) {
  const sel = els.assistantCloudModelSelect;
  if (!sel) return;
  if (provider === 'openai' || provider === 'anthropic') {
    sel.disabled = false;
    if (els.assistantModelHint) els.assistantModelHint.textContent = 'Fetched live with your API key.';
    populateCloudModel(provider);
    return;
  }
  sel.disabled = true;
  const fixed = provider === 'mlx'
    ? 'Llama 3.2 3B (local)'
    : provider === 'byo'
      ? 'Set in the local server config below'
      : 'Apple Intelligence (built-in)';
  const o = document.createElement('option');
  o.value = '';
  o.textContent = fixed;
  sel.replaceChildren(o);
  sel.value = '';
  if (els.assistantModelHint) {
    els.assistantModelHint.textContent = provider === 'byo'
      ? 'Chosen in the local server settings below.'
      : 'Runs entirely on this Mac — nothing to choose.';
  }
}

// The persistent cloud data-egress heads-up toast, keyed so it never stacks. It is a ONCE-EVER warning
// per cloud provider: raised the first time that provider is ever chosen, then NEVER re-raised — not by
// later re-probes, model changes, provider-UI refreshes, OR future app launches. The "already warned"
// set is persisted in localStorage (was an in-memory guard that reset every launch, so a stored cloud
// provider re-popped the toast on every load). A user dismissal is respected the same way.
const ASSISTANT_CLOUD_TOAST_KEY = 'assistant-cloud-egress';
const ASSISTANT_CLOUD_WARNED_KEY = 'dunbar.assistantCloudWarned';

/** The cloud providers the user has already seen the egress heads-up for (durable, best-effort). */
function loadCloudWarned() {
  try {
    const raw = window.localStorage.getItem(ASSISTANT_CLOUD_WARNED_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/** Has this cloud provider's egress heads-up already been shown (ever)? */
function hasWarnedCloud(provider) {
  return loadCloudWarned().includes(provider);
}

/** Remember (durably) that we've shown this provider's egress heads-up, so it never shows again. */
function markCloudWarned(provider) {
  try {
    const set = new Set(loadCloudWarned());
    set.add(provider);
    window.localStorage.setItem(ASSISTANT_CLOUD_WARNED_KEY, JSON.stringify([...set]));
  } catch {
    /* best-effort */
  }
}

function cloudProviderName(provider) {
  return provider === 'openai' ? 'OpenAI' : 'Claude (Anthropic)';
}

// Raise the persistent heads-up toast for a cloud provider. `detail` is the live connection line
// (e.g. "Connected to Anthropic with your API key."); `kind` flips the card to an error tone when the
// key is rejected/unreachable. Persistent: dismissAfterMs 0 → stays until the user or a provider
// switch clears it. Call via maybeShowCloudToast() so it fires only once per selection.
function showCloudToast(provider, { detail = '', kind = 'success' } = {}) {
  const name = cloudProviderName(provider);
  showToast({
    key: ASSISTANT_CLOUD_TOAST_KEY,
    kind,
    dismissAfterMs: 0,
    title: `Heads up: ${name} runs in the cloud`,
    body: `To find family and birthday details, Dunbar will send the message text it scans to ${name}’s `
      + 'servers using your API key. This is the one Assistant path where data leaves your Mac — the '
      + 'on-device options never do.',
    details: detail ? [detail] : [],
    closeLabel: `Dismiss the ${name} cloud notice`,
  });
}

// Show the egress warning at most ONCE EVER per cloud provider. Once shown, the provider is recorded in
// durable storage, so later refreshes / model changes / app launches for the SAME provider are no-ops.
function maybeShowCloudToast(provider, opts) {
  if (hasWarnedCloud(provider)) return;
  markCloudWarned(provider);
  showCloudToast(provider, opts);
}

// Probe a CLOUD provider (openai/anthropic) via its API key; raise the one-time egress toast with the
// live connection line. Never throws — a probe failure leaves the gate closed with an explanatory detail.
async function refreshCloudStatus(provider) {
  let avail = { available: false, reason: 'check-failed', detail: 'Could not check that provider.' };
  try {
    avail = await window.dunbar.assistantCheckProvider(provider);
  } catch {
    /* keep the fallback */
  }
  // Ignore a stale probe if the user switched providers mid-flight.
  if (els.assistantModelProvider && els.assistantModelProvider.value !== provider) {
    return Boolean(avail.available);
  }
  maybeShowCloudToast(provider, {
    detail: avail.detail || '',
    kind: avail.available ? 'success' : 'error',
  });
  return Boolean(avail.available);
}

// ── MLX one-click download UI (WS-D) ────────────────────────────────────────────────────────────
/** Probe MLX availability, paint the download/ready controls, and return whether it's runnable. */
async function refreshMlxStatus() {
  if (assistantDownloadInProgress) return false; // gate stays closed while downloading
  let avail = { available: false, reason: 'check-failed', detail: 'Could not check the MLX model.' };
  try {
    avail = await window.dunbar.assistantCheckProvider('mlx');
  } catch {
    /* keep the fallback */
  }
  if (els.assistantMlxDetail) els.assistantMlxDetail.textContent = avail.detail || '';
  if (els.assistantMlxProgress) els.assistantMlxProgress.hidden = true;
  if (els.assistantMlxControls) {
    els.assistantMlxControls.replaceChildren();
    if (avail.available) {
      els.assistantMlxControls.append(badge('✓ Ready', 'ok'));
    } else if (avail.downloadable) {
      els.assistantMlxControls.append(button('Download (~1.8 GB)', 'primary', startMlxDownload));
    } else {
      els.assistantMlxControls.append(badge('Unavailable', 'warn'));
    }
  }
  return Boolean(avail.available);
}

/** Show/update the MLX download progress bar. */
function showMlxProgress(percent, label) {
  if (els.assistantMlxProgress) els.assistantMlxProgress.hidden = false;
  if (els.assistantMlxProgressFill) els.assistantMlxProgressFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  if (els.assistantMlxProgressLabel) els.assistantMlxProgressLabel.textContent = label || '';
}

/** Kick off the one-click MLX weights download; progress arrives via onAssistantDownloadProgress. */
async function startMlxDownload() {
  if (assistantDownloadInProgress) return;
  assistantDownloadInProgress = true;
  assistantSelectedProviderAvailable = false;
  updateAssistantDiscoverGate();
  showMlxProgress(0, 'Starting download…');
  if (els.assistantMlxControls) {
    els.assistantMlxControls.replaceChildren(button('Cancel', 'secondary', () => {
      window.dunbar.assistantCancelDownload().catch(() => {});
    }));
  }
  let res = { ok: false };
  try {
    res = await window.dunbar.assistantDownloadModel('mlx');
  } catch (err) {
    res = { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    assistantDownloadInProgress = false;
  }
  if (res.ok) {
    showToast({ kind: 'success', title: 'Local model ready', body: 'The MLX model downloaded and verified.' });
  } else if (res.cancelled) {
    showToast({ title: 'Download cancelled', body: 'Your progress is kept — resume any time.' });
  } else {
    showToast({ kind: 'error', title: 'Download failed', body: res.error || 'The model download did not complete.' });
  }
  await refreshAssistantProviderUi();
}

// ── BYO local-endpoint UI (WS-D) ────────────────────────────────────────────────────────────────
/** Probe the configured BYO endpoint, paint status + the non-loopback warning, return availability. */
async function refreshByoStatus() {
  const endpoint = els.assistantByoEndpoint ? els.assistantByoEndpoint.value.trim() : '';
  const model = els.assistantByoModel ? els.assistantByoModel.value.trim() : '';
  const allowNonLoopback = Boolean(els.assistantByoAllow && els.assistantByoAllow.checked);
  let avail = { available: false, reason: 'not-configured', detail: '' };
  try {
    avail = await window.dunbar.assistantCheckProvider('byo', { endpoint, model, allowNonLoopback });
  } catch {
    /* keep the fallback */
  }
  if (els.assistantByoDetail) els.assistantByoDetail.textContent = avail.detail || '';
  const blocked = avail.reason === 'non-loopback-blocked' || avail.requiresConfirm === true;
  if (els.assistantByoWarning) els.assistantByoWarning.hidden = !blocked;
  if (blocked && els.assistantByoWarningText) {
    els.assistantByoWarningText.textContent = avail.detail
      || 'This endpoint is not a local address. Message text would be sent off this Mac.';
  }
  return Boolean(avail.available);
}

// ── AI-tool detection (WS-D): fold detected keys/runners straight into the Model dropdown ─────────
// The whole surface is the ONE provider dropdown: detection quietly runs on open and lights up (or
// greys out) the OpenAI/Claude options in place — there is no separate scan button or results list.
// Enable/disable a provider <option> and (optionally) relabel it.
function setProviderOption(value, enabled, label) {
  if (!els.assistantModelProvider) return;
  const opt = [...els.assistantModelProvider.options].find((o) => o.value === value);
  if (!opt) return;
  opt.disabled = !enabled;
  if (label) opt.textContent = label;
}

// Curated fallback model lists — used only when the live /models fetch can't run (offline / probe
// failed). The live list from the provider is preferred and supersedes these.
const ASSISTANT_CLOUD_MODEL_FALLBACK = {
  openai: ['gpt-4o-mini', 'gpt-4o'],
  anthropic: ['claude-3-5-haiku-latest', 'claude-3-5-sonnet-latest'],
};

// Persisted per-cloud-provider model choice keys, mirrored to a small cache so populate can pick the
// stored value without a round-trip. Kept in sync by the change handler wired in initAssistantSelectors.
const ASSISTANT_MODEL_KEYS = { openai: 'assistant_openai_model', anthropic: 'assistant_anthropic_model' };
let assistantStoredModels = { openai: '', anthropic: '' };

// Apply the SAFE scan shape to the dropdown: enable + relabel the cloud options with their masked key
// when found, disable them otherwise, and prefill the BYO endpoint from a detected local runner so
// picking "Local model server" is one step. `storedByoEndpoint` guards against clobbering a saved one.
function applyAiDetection(pub, storedByoEndpoint) {
  const p = pub || {};
  const openaiFound = Boolean(p.openai && p.openai.found);
  setProviderOption('openai', openaiFound, openaiFound
    ? `OpenAI (cloud — key ${p.openai.keyPreview})`
    : 'OpenAI (cloud — needs an API key)');

  const anthropicFound = Boolean(p.anthropic && p.anthropic.found);
  setProviderOption('anthropic', anthropicFound, anthropicFound
    ? `Claude (cloud — key ${p.anthropic.keyPreview})`
    : 'Claude (cloud — needs an API key)');

  // A detected local runner prefills the BYO endpoint (only when the user hasn't saved one), so the
  // "Local model server" option works immediately. Ollama wins over LM Studio when both are present.
  const runner = (p.ollama && p.ollama.found && p.ollama)
    || (p.lmstudio && p.lmstudio.found && p.lmstudio)
    || null;
  if (runner && !storedByoEndpoint && els.assistantByoEndpoint && !els.assistantByoEndpoint.value.trim()) {
    els.assistantByoEndpoint.value = runner.endpoint;
    window.dunbar.assistantSetSettings({ [ASSISTANT_BYO_KEYS.endpoint]: runner.endpoint }).catch(() => {});
  }
}

// Detect keys/runners and fold them into the dropdown. Quiet + best-effort (runs on settings open).
async function detectAiModels(storedByoEndpoint) {
  try {
    const pub = await window.dunbar.assistantScanAi();
    applyAiDetection(pub, storedByoEndpoint);
  } catch {
    /* leave the cloud options disabled */
  }
}

// Fill the cloud model <select> for the selected provider: live from the provider's /models (with a
// curated fallback), preselecting the stored choice or the recommended default. Best-effort.
async function populateCloudModel(provider) {
  const sel = els.assistantCloudModelSelect;
  if (!sel || (provider !== 'openai' && provider !== 'anthropic')) return;
  const stored = assistantStoredModels[provider] || '';
  let models = (ASSISTANT_CLOUD_MODEL_FALLBACK[provider] || []).map((id) => ({ id, label: id }));
  let recommended = models[0] && models[0].id;
  try {
    const res = await window.dunbar.assistantListModels(provider);
    if (res && res.ok && Array.isArray(res.models) && res.models.length) {
      models = res.models;
      recommended = res.recommended || models[0].id;
    }
  } catch {
    /* keep the curated fallback */
  }
  // Guard against the select changing under us if the user switched providers mid-fetch.
  if (els.assistantModelProvider && els.assistantModelProvider.value !== provider) return;
  if (stored && !models.some((m) => m.id === stored)) models.unshift({ id: stored, label: stored });
  sel.replaceChildren(...models.map((m) => {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.label;
    return o;
  }));
  sel.value = stored || recommended || (models[0] && models[0].id) || '';
}

// Load persisted selector values + wire change→persist. Idempotent (wires listeners once). The
// actual effect of a change (provider download, review behavior, scan window) is WS-D/WS-E; WS-A only
// persists the choice to the synced `settings` table.
let assistantSelectorsInited = false;
async function initAssistantSelectors() {
  if (assistantSelectorsInited) return;
  assistantSelectorsInited = true;

  const fields = [
    [els.assistantModelProvider, ASSISTANT_SETTING_KEYS.provider],
    [els.assistantReviewMode, ASSISTANT_SETTING_KEYS.reviewMode],
    [els.assistantScanScope, ASSISTANT_SETTING_KEYS.scanScope],
  ];

  const allKeys = [
    ...Object.values(ASSISTANT_SETTING_KEYS),
    ...Object.values(ASSISTANT_BYO_KEYS),
    ...Object.values(ASSISTANT_MODEL_KEYS),
    ASSISTANT_AUTO_REQUEST_KEY,
  ];
  let stored = {};
  try {
    stored = (await window.dunbar.assistantGetSettings(allKeys)) || {};
  } catch {
    stored = {};
  }
  assistantStoredModels = {
    openai: stored[ASSISTANT_MODEL_KEYS.openai] || '',
    anthropic: stored[ASSISTANT_MODEL_KEYS.anthropic] || '',
  };

  // Detect cloud keys / local runners FIRST so the OpenAI/Claude options are enabled before we apply
  // the stored provider selection below — otherwise a saved cloud choice would fall back to default.
  // No button: detection runs quietly on open and folds straight into the dropdown.
  await detectAiModels(stored[ASSISTANT_BYO_KEYS.endpoint] || '');

  // Cloud model choice → persist per provider + re-probe the (now-different) model.
  if (els.assistantCloudModelSelect) {
    els.assistantCloudModelSelect.addEventListener('change', () => {
      const provider = els.assistantModelProvider ? els.assistantModelProvider.value : '';
      const modelKey = ASSISTANT_MODEL_KEYS[provider];
      if (!modelKey) return;
      assistantStoredModels[provider] = els.assistantCloudModelSelect.value;
      window.dunbar.assistantSetSettings({ [modelKey]: els.assistantCloudModelSelect.value }).catch(() => {});
      refreshCloudStatus(provider).then((ok) => {
        assistantSelectedProviderAvailable = ok;
        updateAssistantDiscoverGate();
      });
    });
  }

  for (const [selectEl, key] of fields) {
    if (!selectEl) continue;
    const desired = stored[key] || ASSISTANT_SETTING_DEFAULTS[key];
    const usable = [...selectEl.options].some((o) => o.value === desired && !o.disabled);
    selectEl.value = usable ? desired : ASSISTANT_SETTING_DEFAULTS[key];
    selectEl.addEventListener('change', () => {
      window.dunbar.assistantSetSettings({ [key]: selectEl.value }).catch(() => {});
      // A provider change swaps which sub-UI shows + which availability gates Discover.
      if (selectEl === els.assistantModelProvider) refreshAssistantProviderUi();
    });
  }

  // Automatic Assistant Requests — strictly OPT-IN: OFF unless explicitly turned on (only 'true' is
  // on, so a user who never touched this gets OFF, and an explicit opt-in sticks even once a model
  // becomes available). The tick is what the user WANTS; whether it can act also depends on a model
  // being available, which updateAssistantAutoRequestUi reflects.
  if (els.assistantAutoRequest) {
    els.assistantAutoRequest.checked = stored[ASSISTANT_AUTO_REQUEST_KEY] === 'true';
    els.assistantAutoRequest.addEventListener('change', () => {
      window.dunbar
        .assistantSetSettings({
          [ASSISTANT_AUTO_REQUEST_KEY]: els.assistantAutoRequest.checked ? 'true' : 'false',
        })
        .catch(() => {});
      updateAssistantAutoRequestUi();
    });
  }
  updateAssistantAutoRequestUi();

  // BYO config (endpoint / model / non-loopback trust) — load, persist on change, and re-probe.
  if (els.assistantByoEndpoint) els.assistantByoEndpoint.value = stored[ASSISTANT_BYO_KEYS.endpoint] || '';
  if (els.assistantByoModel) els.assistantByoModel.value = stored[ASSISTANT_BYO_KEYS.model] || '';
  if (els.assistantByoAllow) els.assistantByoAllow.checked = stored[ASSISTANT_BYO_KEYS.allowNonLoopback] === 'true';

  const persistByo = () => {
    window.dunbar.assistantSetSettings({
      [ASSISTANT_BYO_KEYS.endpoint]: els.assistantByoEndpoint ? els.assistantByoEndpoint.value.trim() : '',
      [ASSISTANT_BYO_KEYS.model]: els.assistantByoModel ? els.assistantByoModel.value.trim() : '',
      [ASSISTANT_BYO_KEYS.allowNonLoopback]: els.assistantByoAllow && els.assistantByoAllow.checked ? 'true' : 'false',
    }).catch(() => {});
  };
  const reprobeByo = async () => {
    assistantSelectedProviderAvailable = await refreshByoStatus();
    updateAssistantDiscoverGate();
  };
  if (els.assistantByoEndpoint) els.assistantByoEndpoint.addEventListener('change', () => { persistByo(); reprobeByo(); });
  if (els.assistantByoModel) els.assistantByoModel.addEventListener('change', persistByo);
  if (els.assistantByoAllow) els.assistantByoAllow.addEventListener('change', () => { persistByo(); reprobeByo(); });
  if (els.assistantByoTest) els.assistantByoTest.addEventListener('click', () => { persistByo(); reprobeByo(); });

  // Live MLX download progress → the determinate bar + label (received / total).
  if (window.dunbar.onAssistantDownloadProgress) {
    window.dunbar.onAssistantDownloadProgress((p) => {
      if (!p || p.id !== 'mlx') return;
      if (p.phase === 'downloading') {
        const mb = (n) => `${(n / (1024 * 1024)).toFixed(0)} MB`;
        const label = p.total ? `${mb(p.received || 0)} / ${mb(p.total)} (${p.percent || 0}%)` : 'Downloading…';
        showMlxProgress(p.percent || 0, label);
      } else if (p.phase === 'done') {
        showMlxProgress(100, 'Verifying…');
      }
    });
  }

  // Paint the selected provider's sub-UI once now that the stored selection is applied (programmatic
  // value sets fire no 'change'), so a saved cloud provider shows its model picker on first open.
  refreshAssistantProviderUi();
}

// ── Discover background job: progress + review/apply (WS-E) ──────────────────────────────────────
// The Discover job lives in MAIN (lib/assistantJob) so it survives the user leaving the Assistant
// view. This block is a dumb view over it: it starts the job, subscribes to `assistant-progress`, and
// re-reads the whole `assistant-job-state` whenever the view (re)opens — so navigate-away/rehydrate is
// just "read the singleton's snapshot and paint it".

let assistantJobSnapshot = null;
let assistantProgressSubscribed = false;
// Tracks the previous job state so we fire the "results ready" toast exactly once per run (a snapshot
// can repaint many times). `armed` is set only when THIS session started a run, so reopening the view
// to a previously-completed (rehydrated) scan never re-toasts.
let assistantPrevState = 'idle';
let assistantToastArmed = false;

/** Subscribe once to background job progress → repaint on every snapshot. */
function ensureAssistantProgressSub() {
  if (assistantProgressSubscribed || !window.dunbar.onAssistantProgress) return;
  assistantProgressSubscribed = true;
  window.dunbar.onAssistantProgress((snap) => renderAssistantJob(snap));
}

/** Human phase title for the progress panel. */
const ASSISTANT_PHASE_TITLE = {
  scanning: 'Scanning your messages…',
  extracting: 'Reading with your model…',
  paused: 'Paused',
  applying: 'Saving your changes…',
};

// The extraction phase names the ACTUAL model in use (the snapshot carries `provider`), so a cloud
// choice reads honestly ("Reading with Claude…") instead of always claiming the on-device model.
const ASSISTANT_PROVIDER_EXTRACT_LABEL = {
  'apple-fm': 'Reading with Apple Intelligence…',
  mlx: 'Reading with the local MLX model…',
  byo: 'Reading with your local model…',
  openai: 'Reading with OpenAI…',
  anthropic: 'Reading with Claude…',
};

/** Phase title for a job snapshot — provider-aware during extraction, static otherwise. */
function assistantPhaseTitle(snap) {
  const st = (snap && snap.state) || 'idle';
  if (st === 'extracting') {
    return ASSISTANT_PROVIDER_EXTRACT_LABEL[snap && snap.provider] || ASSISTANT_PHASE_TITLE.extracting;
  }
  return ASSISTANT_PHASE_TITLE[st] || 'Discovering…';
}

// A dedicated, persistent toast slot for the always-visible Discover progress — SEPARATE from the
// 'assistant' completion/error slot so a finished run's clickable "ready" toast reads as a clean
// REPLACEMENT (progress fades out, ready appears) rather than mutating the same card. This toast is
// driven purely from the job snapshot, so it shows regardless of which view (or none) is open, and it
// rehydrates correctly after a renderer reload while a scan runs in main.
const ASSISTANT_PROGRESS_TOAST_KEY = 'assistant-progress';

// ── Live "subway flip" teaser (inside the progress toast) ────────────────────────────────────────
// While extraction runs, main streams a guard-PASSED one-liner per new finding on `snap.teaser`. We
// flip the SAME single line to each new teaser with a split-flap transition. A coalescing, bounded
// queue paced at a readable minimum interval keeps it from strobing when findings arrive in a burst,
// and lets it settle on the latest as the stream slows. The line is aria-hidden: rapidly-changing text
// would spam the toast's polite live region, and every finding is fully announced later in the review
// list — the toast's title + progress bar already carry the announced state.
const ASSISTANT_TEASER_FLIP_MS = 800; // min readable gap between flips (no strobing)
const ASSISTANT_TEASER_MAX_QUEUE = 8; // bounded recent-window; drop oldest beyond this
let assistantTeaserQueue = [];
let assistantTeaserTimer = null;
let assistantTeaserLastText = null;

/** Drop all queued teasers + the pacing timer (called when the progress toast goes away). */
function resetAssistantTeaser() {
  assistantTeaserQueue = [];
  if (assistantTeaserTimer) {
    clearTimeout(assistantTeaserTimer);
    assistantTeaserTimer = null;
  }
  assistantTeaserLastText = null;
}

/** Freeze the subway-flip on pause: stop the pacing timer so it doesn't keep strobing through the
 *  queue, but KEEP the queue + last line so resume can pick the flips back up. */
function freezeAssistantTeaser() {
  if (assistantTeaserTimer) {
    clearTimeout(assistantTeaserTimer);
    assistantTeaserTimer = null;
  }
}

/** Flip the progress toast's teaser line to `text` (split-flap out → swap → in). Reduced-motion users
 *  get an instant swap. No-ops when the toast/line is gone or the text is unchanged. */
function flipAssistantTeaserTo(text) {
  const entry = liveToasts.get(ASSISTANT_PROGRESS_TOAST_KEY);
  if (!entry || !entry.el) return;
  const line = entry.el.querySelector('.toast-flip-line');
  if (!line) return;
  if (text === assistantTeaserLastText) return;
  assistantTeaserLastText = text;
  const reduce = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) {
    line.textContent = text; // calm instant swap — no flip/blur
    return;
  }
  // Flip the old line out, swap the text at the midpoint (behind the flip), then flip the new line in.
  line.classList.add('toast-flip-line--flipping');
  window.setTimeout(() => {
    line.textContent = text;
    line.classList.remove('toast-flip-line--flipping');
  }, 150);
}

/** Pace the queue: flip the first immediately, then one every ASSISTANT_TEASER_FLIP_MS until drained. */
function scheduleAssistantTeaser() {
  if (assistantTeaserTimer) return;
  const tick = () => {
    if (!assistantTeaserQueue.length) {
      assistantTeaserTimer = null;
      return;
    }
    flipAssistantTeaserTo(assistantTeaserQueue.shift());
    assistantTeaserTimer = window.setTimeout(tick, ASSISTANT_TEASER_FLIP_MS);
  };
  tick();
}

/** Enqueue a teaser string, coalescing consecutive duplicates and keeping only the most-recent window. */
function enqueueAssistantTeaser(text) {
  if (!text) return;
  const last = assistantTeaserQueue.length
    ? assistantTeaserQueue[assistantTeaserQueue.length - 1]
    : assistantTeaserLastText;
  if (text === last) return; // don't queue the same line twice in a row
  assistantTeaserQueue.push(text);
  if (assistantTeaserQueue.length > ASSISTANT_TEASER_MAX_QUEUE) assistantTeaserQueue.shift();
  scheduleAssistantTeaser();
}

/** Ensure the (initially hidden) flip line exists inside a progress toast's content. */
function ensureAssistantTeaserLine(el) {
  const content = el && el.querySelector('.toast-content');
  if (!content || content.querySelector('.toast-flip')) return;
  const flip = document.createElement('div');
  flip.className = 'toast-flip';
  flip.setAttribute('aria-hidden', 'true');
  const line = document.createElement('span');
  line.className = 'toast-flip-line';
  flip.append(line);
  content.append(flip);
}

/** Reveal the flip line (first finding) and enqueue the teaser. No-op when there's no teaser. */
function ingestAssistantTeaser(el, teaser) {
  if (!teaser || !teaser.text) return;
  const flip = el && el.querySelector('.toast-flip');
  if (flip && !flip.classList.contains('toast-flip--active')) flip.classList.add('toast-flip--active');
  enqueueAssistantTeaser(teaser.text);
}

/** Ensure the Pause/Resume toggle button exists in a progress toast's content (created once). */
function ensureAssistantPauseButton(el) {
  const content = el && el.querySelector('.toast-content');
  if (!content || content.querySelector('.toast-pause-btn')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn small secondary toast-pause-btn';
  content.append(btn);
}

/** Toggle the Pause/Resume button's label + action from the job state. Only shown while there's a feed
 *  to hold (extracting/paused); hidden during scanning/applying where pausing is meaningless. */
function updateAssistantPauseButton(el, st) {
  const btn = el && el.querySelector('.toast-pause-btn');
  if (!btn) return;
  const canToggle = st === 'extracting' || st === 'paused';
  btn.hidden = !canToggle;
  if (!canToggle) return;
  if (st === 'paused') {
    btn.textContent = 'Resume';
    btn.setAttribute('aria-label', 'Resume scan');
    btn.onclick = () => { window.dunbar.assistantResumeDiscover().catch(() => {}); };
  } else {
    btn.textContent = 'Pause';
    btn.setAttribute('aria-label', 'Pause scan');
    btn.onclick = () => { window.dunbar.assistantPauseDiscover().catch(() => {}); };
  }
}

/** Build the progress toast's determinate/indeterminate sub-label from a snapshot — mirrors the copy
 *  the inline Assistant panel shows (see updateAssistantScanProgress). */
function describeAssistantProgressLabel(snap) {
  return (percent) => {
    const { processed = 0, total = 0 } = snap.counts || {};
    if (snap.state === 'extracting' && total) {
      return `${processed.toLocaleString()} of ${total.toLocaleString()} candidate messages`;
    }
    if (percent !== null) return `${percent}%`;
    if (snap.state === 'scanning') return 'Reading your local Messages…';
    if (snap.state === 'applying') return 'Writing to your Dunbar…';
    return 'Working…';
  };
}

/**
 * Show/update/dismiss the persistent bottom-right Discover progress toast from a job snapshot. Active
 * states (scanning/extracting/applying) create or update it IN PLACE (so it doesn't flash each tick);
 * any terminal/idle state clears it, handing the corner to the completion/error/cancel toast in the
 * 'assistant' slot. The ✕ cancels the running job (existing IPC) rather than just hiding the card.
 * `suppressApplying` skips the toast for a single-card apply — that flow reports on its own card, and
 * a corner progress card with a "Cancel scan" ✕ would misdescribe it.
 */
function updateAssistantProgressToast(snap, { suppressApplying = false } = {}) {
  const st = (snap && snap.state) || 'idle';
  // 'paused' keeps the persistent toast up (holding, not finished) so its Resume button is reachable.
  const active = (st === 'scanning' || st === 'extracting' || st === 'paused')
    || (st === 'applying' && !suppressApplying);
  if (!active) {
    resetAssistantTeaser();
    dismissToast(ASSISTANT_PROGRESS_TOAST_KEY);
    return;
  }
  // Title carries the live found-count during extraction/pause ("Reading… · 3 found" / "Paused · 3
  // found"); the Resume affordance is the button appended below.
  const found = summarizeAssistantFindings(snap).total;
  let title = assistantPhaseTitle(snap);
  if ((st === 'extracting' || st === 'paused') && found > 0) {
    title += ` · ${found} found`;
  }
  const indeterminate = snap.indeterminate || snap.percent == null;
  const percent = indeterminate ? null : Math.max(0, Math.min(100, snap.percent));
  const progress = { indeterminate, percent };
  const describe = describeAssistantProgressLabel(snap);

  // Freeze the subway-flip while paused (no strobing); it resumes flipping any queue on resume.
  if (st === 'paused') freezeAssistantTeaser();

  // Update in place when the toast already exists (title can change across phases; bar tracks counts).
  const existing = liveToasts.get(ASSISTANT_PROGRESS_TOAST_KEY);
  if (existing && existing.el && existing.el.classList.contains('toast--progress')) {
    const titleEl = existing.el.querySelector('.toast-title');
    if (titleEl) titleEl.textContent = title;
    applyProgressBar(
      existing.el.querySelector('.toast-progress-track'),
      existing.el.querySelector('.toast-progress-fill'),
      existing.el.querySelector('.toast-body'),
      progress,
      describe,
    );
    // Don't ingest new teasers while paused — the line is frozen on its last finding.
    if (st !== 'paused') ingestAssistantTeaser(existing.el, snap.teaser);
    ensureAssistantPauseButton(existing.el);
    updateAssistantPauseButton(existing.el, st);
    return;
  }

  showToast({
    kind: 'success',
    key: ASSISTANT_PROGRESS_TOAST_KEY,
    title,
    progressBar: true,
    progress,
    describeProgress: describe,
    progressLabel: 'Discover progress',
    dismissAfterMs: 0,
    closeLabel: 'Cancel scan',
    onClose: () => {
      window.dunbar.assistantCancelDiscover().catch(() => {});
      // Drop the progress card at once for a responsive ✕; the resulting idle snapshot would clear it
      // anyway. Acknowledge with the same calm copy the in-view Cancel button uses.
      resetAssistantTeaser();
      dismissToast(ASSISTANT_PROGRESS_TOAST_KEY);
      showToast({ key: 'assistant', title: 'Scan cancelled', body: 'You can run Discover again any time.' });
    },
  });
  // Attach the (hidden) flip line + the Pause/Resume toggle to the fresh card and feed any teaser
  // already on this snapshot.
  const created = liveToasts.get(ASSISTANT_PROGRESS_TOAST_KEY);
  if (created && created.el) {
    ensureAssistantTeaserLine(created.el);
    ensureAssistantPauseButton(created.el);
    updateAssistantPauseButton(created.el, st);
    if (st !== 'paused') ingestAssistantTeaser(created.el, snap.teaser);
  }
}

// The accordion's open/closed state persists across navigation + app restarts. The desktop chrome runs
// in the stable Electron chrome origin (not the ephemeral app <webview>), so localStorage is durable
// here. Pressing "Discover relationships" collapses it (and persists that), and it stays collapsed
// until the user re-expands via the gear toggle (which persists open again).
const ASSISTANT_SETTINGS_OPEN_KEY = 'dunbar.assistantSettingsOpen';

/** The persisted open state: true/false, or null when nothing has been stored yet (first run). */
function storedAssistantSettingsOpen() {
  try {
    const raw = window.localStorage.getItem(ASSISTANT_SETTINGS_OPEN_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // Private mode / disabled storage → behave as "no stored value" (default expanded).
  }
  return null;
}

/**
 * Expand/collapse the Assistant settings. The compact gear control (⚙ "Assistant settings") stays
 * visible above the Ask Dunbar chat; only the requirement rows + selector fields (the body) fold away,
 * and the chevron rotates to track the state. Keeps aria-expanded and the body's `hidden` attribute in
 * step so keyboard + screen-reader users see the same state as the gear affordance, and PERSISTS the
 * choice (localStorage) so it survives navigation + restart. Collapse fires on the user's gear toggle
 * AND when a Discover run STARTS; it deliberately does NOT auto-collapse/expand on a run completing,
 * failing, or cancelling.
 */
function setAssistantSettingsOpen(open) {
  if (els.assistantSettingsAccordion) els.assistantSettingsAccordion.classList.toggle('open', open);
  if (els.assistantSettingsToggle) els.assistantSettingsToggle.setAttribute('aria-expanded', String(open));
  if (els.assistantSettingsBody) els.assistantSettingsBody.hidden = !open;
  try {
    window.localStorage.setItem(ASSISTANT_SETTINGS_OPEN_KEY, String(open));
  } catch {
    // Persistence is best-effort; the in-DOM state above is still correct for this session.
  }
}

const ASSISTANT_MCP_OPEN_KEY = 'dunbar.assistantMcpOpen';

/** The persisted MCP-card open state: true/false, or null when nothing stored yet (default MINIMIZED). */
function storedAssistantMcpOpen() {
  try {
    const raw = window.localStorage.getItem(ASSISTANT_MCP_OPEN_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // Private mode / disabled storage → behave as "no stored value" (default minimized).
  }
  return null;
}

// ── "Send circle emails from" picker ─────────────────────────────────────────────────────────────
// The sender account for message_circle emails. Only relevant once write access is ON, and listing the
// user's Mail accounts needs Mail Automation (fires the one-time prompt + launches Mail), so we load it
// LAZILY — only when the Connect card is open AND writes are on — and at most once per session.
let mcpMailFromLoaded = false;
let mcpMailFromWired = false;

function mcpCardOpen() {
  const el = document.getElementById('assistant-mcp');
  return Boolean(el && el.classList.contains('open'));
}
function mcpWritesOn() {
  const el = document.getElementById('assistant-mcp-writes');
  return Boolean(el && el.checked);
}

async function loadMcpMailFrom() {
  const row = document.getElementById('assistant-mcp-mail-from-row');
  const select = document.getElementById('assistant-mcp-mail-from-select');
  const hint = document.getElementById('assistant-mcp-mail-from-hint');
  if (!row || !select) return;
  if (mcpMailFromLoaded) {
    row.hidden = false;
    return;
  }
  mcpMailFromLoaded = true;
  let info = null;
  try {
    info = await window.dunbar.mcpGetMailFrom();
  } catch {
    info = null;
  }
  const accounts = info && Array.isArray(info.accounts) ? info.accounts : [];
  if (accounts.length === 0) {
    // No Mail accounts readable (Mail Automation not granted, or no Mail) → nothing to pick; a send
    // just uses Mail's own default account. Allow a later retry by clearing the once-guard.
    row.hidden = true;
    mcpMailFromLoaded = false;
    return;
  }
  const chosen = info.selected && accounts.includes(info.selected)
    ? info.selected
    : info.effective && accounts.includes(info.effective)
      ? info.effective
      : accounts[0];
  select.innerHTML = '';
  for (const addr of accounts) {
    const opt = document.createElement('option');
    opt.value = addr;
    opt.textContent = addr;
    if (addr === chosen) opt.selected = true;
    select.appendChild(opt);
  }
  if (hint) hint.textContent = 'Used for circle emails — e.g. people with no phone number.';
  row.hidden = false;
  if (!mcpMailFromWired) {
    mcpMailFromWired = true;
    select.addEventListener('change', async () => {
      try {
        await window.dunbar.mcpSetMailFrom(select.value);
      } catch {
        /* best-effort; the next open re-reads the persisted choice */
      }
    });
  }
}

// Load the picker only when it's relevant (card open + writes on); otherwise keep the row hidden.
function maybeLoadMcpMailFrom() {
  const row = document.getElementById('assistant-mcp-mail-from-row');
  if (!mcpCardOpen() || !mcpWritesOn()) {
    if (row) row.hidden = true;
    return;
  }
  loadMcpMailFrom();
}

/**
 * Expand/collapse the "Connect an AI client" (MCP) card. MINIMIZED by default — most users never wire an
 * external client — so the whole card folds behind its heading until opened. Mirrors
 * setAssistantSettingsOpen: keeps the `.open` class (rotates the chevron), aria-expanded, and the
 * collapse body's `hidden` attr in lockstep, and PERSISTS the choice so it survives navigation + restart.
 */
function setAssistantMcpOpen(open) {
  if (els.assistantMcp) els.assistantMcp.classList.toggle('open', open);
  if (els.assistantMcpToggle) els.assistantMcpToggle.setAttribute('aria-expanded', String(open));
  if (els.assistantMcpCollapse) els.assistantMcpCollapse.hidden = !open;
  if (open) maybeLoadMcpMailFrom();
  try {
    window.localStorage.setItem(ASSISTANT_MCP_OPEN_KEY, String(open));
  } catch {
    // Persistence is best-effort; the in-DOM state above is still correct for this session.
  }
}

// Set once a review has surfaced something to review THIS SESSION, so the auto-collapse below fires only
// ONCE — a manual re-expand via the gear then sticks for the rest of the session.
let assistantSettingsCollapsedForReview = false;

/**
 * Minimize the settings accordion the first time a review is RUN this session (a sweep that surfaces
 * pending suggested-updates). This is the review-flow counterpart of the Discover run's collapse: once
 * there's something to review, fold the setup away so the review list + Discover take focus. Reuses the
 * existing setAssistantSettingsOpen path (+ its persistence) and is fully reversible via the gear; the
 * once-per-session guard keeps a re-expand from being stomped by a later sweep.
 */
function collapseAssistantSettingsForReview() {
  if (assistantSettingsCollapsedForReview) return;
  assistantSettingsCollapsedForReview = true;
  setAssistantSettingsOpen(false);
}

/**
 * Master paint for the job snapshot: toggles the idle explainer vs the progress bar vs the review
 * list, and keeps the Discover button in step. Called from the progress subscription AND on view open
 * (rehydrate). Tolerates a null/partial snapshot.
 */
function renderAssistantJob(snap) {
  if (!snap) return;
  assistantJobSnapshot = snap;
  // Feed the Assistant nav-tab badge with the pending-findings count. This runs on every progress emit
  // (subscribed independent of the open view), so the badge stays live even when the Assistant view
  // isn't on screen. The other two counts are set by renderRecentlyUpdated.
  assistantReviewCount = Number(snap.reviewCount) || 0;
  paintAssistantBadge();
  const st = snap.state || 'idle';
  const paused = st === 'paused';
  // 'paused' is still an in-flight run (feed suspended, findings held) — treat it like running for the
  // progress panel, the disabled Discover button, and the persistent progress toast.
  const running = st === 'scanning' || st === 'extracting' || paused;
  const applying = st === 'applying';
  // Accepting ONE suggestion row must not disturb the rest of the review section: its card owns its
  // own busy state and the row melts itself, so the global "Saving your changes…" takeover — and the
  // list repaint that unmounted the melting card out from under it — are both skipped. The job labels
  // the flow (`applyScope`); the local latch additionally covers the trailing ready/done snapshot,
  // which arrives while the card path is still animating. The SCAN's own auto-apply pass is unaffected
  // and still shows the global panel.
  const contactApply = (applying && snap.applyScope === 'contact') || assistantCardApplyInFlight > 0;
  const globalApplying = applying && !contactApply;
  const ready = st === 'ready' || st === 'done';
  const hasContacts = Array.isArray(snap.contacts) && snap.contacts.length > 0;
  // Stream findings into the in-view list AS THEY ARRIVE (extraction/paused), and keep whatever was
  // already found visible after a mid-scan cancel (idle with contacts) — not only at terminal 'ready'.
  // A LIVE (non-ready) list is a read-only preview: apply is gated to 'ready' by the job.
  const liveReview = !ready && hasContacts && (st === 'extracting' || paused || st === 'idle');
  const showReview = ready || liveReview;

  // Persistent bottom-right progress toast: always driven from the snapshot (this paint runs from the
  // global progress subscription), so it shows on ANY view and rehydrates after a reload. Arm the
  // completion toast whenever we OBSERVE the job running this session — that way a reload mid-scan
  // still gets the "ready" toast on completion, while a fresh load onto an already-finished scan
  // (rehydrate) does not re-toast.
  updateAssistantProgressToast(snap, { suppressApplying: contactApply });
  if (running || globalApplying) assistantToastArmed = true;

  // During the pure SCAN phase (reading Messages, before the model surfaces any findings) the inline
  // card is redundant — the persistent bottom-right progress toast already shows "Scanning your
  // messages…" + Cancel — so keep the whole results section (and its progress panel below) HIDDEN until
  // extraction starts streaming findings or there's something to review. Avoids a near-empty card.
  const inScanPhase = st === 'scanning' && !hasContacts;
  // Keep the results container open whenever there's something to show — including a cancelled scan
  // that already surfaced findings (idle + contacts), so they aren't wiped from view.
  if (els.assistantResults) els.assistantResults.hidden = inScanPhase || (st === 'idle' && !hasContacts);
  // Keep Discover disabled while a job is in flight (re-gated by prereqs otherwise).
  const discoverBusy = running || applying;
  const discoverBlocked = discoverBusy || !(assistantFdaGranted && assistantSelectedProviderAvailable);
  if (els.assistantDiscover) {
    els.assistantDiscover.disabled = discoverBlocked;
  }
  // Mirror onto the Search pill: disable it while a scan is in flight too, with a "running" reason.
  setSearchPillGate(
    !discoverBlocked,
    discoverBusy
      ? 'Assistant Search is already running — hang tight.'
      : 'Assistant Search unlocks once Full Disk Access is granted and your selected model is ready in Settings.',
  );

  if (els.assistantProgressPanel) els.assistantProgressPanel.hidden = inScanPhase || !(running || globalApplying);
  if (running || globalApplying) updateAssistantScanProgress(snap);

  // The review list can show DURING extraction (live streaming) and after a mid-scan cancel, not just
  // at 'ready'. During extraction the progress panel stays visible alongside it. A row's Accept owns
  // the list for the duration (busy card → melt → chrome refresh in acceptAssistantFinding), so leave
  // every mounted card exactly where it is instead of rebuilding the section around it.
  if (!contactApply) {
  if (els.assistantReviewPanel) els.assistantReviewPanel.hidden = !showReview;
  if (showReview) renderAssistantReview(snap, { live: !ready });
  }

  // Error is its OWN calm end state (not a blank results card): show a message + "Start over" and
  // surface the reason, e.g. the selected model going unavailable mid-run. Toast once too, for a user
  // who navigated away. Hidden in every non-error state.
  if (els.assistantErrorPanel) els.assistantErrorPanel.hidden = st !== 'error';
  if (st === 'error') {
    if (els.assistantErrorDetail) {
      els.assistantErrorDetail.textContent = snap.error || 'Something interrupted the scan. You can start over.';
    }
    showToast({ kind: 'error', key: 'assistant', title: 'Discover didn’t finish', body: snap.error || 'Something interrupted the scan.' });
  }

  // Fire a completion toast once per run so a user who navigated away learns results are ready. In
  // auto-apply mode this is the "N items need review" notification (M4/§4); in review mode it invites
  // the user back to the list. Only on the extracting/applying → ready edge.
  const justFinished = assistantToastArmed && st === 'ready' && assistantPrevState !== 'ready' && assistantPrevState !== 'done';
  if (justFinished) {
    assistantToastArmed = false;
    const review = snap.reviewCount || 0;
    const sum = summarizeAssistantFindings(snap);
    // Clicking any completion toast jumps to the Assistant view, where the ready snapshot paints the
    // review list (openAssistant re-reads assistant-job-state → renderAssistantReview). Exposed on the
    // window by initShell so this module-scope paint can reach the closure.
    const openReview = () => {
      if (typeof window.__dunbarOpenAssistant === 'function') window.__dunbarOpenAssistant();
    };
    if (snap.autoApplied && snap.autoApplied.applied > 0) {
      showToast({
        key: 'assistant',
        title: 'Assistant applied confident findings',
        body: review > 0
          ? `Applied ${snap.autoApplied.applied} automatically · ${review} ${review === 1 ? 'item needs' : 'items need'} review`
          : `Applied ${snap.autoApplied.applied} automatically`,
        onClick: openReview,
      });
    } else if (review > 0) {
      // Findings to review. In auto mode with nothing applied, say so plainly (edge state: nothing was
      // high-confidence enough to auto-apply) rather than implying the assistant did nothing.
      const nothingConfident = snap.reviewMode === 'auto';
      showToast({
        key: 'assistant',
        title: nothingConfident ? 'Assistant found things to check' : 'Assistant found some things',
        body: nothingConfident
          ? `Nothing was confident enough to apply automatically — ${review} ${review === 1 ? 'finding is' : 'findings are'} ready to review`
          : `${review} ${review === 1 ? 'finding is' : 'findings are'} ready to review`,
        onClick: openReview,
      });
    } else if (sum.total > 0) {
      // Findings existed but none need review and none were newly applied → Dunbar already had them all.
      showToast({ key: 'assistant', title: 'Everything was already saved', body: `Dunbar already had ${sum.total === 1 ? 'this detail' : 'these details'} — nothing new to add.`, onClick: openReview });
    } else {
      // Truly nothing: distinguish "no messages in the window" from "scanned, found nothing new".
      const scanned = snap.counts && snap.counts.total;
      showToast({
        key: 'assistant',
        title: 'Discover finished',
        body: scanned ? 'No new birthdays or family were found.' : 'No messages to scan in that time window.',
        onClick: openReview,
      });
    }
  }
  assistantPrevState = st;
}

/**
 * Tally the staged findings' terminal states across all contacts, so the toast + review summary + the
 * empty state can tell apart "nothing found", "all already saved" (every write skipped), and "still to
 * review". Reads only the job snapshot — no job-logic change.
 */
function summarizeAssistantFindings(snap) {
  const contacts = Array.isArray(snap.contacts) ? snap.contacts : [];
  let total = 0;
  let applied = 0;
  let skipped = 0;
  let pending = 0;
  for (const c of contacts) {
    for (const f of c.findings || []) {
      total += 1;
      const status = f.applyResult ? f.applyResult.status : null;
      if (status === 'applied') applied += 1;
      else if (status === 'skipped') skipped += 1;
      else if (!status) pending += 1;
    }
  }
  return { total, applied, skipped, pending };
}

/** Paint the determinate/indeterminate progress bar + status line. */
function updateAssistantScanProgress(snap) {
  if (els.assistantProgressTitle) els.assistantProgressTitle.textContent = assistantPhaseTitle(snap);
  const fill = els.assistantScanProgressFill;
  const indeterminate = snap.indeterminate || snap.percent == null;
  const pct = indeterminate ? null : Math.max(0, Math.min(100, snap.percent));
  if (fill) {
    if (indeterminate) {
      fill.classList.add('indeterminate');
      fill.style.width = '100%';
    } else {
      fill.classList.remove('indeterminate');
      fill.style.width = `${pct}%`;
    }
  }
  // Keep the progressbar's value in step for assistive tech: drop aria-valuenow while the total is
  // unknown (a sweeping/indeterminate bar), else set the percentage. Mirrors the Sync overlay's bar.
  if (els.assistantScanProgressBar) {
    if (indeterminate) {
      els.assistantScanProgressBar.removeAttribute('aria-valuenow');
    } else {
      els.assistantScanProgressBar.setAttribute('aria-valuenow', String(pct));
    }
  }
  if (els.assistantScanProgressLabel) {
    const { processed = 0, total = 0 } = snap.counts || {};
    const counted = total ? `${processed.toLocaleString()} of ${total.toLocaleString()} candidate messages` : '';
    els.assistantScanProgressLabel.textContent = snap.state === 'extracting' && total
      ? counted
      : snap.state === 'paused'
        ? (counted ? `Paused · ${counted}` : 'Paused')
        : snap.state === 'scanning'
          ? 'Reading your local Messages…'
          : snap.state === 'applying'
            ? 'Writing to your Dunbar…'
            : '';
  }
}

/** Render the per-contact review list: one row per suggestion, each offering Accept and Reject.
 *  `live` renders a read-only preview while the scan is still streaming findings in (writes are gated
 *  to 'ready' by the job, so rows carry no Accept/Reject until the scan finishes). */
function renderAssistantReview(snap, { live = false } = {}) {
  const allContacts = Array.isArray(snap.contacts) ? snap.contacts : [];
  // The review list is OUTSTANDING WORK only: applied findings are dropped along with the contacts left
  // with none, so a post-apply repaint can't resurrect a melted card and a mixed-state card can't show
  // a "✓ Applied" row the reviewer has nothing to do with. During live streaming nothing is applied
  // yet, so keep every contact; the defensive `|| !RA` falls back to the old behaviour if the pure
  // helper failed to load.
  const RA = window.DunbarAssistantReview;
  const contacts = live || !RA ? allContacts : RA.selectReviewContacts(allContacts);
  updateAssistantReviewChrome(snap, { live, visibleCount: contacts.length });
  if (els.assistantReviewList) {
    els.assistantReviewList.replaceChildren(...contacts.map((c) => buildAssistantContactCard(c, { live })));
  }
}

/**
 * Paint everything AROUND the review cards — the summary line, the "nothing found" note, and whether
 * the list itself is shown — from the snapshot plus how many cards are actually on screen. Split out
 * of renderAssistantReview so the single-card apply path can reconcile the section's copy after a card
 * melts WITHOUT rebuilding (and thereby disturbing) the cards that are still mounted.
 */
function updateAssistantReviewChrome(snap, { live = false, visibleCount = 0 } = {}) {
  const sum = summarizeAssistantFindings(snap);
  const hasVisible = visibleCount > 0;
  // Did the scan surface ANY findings at all (even if now all applied)? This separates a genuinely
  // empty scan — show the "nothing found" note — from an all-handled list, which merely emptied because
  // every card was applied and should fall back to the summary, not the misleading note.
  const foundAnything = sum.total > 0;
  const showEmptyNote = !hasVisible && !foundAnything;
  if (els.assistantReviewEmpty) els.assistantReviewEmpty.hidden = !showEmptyNote;
  if (els.assistantReviewList) els.assistantReviewList.hidden = !hasVisible;

  // Empty scan: give a calm, actionable reason instead of a bare "none found". A zero message total
  // means nothing was in range (no chat.db/WhatsApp history yet, or the window is too narrow); a
  // non-zero total means we read messages but nothing new surfaced.
  if (showEmptyNote && els.assistantReviewEmpty) {
    const scanned = (snap.counts && snap.counts.total) || 0;
    els.assistantReviewEmpty.textContent = scanned
      ? `Dunbar read ${scanned.toLocaleString()} ${scanned === 1 ? 'message' : 'messages'} but didn’t find any new birthdays or family to add.`
      : 'Dunbar didn’t find any messages to scan in this time window. Try widening “How far back to look”, or check that there are Messages on this Mac.';
  }

  if (els.assistantReviewSummary) {
    const review = snap.reviewCount || 0;
    if (live) {
      // Streaming preview: name what's happening and that these fill in live. Writes stay gated until
      // the scan finishes (rows carry no controls yet), so don't invite accepting anything.
      const found = sum.total;
      els.assistantReviewSummary.textContent = snap.state === 'idle'
        ? `Scan cancelled — keeping the ${found} ${found === 1 ? 'finding' : 'findings'} found so far. Run Discover again to finish reviewing.`
        : `Finding results as Dunbar reads your messages… ${found} so far.`;
    } else if (!hasVisible) {
      // The list emptied. If nothing was ever found the note carries it (keep the summary quiet);
      // otherwise every finding has been handled — say so instead of leaving a dangling header.
      els.assistantReviewSummary.textContent = showEmptyNote
        ? ''
        : (sum.skipped > 0 && sum.applied === 0
            ? 'Everything here was already saved in Dunbar — nothing new to add.'
            : 'You’ve been through everything Dunbar found.');
    } else if (snap.autoApplied && snap.autoApplied.applied > 0) {
      const applied = snap.autoApplied.applied;
      els.assistantReviewSummary.textContent = review > 0
        ? `Applied ${applied} confident ${applied === 1 ? 'finding' : 'findings'} automatically. ${review} ${review === 1 ? 'item needs' : 'items need'} your review.`
        : `Applied ${applied} confident ${applied === 1 ? 'finding' : 'findings'} automatically.`;
    } else if (review > 0) {
      // In auto mode with nothing applied, name the edge state (nothing was confident enough).
      els.assistantReviewSummary.textContent = snap.reviewMode === 'auto'
        ? 'Nothing was confident enough to apply automatically — take each suggestion below one at a time.'
        : 'Accept a suggestion to save it to Dunbar right away, or reject it so Dunbar stops suggesting it.';
    } else if (sum.skipped > 0 && sum.applied === 0) {
      // Everything Dunbar found was already saved — every write was skipped (fill-empty-only).
      els.assistantReviewSummary.textContent = 'Everything here was already saved in Dunbar — nothing new to add.';
    } else {
      els.assistantReviewSummary.textContent = 'All findings have been applied.';
    }
  }
}

// Above this many characters the evidence message is clamped to a few lines with a "Show full
// message" toggle; at or below it renders in full with no toggle.
const ASSISTANT_SNIPPET_CLAMP = 160;

/**
 * Direction + source + date sub-line for a finding's source snippet.
 *
 * A CALENDAR source has no sender, so the "you/they mentioned" half is meaningless for it — the
 * evidence is an event title, not something anybody said. It reads "Calendar · event · <year>" instead.
 */
function describeFindingSource(src) {
  if (!src) return '';
  const date = src.date ? ` · ${src.date}` : '';
  if (src.source === 'calendar') return `Calendar · event${date}`;
  const channel = src.source === 'whatsapp' ? 'WhatsApp' : 'iMessage';
  const dir = src.is_from_me ? 'you mentioned' : 'they mentioned';
  return `${channel} · ${dir}${date}`;
}

/**
 * The primary line for a finding. Family findings read "name · relationship (+ birthday)". Birthday-kind
 * findings are DISAMBIGUATED by `birthdayConfirmed` (set in lib/assistantJob.makeFinding from an explicit
 * birthday cue in the source text): a confirmed birthday reads "<Name>’s birthday · Mon D" (or just
 * "Birthday · Mon D" when the subject word was a pronoun/role), while a bare date the message merely
 * mentioned reads "Date mentioned · Mon D" — never asserted as a birthday. (Staging no longer emits
 * unconfirmed dates at all; the branch stays for an older checkpoint's already-settled rows.) The
 * owner's OWN birthday reads "Your birthday · Mon D". See findingTypeTag for the matching category
 * badge, and findingWriteConsequence for the line that tells the reviewer what Accept writes.
 */
function describeFinding(finding) {
  if (finding.kind === 'family') {
    const bday = finding.birthday ? ` (${finding.birthday})` : '';
    return `${finding.name} · ${finding.relationship}${bday}`;
  }
  if (finding.birthdayConfirmed) {
    // The owner card's own birthday has no subject to name (it IS the user), so the generic
    // "Birthday · December 30" reads as somebody else's on the one card where it can't be.
    if (finding.ownerBirthday) return `Your birthday · ${finding.date}`;
    return finding.subjectName
      ? `${finding.subjectName}’s birthday · ${finding.date}`
      : `Birthday · ${finding.date}`;
  }
  return `Date mentioned · ${finding.date}`;
}

/**
 * The category badge for a finding, so a reviewer can tell at a glance WHAT kind of match this is:
 *   • family                     → "Name match"           (a named relative mentioned in the message)
 *   • birthday + birthdayConfirmed → "Birthday"           (the text actually states a birthday)
 *   • birthday, unconfirmed      → "Mentioned in message" (a date appeared in the text — NOT a birthday)
 * Returns { label, cls }; `cls` selects the themed pill treatment in styles.css.
 */
function findingTypeTag(finding) {
  if (finding.kind === 'family') {
    // The model put a kinship word where the name goes ("the kiddo is born"), so there IS no name
    // match to claim — the row is a to-do, and the muted 'mention' treatment is the weakest signal.
    if (finding.namePlaceholder) return { label: 'Needs a name', cls: 'is-mention' };
    return { label: 'Name match', cls: 'is-name' };
  }
  if (finding.birthdayConfirmed) return { label: 'Birthday', cls: 'is-birthday' };
  return { label: 'Mentioned in message', cls: 'is-mention' };
}

/** The guard's own "this word can never be a name" vocabulary (kinship/role words + pronouns), handed
 *  to the sandboxed page by preload. Empty until the bridge is up, which only makes the name field
 *  more permissive — planApply refuses a placeholder name regardless. */
function assistantPlaceholderNames() {
  const words = window.dunbar && window.dunbar.assistantPlaceholderNames;
  return Array.isArray(words) ? words : [];
}

/** The state of a family row's editable name field (see assistantReview.resolveFindingName), or null
 *  for a row that has no name to edit. */
function findingRelativeName(finding, typed) {
  const RA = window.DunbarAssistantReview;
  if (!RA || typeof RA.resolveFindingName !== 'function') return null;
  return RA.resolveFindingName(finding, typed, assistantPlaceholderNames());
}

/**
 * WHO a family row's relative is right now — the picked friend when the reviewer linked one, else the
 * typed name (see assistantReview.resolveRelativeIdentity). `target` is the card's write target, so a
 * pick of the contact THEMSELVES is refused the way repository.linkRelationship refuses it.
 */
function findingRelativeIdentity(finding, typed, picker, target) {
  const RA = window.DunbarAssistantReview;
  if (!RA || typeof RA.resolveRelativeIdentity !== 'function') return findingRelativeName(finding, typed);
  return RA.resolveRelativeIdentity(finding, {
    typed,
    link: picker ? picker.get() : null,
    words: assistantPlaceholderNames(),
    contactPersonId: target ? target.personId : null,
  });
}

/** The app label a LINKED relative would be stored as, or null when no app label covers the
 *  relationship — which is how the row knows it can't be linked. See relationshipEquivalence. */
function findingLinkLabel(relationship) {
  const fn = window.dunbar && window.dunbar.assistantLinkRelationshipLabel;
  return typeof fn === 'function' ? fn(relationship || '') : null;
}

/** The state of a family row's OPTIONAL birthday fields (see assistantReview.resolveFindingBirthday),
 *  or null for a row that has none. An empty control resolves VALID — Accept is never blocked on it. */
function findingRelativeBirthday(controls) {
  const RA = window.DunbarAssistantReview;
  if (!controls || !RA || typeof RA.resolveFindingBirthday !== 'function') return null;
  return RA.resolveFindingBirthday({
    month: controls.month.value,
    day: controls.day.value,
    year: controls.year.value,
  });
}

/**
 * The ONE line a row shows under its primary text, plus the bare clause for the Accept button's
 * announced name. A row that can't be accepted yet says why; otherwise it says what Accept will write
 * (an unconfirmed birthday writes a birthday anyway; a family row lands as a family entry on this
 * contact's card). Decisions + copy are pure and unit-tested in assistantReview.describeRowNote — this
 * is just the lookup, so the visible line and the button can never disagree.
 */
function findingRowNote(finding, opts) {
  const RA = window.DunbarAssistantReview;
  return RA && typeof RA.describeRowNote === 'function'
    ? RA.describeRowNote(finding, opts)
    : { text: '', clause: '', blocked: false };
}

/**
 * describeFinding, but reading the reviewer's EDITED values — the name they typed and the relationship
 * they picked — instead of the model's originals. Used everywhere the subject is the write that is
 * about to happen (or just did): the Accept button's announced name and the saved toast. Reject keeps
 * plain describeFinding, because what a rejection suppresses is the model's suggestion.
 */
function describeEditedFinding(finding, nameState, relationship) {
  if (finding.kind !== 'family') return describeFinding(finding);
  const who = (nameState && nameState.name) || finding.name;
  const bday = finding.birthday ? ` (${finding.birthday})` : '';
  return `${who} · ${relationship || finding.relationship}${bday}`;
}

/** The Accept button's announced name: what pressing it will do with the field values as they stand
 *  RIGHT NOW. A blocked row announces the reason instead — there is no write to describe yet. */
function acceptFindingLabel(finding, { nameState, relationship, note }) {
  if (note.blocked) return `Accept — ${note.text}`;
  const described = describeEditedFinding(finding, nameState, relationship);
  return `Accept ${described}${note.clause ? ` — ${note.clause}` : ''}`;
}

/** The accessible name for a family row's name field: whose relative this is, in the reviewer's terms. */
function relativeNameLabel(contactLabel, owner, relationship) {
  const rel = String(relationship || '').trim().toLowerCase() || 'relative';
  return owner ? `Name of your ${rel}` : `Name of ${contactLabel}’s ${rel}`;
}

/**
 * The reject payload for ONE finding: the component fields main hashes into a rejection signature.
 * Main STAMPS these onto every staged finding (`finding.rejection.fields`, computed by the single
 * shared lib/assistantRejections scheme), so the renderer echoes them back rather than mirroring the
 * rule — write-time and filter-time can't drift. The inline fallback only covers a payload from a
 * main process that predates the stamp, and reproduces the old (v1) field shape; it reads the card's
 * live write TARGET (not the staged contact) so a person created by an earlier Accept on this card is
 * the identity the rejection is stored against.
 */
function findingRejectPayload(contact, finding) {
  if (finding && finding.rejection && finding.rejection.fields) return { ...finding.rejection.fields };
  const base = { personId: contact.personId || null, handle: contact.handle || null };
  if (finding.kind === 'family') {
    return { ...base, relationship: finding.relationship || '', subjectName: finding.name || '' };
  }
  return { ...base, relationship: '', subjectName: finding.person || '' };
}

/** Title-case a bare relationship word for a display label (fallback for model-detected values). */
function capitalizeRelationship(word) {
  const s = String(word || '');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** The canonical relationship choices exposed by preload (derived from the guard vocabulary). */
function assistantRelationshipOptions() {
  const opts = window.dunbar && window.dunbar.assistantRelationshipOptions;
  return Array.isArray(opts) ? opts : [];
}

/** Create one <option> element. */
function makeRelationshipOption(value, label) {
  const opt = document.createElement('option');
  opt.value = value;
  opt.textContent = label;
  return opt;
}

/**
 * Build the editable relationship <select> for a family finding, defaulted to the model's detected
 * relationship. Options come from the single shared list (`window.dunbar.assistantRelationshipOptions`,
 * derived from the guard's FAMILY_REL — "partner" excluded). If the detected relationship isn't one of
 * the curated choices (e.g. a colloquial guard word like "mom"), it's injected as its own option FIRST
 * so the default stays selectable and is exactly what applies unless the reviewer changes it.
 */
function buildRelationshipSelect(current) {
  const select = document.createElement('select');
  select.className = 'assistant-input assistant-rel-select';
  const cur = current != null ? String(current).trim().toLowerCase() : '';
  const options = assistantRelationshipOptions();
  const seen = new Set();
  if (cur && !options.some((o) => o.value === cur)) {
    select.append(makeRelationshipOption(cur, capitalizeRelationship(cur)));
    seen.add(cur);
  }
  for (const o of options) {
    if (seen.has(o.value)) continue;
    seen.add(o.value);
    select.append(makeRelationshipOption(o.value, o.label));
  }
  if (cur) select.value = cur;
  return select;
}

/**
 * The relative's NAME as an editable field. Both halves of a family row's assertion are the model's
 * guess, so both are correctable: this is the name's counterpart to the relationship dropdown, sized
 * to sit on the same line rather than adding a row of its own (cards get to ~340px and a contact can
 * carry several family rows, so a stacked, always-visible input per row would swamp the card).
 *
 * A `namePlaceholder` finding starts EMPTY — the model's "name" is a kinship word and offering it as
 * the default is the write we're preventing — with that word as the greyed placeholder so the reviewer
 * can still see what the message said. Enter is swallowed: a write is always a deliberate press of
 * Accept, never a keystroke in a field that might still hold a half-typed name.
 */
function buildRelativeNameInput(finding) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'assistant-input assistant-relative-name';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = finding.namePlaceholder ? '' : (finding.name || '');
  input.placeholder = finding.namePlaceholder ? (finding.name || 'Name') : 'Name';
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });
  return input;
}

// How long the field sits still before a keystroke becomes a people search. Long enough that typing a
// name is one query rather than eight, short enough that the list feels like it is following you.
const RELATIVE_SEARCH_DEBOUNCE_MS = 120;

/** Build one row of the friend menu: avatar + name, or a blocked entry that explains itself. */
function buildRelativeOption(person, index, menuId) {
  const li = document.createElement('li');
  li.className = 'assistant-people-option';
  li.id = `${menuId}-opt-${index}`;
  li.setAttribute('role', 'option');
  li.append(buildContactAvatar(person, person.name));
  const name = document.createElement('span');
  name.className = 'assistant-people-option__name';
  name.textContent = person.name || '(no name)';
  li.append(name);
  if (person.blocked) {
    // The self-link repository.linkRelationship refuses. Shown rather than filtered out: a search for
    // "Sharam" on Sharam's card that silently omits him reads as a broken search.
    li.classList.add('is-blocked');
    li.setAttribute('aria-disabled', 'true');
    const why = document.createElement('span');
    why.className = 'assistant-people-option__why';
    why.textContent = 'can’t be their own relative';
    li.append(why);
  }
  return li;
}

/**
 * The friend picker on a family row: type to search this device's people, pick one to LINK the
 * relative to that person's existing card, or just keep typing to record a new name the way the row
 * always did. This is the shell's equivalent of the app's FamilyMemberPicker — plain DOM, because the
 * Assistant review UI is the Electron chrome renderer and cannot mount React components.
 *
 * The two outcomes are genuinely different writes, which is why the picker exists at all:
 *   • LINKED  — repository.linkRelationship writes a reciprocal PAIR (this card gets the relative with
 *     a `relatedPersonId`; the linked person's own card gets the inverse relationship).
 *   • TYPED   — the free-text relationship row, unchanged.
 * Typing after a pick therefore CLEARS the link: the reviewer has gone back to naming someone.
 *
 * `initial` OPENS THE ROW ALREADY LINKED (see assistantReview.suggestedRelativeLink): staging worked
 * out who the relative is — certainly, for a sign-off, or because exactly one visible person carries
 * that name — and the row shows that answer instead of making the reviewer re-find a person the
 * pipeline already had. It is an offer, not a decision: the field reads as linked, the row's note says
 * the link will also write the inverse onto the other card, and typing anything retracts it back to a
 * plain name (the `input` handler below does that for a picked friend and a seeded one alike).
 *
 * Search runs in main (lib/personSearch ranks and caps), so the page never receives the roster.
 * Returns the row's link state for the accept path; the menu mounts inside `primary`, which is
 * position:relative, so it overlays the card instead of reflowing the row.
 */
function buildRelativeFriendPicker(primary, input, contact, { onChange, initial = null } = {}) {
  const menuId = `assistant-people-${Math.random().toString(36).slice(2, 9)}`;
  const menu = document.createElement('ul');
  menu.className = 'assistant-people-menu';
  menu.id = menuId;
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', 'Matching friends');
  menu.hidden = true;
  primary.append(menu);

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-controls', menuId);
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-autocomplete', 'list');

  // The card's own person, if it has one: the one id that can never be linked here.
  const selfId = contact && contact.personId ? String(contact.personId) : '';
  // Never seed the one pick repository.linkRelationship refuses; the card's own person is not a
  // relative of themselves however the match arose.
  const seed = initial && initial.personId && String(initial.personId) !== selfId ? initial : null;
  let link = seed ? { personId: String(seed.personId), name: String(seed.name || '') } : null;
  if (link) {
    input.value = link.name;
    input.classList.add('is-linked');
  }
  let options = []; // the currently-rendered, SELECTABLE options
  let active = -1;
  let timer = null;
  let seq = 0; // drops an in-flight search whose answer arrives after a newer one

  const notify = () => { if (typeof onChange === 'function') onChange(); };

  const setActive = (next) => {
    active = next;
    for (let i = 0; i < options.length; i += 1) {
      options[i].li.classList.toggle('is-active', i === active);
    }
    if (active >= 0) input.setAttribute('aria-activedescendant', options[active].li.id);
    else input.removeAttribute('aria-activedescendant');
  };

  const close = () => {
    menu.hidden = true;
    menu.replaceChildren();
    options = [];
    input.setAttribute('aria-expanded', 'false');
    setActive(-1);
  };

  const pick = (person) => {
    link = { personId: person.personId, name: person.name };
    input.value = person.name;
    input.classList.add('is-linked');
    close();
    notify();
  };

  const render = (people, query) => {
    menu.replaceChildren();
    options = [];
    people.forEach((person, i) => {
      const li = buildRelativeOption(person, i, menuId);
      if (!person.blocked) {
        const entry = { li, person };
        options.push(entry);
        // mousedown, not click: blur fires first on click and would close the menu underneath it.
        li.addEventListener('mousedown', (e) => { e.preventDefault(); pick(person); });
      }
      menu.append(li);
    });
    if (!people.length) {
      const empty = document.createElement('li');
      empty.className = 'assistant-people-empty';
      empty.textContent = `No friend matches “${query}” — keep typing to add them as a new name.`;
      menu.append(empty);
    }
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    setActive(options.length ? 0 : -1);
  };

  const search = async (query) => {
    const mine = (seq += 1);
    let res;
    try {
      res = await window.dunbar.searchPeople({ query, blocked: selfId ? [selfId] : [] });
    } catch {
      return; // a failed lookup just leaves the field as a plain name box
    }
    if (mine !== seq || !input.isConnected) return;
    render((res && res.people) || [], query);
  };

  input.addEventListener('input', () => {
    // Typing is the reviewer naming the relative themselves, so it retracts any pick — otherwise a
    // stale link would be written under a name the field no longer shows.
    if (link) {
      link = null;
      input.classList.remove('is-linked');
      notify();
    }
    if (timer) window.clearTimeout(timer);
    const query = input.value.trim();
    if (!query) { close(); return; }
    timer = window.setTimeout(() => search(query), RELATIVE_SEARCH_DEBOUNCE_MS);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // Dismiss WITHOUT losing what was typed — the menu is an offer, not a mode.
      if (!menu.hidden) { e.preventDefault(); e.stopPropagation(); close(); }
      return;
    }
    if (e.key === 'ArrowDown' && menu.hidden) {
      const query = input.value.trim();
      if (query) { e.preventDefault(); search(query); }
      return;
    }
    if (menu.hidden || !options.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((active + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((active - 1 + options.length) % options.length);
    } else if (e.key === 'Enter' && active >= 0) {
      // The row's own Enter handler already refuses to write; here it takes the highlighted friend.
      e.preventDefault();
      e.stopPropagation();
      pick(options[active].person);
    }
  });
  // Leaving the field is a dismissal, never a selection — the pick happens on mousedown above.
  input.addEventListener('blur', () => { close(); });

  return {
    /** The picked person, or null when the relative is being named by hand. */
    get: () => link,
  };
}

/** One narrow numeric field of the relative-birthday control. */
function buildBirthdayPart(cls, placeholder, maxLength, value) {
  const input = document.createElement('input');
  // `text` with a numeric inputmode rather than `number`: a spinner and a scroll-wheel that silently
  // changes a date are both wrong here, and maxLength has no effect on a number input.
  input.type = 'text';
  input.inputMode = 'numeric';
  input.className = `assistant-input assistant-birthday-part ${cls}`;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.maxLength = maxLength;
  input.placeholder = placeholder;
  input.value = value;
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });
  return input;
}

/**
 * The relative's OPTIONAL birthday, as three narrow fields on the family row.
 *
 * A family finding writes a full `birthday_month/day/year` triple, but the model only fills it when a
 * message happened to state the relative's birthday — so in practice the field was always empty and
 * there was no way to supply it. This is what lets a family recommendation be COMPLETED here rather
 * than corrected here and finished on the person card.
 *
 * MM/DD/YYYY as three small boxes rather than a date picker: a birthday routinely has no year, which
 * every native date control insists on, and the row has to stay one line (cards get to ~340px). Seeded
 * from whatever the model did extract, so an already-dated finding shows its date and stays editable.
 */
function buildRelativeBirthdayInput(finding) {
  const RA = window.DunbarAssistantReview;
  const parsed = finding.birthday && RA && typeof RA.parseBirthdayText === 'function'
    ? RA.parseBirthdayText(finding.birthday)
    : null;
  const wrap = document.createElement('span');
  wrap.className = 'assistant-birthday-fields';
  const month = buildBirthdayPart('assistant-birthday-month', 'MM', 2, parsed ? String(parsed.month) : '');
  const day = buildBirthdayPart('assistant-birthday-day', 'DD', 2, parsed ? String(parsed.day) : '');
  const year = buildBirthdayPart('assistant-birthday-year', 'YYYY', 4, '');
  month.setAttribute('aria-label', 'Birthday month');
  day.setAttribute('aria-label', 'Birthday day');
  year.setAttribute('aria-label', 'Birthday year (optional)');
  wrap.append(month, document.createTextNode('/'), day, document.createTextNode('/'), year);
  return { wrap, month, day, year };
}

/**
 * Populate a finding's primary line. Family findings that are still editable (interactive ready state,
 * not applied) render "[name] · [relationship ▾] · [MM/DD/YYYY]" — the inputs and the <select> ARE the
 * name, relationship and birthday portions, so editing any of them visually updates the line.
 * Everything else (birthdays, the read-only live preview, applied findings) renders the plain
 * descriptive text. Returns the controls (or nulls) so the accept handler can read what the reviewer
 * actually chose.
 */
function buildFindingPrimary(primary, finding, { live = false, applied = false, contact = null, onChange = null } = {}) {
  const editable = finding.kind === 'family' && !live && !applied;
  if (!editable) {
    primary.textContent = describeFinding(finding);
    const replaceToggle = !live && !applied ? buildReplaceToggle(primary, finding) : null;
    return {
      relSelect: null, relativeNameInput: null, relativeLink: null, relativeBirthday: null, replaceToggle,
    };
  }
  const relativeNameInput = buildRelativeNameInput(finding);
  primary.append(relativeNameInput);
  // The name field is also a friend picker: the same box that takes a new name offers the existing
  // people it could be, so the relative can be LINKED to their own card instead of duplicated as text.
  // It opens pre-linked when staging already knows who the relative is (a sign-off's own sender, or a
  // name only one visible person carries) — the reviewer confirms or types over it.
  const RA = window.DunbarAssistantReview;
  const initial = RA && typeof RA.suggestedRelativeLink === 'function'
    ? RA.suggestedRelativeLink(finding)
    : null;
  const relativeLink = buildRelativeFriendPicker(primary, relativeNameInput, contact, {
    onChange,
    initial,
  });
  primary.append(document.createTextNode(' · '));
  const select = buildRelationshipSelect(finding.relationship);
  // The name is a field now, so it can be blank or mid-edit — label the dropdown off the finding only
  // when the model actually supplied a name.
  select.setAttribute('aria-label', finding.namePlaceholder
    ? 'Relationship for this relative'
    : `Relationship for ${finding.name}`);
  primary.append(select);
  const relativeBirthday = buildRelativeBirthdayInput(finding);
  primary.append(document.createTextNode(' · '));
  primary.append(relativeBirthday.wrap);
  return { relSelect: select, relativeNameInput, relativeLink, relativeBirthday, replaceToggle: null };
}

/**
 * The opt-in for the ONE row on the list that destroys something: a birthday finding whose person
 * already has a DIFFERENT birthday on file. The birthday write is fill-empty-only, so without this
 * Accept comes back "skipped — already set", which is correct and reads as a bug. Unticked by
 * default and absent entirely on every other row, so overwriting is always a deliberate act.
 */
function buildReplaceToggle(primary, finding) {
  const RA = window.DunbarAssistantReview;
  if (!finding || finding.kind !== 'birthday' || !finding.existingBirthday) return null;
  const label = document.createElement('label');
  label.className = 'assistant-replace';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.className = 'assistant-replace__input';
  const text = document.createElement('span');
  text.textContent = RA && typeof RA.describeReplaceLabel === 'function'
    ? RA.describeReplaceLabel(finding)
    : 'Replace';
  input.setAttribute('aria-label', text.textContent);
  label.append(input, text);
  primary.append(label);
  return input;
}

/** Up-to-two-letter initials from a display label (falls back to '?'), for the avatar placeholder. */
function contactInitials(label) {
  const parts = String(label || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = parts[0].charAt(0);
  const last = parts.length > 1 ? parts[parts.length - 1].charAt(0) : '';
  return (first + last).toUpperCase() || '?';
}

/** Initials-chip fallback avatar (no photo, or a photo that failed to load). */
function buildContactAvatarInitials(label) {
  const chip = document.createElement('span');
  chip.className = 'assistant-contact-avatar assistant-contact-avatar-initials';
  chip.textContent = contactInitials(label);
  chip.setAttribute('aria-hidden', 'true');
  return chip;
}

/** A rounded avatar <img> for a data: URI, with an error fallback to the initials chip. */
function buildContactAvatarImage(photoUri, label) {
  const img = document.createElement('img');
  img.className = 'assistant-contact-avatar';
  img.src = photoUri;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.addEventListener('error', () => {
    img.replaceWith(buildContactAvatarInitials(label));
  });
  return img;
}

/**
 * Small rounded avatar for a review card header. Uses the matched person's photo when available — a
 * self-contained `data:` URI resolved in appdb.listContactsForSearch (either photo_uri when it's
 * itself base64, or the photo_thumb when photo_uri is a device-relative `contact-avatars/<file>` path
 * whose file isn't present on this Mac) — otherwise an initials chip. Decorative (the adjacent name is
 * the accessible label), so the image is alt="" and the chip is aria-hidden. If the image ever fails
 * to decode/load, we swap in the initials chip so the header never shows a broken-image icon.
 *
 * When the staged contact carries no usable `photoUri` but IS a matched person (`personId`), resolve
 * the avatar at RENDER time from the current DB (get-contact-photo). This covers rehydrated review
 * results staged BEFORE avatars were threaded (their `photoUri` is baked null) — the initials chip
 * shows immediately and the photo swaps in when it resolves. Fully CSP-safe (data: URIs only).
 */
function buildContactAvatar(contact, label) {
  if (contact && contact.photoUri) {
    return buildContactAvatarImage(contact.photoUri, label);
  }

  const chip = buildContactAvatarInitials(label);
  const personId = contact && contact.personId;
  if (personId && window.dunbar && typeof window.dunbar.getContactPhoto === 'function') {
    window.dunbar
      .getContactPhoto(personId)
      .then((res) => {
        const photoUri = res && res.photoUri;
        if (photoUri && chip.isConnected) chip.replaceWith(buildContactAvatarImage(photoUri, label));
      })
      .catch(() => {
        // Best-effort: a lookup failure just leaves the initials chip in place.
      });
  }
  return chip;
}

/**
 * Whether a review card's contact IS the account owner (the thread party is the user themselves). The
 * job now stamps `isOwner` at stage time (see lib/assistantJob stageAggregate); the `me/unknown`
 * sentinel check is a SAFETY NET for review results staged BEFORE owner resolution was threaded (their
 * rehydrated contacts carry the raw sentinel handle but no `isOwner`).
 */
function isOwnerContact(contact) {
  return Boolean(contact && (contact.isOwner || contact.handle === 'me/unknown'));
}

/**
 * The display label for a contact card: the owner renders as their profile name (or the literal "You"),
 * a matched contact as the person's name, and everything else as the raw handle.
 */
function assistantContactLabel(contact) {
  if (isOwnerContact(contact)) return (contact && contact.personName) || 'You';
  return contact.matched ? contact.personName : contact.handle;
}

/**
 * Build a review card's header: avatar, name, and the Matched/You badge.
 *
 * When the card stands for a real person the WHOLE header is an "open their card" target — the same
 * friend-detail drawer the Recently-updated rows and the suggested-update rows open, wired the same
 * way (openPersonCardFromReview, click + Enter/Space, a named button role). A card with nobody behind
 * it yet (an unmatched handle, an owner with no designated contact) gets none of that: no pointer, no
 * focus stop, no announced action. See DunbarAssistantReview.reviewHeaderPersonId.
 *
 * The listener lives on the header rather than the card on purpose. Every interactive control on a
 * review card — the Accept/Reject buttons, the new-person name field, the relationship dropdown, the
 * friend picker — is a SIBLING of the header, so none of them can bubble a click into this target.
 */
function buildAssistantContactHeader(contact, contactLabel, owner) {
  const header = document.createElement('div');
  header.className = 'assistant-contact-header';
  // Avatar beside the name. A matched person (or the owner's self-contact) with a stored photo (resolved
  // to a CSP-allowed data: URI in appdb.listContactsForSearch — from photo_uri when it's base64, or
  // photo_thumb when photo_uri is a device-relative contact-avatars path) renders as a small rounded
  // image; otherwise we fall back to an initials chip derived from the label ("You" → "Y") so the header
  // still reads as a person row.
  header.append(buildContactAvatar(contact, contactLabel));
  const title = document.createElement('span');
  title.className = 'assistant-contact-name';
  title.textContent = contactLabel;
  header.append(title);
  if (owner) {
    // The owner's own thread — mark it as "You" rather than "Matched" so the card reads as the user.
    header.append(badge('You', 'ok'));
  } else if (contact.matched) {
    header.append(badge('Matched', 'ok'));
  }

  const RA = window.DunbarAssistantReview;
  const personId = RA && typeof RA.reviewHeaderPersonId === 'function'
    ? RA.reviewHeaderPersonId(contact)
    : null;
  if (personId) {
    header.classList.add('assistant-contact-header--clickable');
    header.setAttribute('role', 'button');
    header.setAttribute('tabindex', '0');
    header.setAttribute('aria-label', owner ? 'Open your card' : `Open ${contactLabel}’s card`);
    header.addEventListener('click', () => openPersonCardFromReview(personId));
    header.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openPersonCardFromReview(personId);
      }
    });
  }
  return header;
}

/**
 * Build one contact review card (matched person, or a raw handle the first Accept turns into a new
 * person). Every finding row offers exactly two options — Accept and Reject — and each acts on that
 * row alone: there is no card-level apply and nothing to tick first. When `live` (the scan is still
 * streaming), the card is a read-only preview with no row controls at all, because the job only
 * accepts writes from the terminal 'ready' state.
 */
function buildAssistantContactCard(contact, { live = false } = {}) {
  const card = document.createElement('div');
  card.className = 'assistant-contact';
  // Group the contact's findings + controls under an accessible name so assistive tech announces
  // whose findings these are when entering the card.
  const owner = isOwnerContact(contact);
  const contactLabel = assistantContactLabel(contact);
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', `Findings for ${contactLabel}`);

  card.append(buildAssistantContactHeader(contact, contactLabel, owner));

  // WHO this card's accepts write to. Shared by every row and adopted ONCE — an unmatched contact's
  // first Accept creates the person and hands the id back here, so the second Accept fills that person
  // instead of creating another. See createContactTarget.
  const RA = window.DunbarAssistantReview;
  const target = RA && typeof RA.createContactTarget === 'function'
    ? RA.createContactTarget(contact)
    : { handle: contact.handle, personId: contact.personId || null, matched: Boolean(contact.matched), personName: contact.personName || null, adopt: () => false };

  // Unmatched → the first Accept has to CREATE this person, so the card states that plainly and takes
  // the name up front. There is no opt-out checkbox: an unmatched handle has no person to write to, so
  // "don't create" was never a real choice — it only produced a failed apply. The owner is never
  // "create as new" (they're the account holder), so the row is skipped on the owner card even when no
  // self-contact resolved. Once a row is accepted the line reports the person it created and the field
  // locks, so the rest of the card visibly belongs to that same person.
  let nameInput = null;
  let createRow = null;
  const canCreate = !contact.matched && !owner;
  if (canCreate) {
    createRow = document.createElement('p');
    createRow.className = 'assistant-create-new';
    const createText = document.createElement('span');
    createText.textContent = 'New person — Accept will create';
    createRow.append(createText);
    nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'assistant-input assistant-newname';
    nameInput.placeholder = 'Name';
    nameInput.value = '';
    nameInput.setAttribute('aria-label', `Name for the new person to create from ${contact.handle}`);
    createRow.append(nameInput);
    card.append(createRow);
  }

  const list = document.createElement('ul');
  list.className = 'assistant-findings';
  // One entry per row the reviewer can still ACT on: the finding it shows (refreshed after each write
  // so a reject always carries main's current rejection identity), every finding id it stands for, and
  // its relationship dropdown. Accepting or rejecting a row drops its entry, so a later write can never
  // touch a row that already left — and when the last entry goes, the whole card melts (already-handled
  // rows are badges, not work, so they never hold a card open).
  const rows = [];
  // Held for the duration of ONE row's write. Acquired synchronously before the first await, so two
  // clicks in the same tick can't both reach the bridge — the guarantee behind "two rapid accepts can
  // never create two people"; the disabled/dimmed card is its visible half.
  const lock = RA && typeof RA.createAcceptLock === 'function'
    ? RA.createAcceptLock()
    : { isHeld: () => false, acquire: () => true, release: () => {} };
  // One row per RECOMMENDATION, not per finding: a contact often carries two findings that render
  // identically (same date, same displayed subject, different source message), assert the same thing
  // and share one rejection signature. The pure grouper folds those into a single row that accepts
  // (and rejects) all of them at once; `extras` is how many further messages the row stands for.
  const groups = RA && typeof RA.groupFindings === 'function'
    ? RA.groupFindings(contact.findings || [])
    : (contact.findings || []).map((f) => ({ finding: f, findings: [f], ids: [f.id], extras: 0 }));
  for (const group of groups) {
    const { finding } = group;
    const li = document.createElement('li');
    li.className = 'assistant-finding';
    const applied = finding.applyResult || finding.autoApplied;

    const body = document.createElement('div');
    body.className = 'assistant-finding-body';

    // Category badge FIRST so the reviewer can instantly tell a birthday from a name match from a bare
    // date the message mentioned — the core disambiguation. Themed pill (light/dark) via styles.css.
    const typeTag = findingTypeTag(finding);
    const tag = document.createElement('span');
    tag.className = `assistant-finding-type ${typeTag.cls}`;
    tag.textContent = typeTag.label;
    body.append(tag);

    const primary = document.createElement('p');
    primary.className = 'assistant-finding-primary';
    // Family findings in the interactive ready state get an editable NAME field and relationship
    // dropdown — both halves of the model's guess are only a default. The read-only live preview and
    // already-applied findings keep the plain "name · relationship" text. Both controls are threaded
    // into the accept payload so the reviewer's values override the model's on apply.
    // Picking a friend has to re-run the row's note/Accept refresh, which is defined below (it reads
    // the controls this call creates), so the picker is handed a thunk rather than the function.
    let rowRefresh = null;
    const {
      relSelect, relativeNameInput, relativeLink, relativeBirthday, replaceToggle,
    } = buildFindingPrimary(primary, finding, {
      live,
      applied: Boolean(applied),
      contact,
      onChange: () => { if (rowRefresh) rowRefresh(); },
    });
    if (finding.bothModelsAgreed) primary.append(badge('both models agreed', 'ok'));
    body.append(primary);

    // ONE note line per row, never two. While the row CAN'T be accepted it says why (a family row
    // whose name is missing or is itself a role word); otherwise it says what Accept will write, for
    // the rows whose primary line describes only the evidence — a bare date mention writes a birthday
    // anyway, and a family row's name+relationship land as a family entry on this contact's card.
    // Rows the reviewer can't act on (the streaming preview, an already-handled row) get no note.
    let note = null;
    if (!live && !applied) {
      note = document.createElement('p');
      note.className = 'assistant-finding-consequence';
      body.append(note);
    }
    // `ids` carries EVERY finding this row stands for, so accepting it can't leave a folded-in
    // duplicate stranded as "still pending" (which would keep the contact from ever fully resolving).
    const row = {
      li, finding, relSelect, relativeNameInput, relativeLink, relativeBirthday, replaceToggle, ids: group.ids,
    };

    const firstSource = (finding.sources && finding.sources[0]) || null;
    // Prefer the full message text so the reviewer sees exactly what the model read; fall back to the
    // short snippet for older checkpoints that predate the full-text payload.
    const sourceText = firstSource ? (firstSource.text || firstSource.snippet || '') : '';
    if (firstSource && sourceText) {
      const snippet = document.createElement('p');
      snippet.className = 'assistant-finding-snippet';
      snippet.textContent = `“${sourceText}”`;
      body.append(snippet);

      // Long messages are clamped to a few lines with a toggle so cards stay compact while the FULL
      // text remains one click away (never truncated). Short messages render in full with no toggle.
      if (sourceText.length > ASSISTANT_SNIPPET_CLAMP) {
        snippet.classList.add('is-clamped');
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'assistant-snippet-toggle';
        toggle.textContent = 'Show full message';
        toggle.setAttribute('aria-expanded', 'false');
        toggle.addEventListener('click', () => {
          const expanded = snippet.classList.toggle('is-expanded');
          toggle.textContent = expanded ? 'Show less' : 'Show full message';
          toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        });
        body.append(toggle);
      }

      const meta = document.createElement('p');
      meta.className = 'assistant-finding-meta';
      // Name the messages this row folded in, so grouping never silently swallows evidence.
      const extras = RA && typeof RA.describeExtraSources === 'function'
        ? RA.describeExtraSources(group.extras)
        : '';
      meta.textContent = [describeFindingSource(firstSource), extras].filter(Boolean).join(' · ');
      body.append(meta);
    }

    if (applied) {
      const status = finding.applyResult ? finding.applyResult.status : 'applied';
      const kind = status === 'applied' ? 'ok' : 'warn';
      const label = status === 'applied' ? '✓ Applied' : status === 'skipped' ? 'Skipped (already set)' : 'Not applied';
      body.append(badge(label, kind));
    }

    li.append(body);

    // The row's two options, side by side (interactive ready state only — not the live preview, not an
    // already-handled finding). Accept writes THIS row straight away; Reject persists a desktop-local
    // rejection so the match never surfaces again (this view, rehydrate, or future scans). Both then
    // animate the row out the same way, and if it was the contact's last row the card goes with it.
    // Accept leads as the affirmative action; Reject stays deliberately quiet (borderless, muted until
    // hover) so a first-class option still can't be hit by mistake.
    if (!live && !applied) {
      rows.push(row);
      const actions = document.createElement('div');
      actions.className = 'assistant-finding-actions';
      const acceptBtn = button('Accept', 'primary', () => acceptAssistantFinding({
        contact, target, row, lock, li, rows, card, acceptBtn, nameInput, createRow,
      }));
      acceptBtn.classList.add('assistant-finding-accept');
      actions.append(acceptBtn);
      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'assistant-finding-reject';
      rejectBtn.textContent = 'Reject';
      // Reject is labelled from the MODEL's suggestion and never re-labelled as the reviewer edits:
      // what a rejection suppresses is the suggestion Dunbar made ("kiddo · child"), which is exactly
      // the identity lib/assistantRejections hashes. Accept is the opposite — see refreshRow.
      rejectBtn.setAttribute('aria-label', `Reject ${describeFinding(finding)} — not related`);
      rejectBtn.addEventListener('click', () => {
        // A write already owns this card; ignore the click rather than racing it.
        if (lock.isHeld()) return;
        rejectAssistantFinding(contact, target, row, { li, rows, card });
      });
      actions.append(rejectBtn);
      li.append(actions);

      // Keep the note, the name field's label and the Accept button in step with whatever is CURRENTLY
      // in the row's controls: the note says what this press will write (or why it can't yet), the
      // button's announced name says the same thing, and Accept is disabled outright while the row has
      // no usable name — so a relative called "kiddo" can't be created by a single click.
      const refreshRow = () => {
        const nameState = relativeNameInput
          ? findingRelativeIdentity(finding, relativeNameInput.value, relativeLink, target)
          : null;
        const relationship = relSelect ? relSelect.value : null;
        // A LINKED relative has a card of their own, and their birthday belongs on it — the link write
        // takes none. So the fields go away rather than sitting there collecting a date nothing writes.
        if (relativeBirthday) {
          const linked = Boolean(nameState && nameState.linked);
          if (linked) for (const p of [relativeBirthday.month, relativeBirthday.day, relativeBirthday.year]) p.value = '';
          relativeBirthday.wrap.hidden = linked;
        }
        const birthdayState = findingRelativeBirthday(relativeBirthday);
        const rowNote = findingRowNote(finding, {
          owner,
          name: nameState,
          relationship,
          birthday: birthdayState,
          replace: Boolean(replaceToggle && replaceToggle.checked),
          linkLabel: nameState && nameState.linked ? findingLinkLabel(relationship) : null,
        });
        if (note) {
          note.textContent = rowNote.text;
          note.hidden = !rowNote.text;
          note.classList.toggle('is-blocked', rowNote.blocked);
        }
        if (relativeNameInput) {
          relativeNameInput.setAttribute('aria-label', relativeNameLabel(contactLabel, owner, relationship));
          relativeNameInput.classList.toggle('is-missing', Boolean(nameState && !nameState.valid));
        }
        if (relativeBirthday) {
          // Flagged only once the reviewer has typed something unusable — an untouched OPTIONAL field
          // is not an error, and marking it as one would read as "this row needs a birthday".
          const bad = Boolean(birthdayState && !birthdayState.valid);
          for (const part of [relativeBirthday.month, relativeBirthday.day, relativeBirthday.year]) {
            part.classList.toggle('is-missing', bad);
          }
        }
        acceptBtn.disabled = rowNote.blocked;
        acceptBtn.setAttribute('aria-label', acceptFindingLabel(finding, { nameState, relationship, note: rowNote }));
      };
      rowRefresh = refreshRow;
      if (relativeNameInput) relativeNameInput.addEventListener('input', refreshRow);
      if (relSelect) relSelect.addEventListener('change', refreshRow);
      if (replaceToggle) replaceToggle.addEventListener('change', refreshRow);
      if (relativeBirthday) {
        for (const part of [relativeBirthday.month, relativeBirthday.day, relativeBirthday.year]) {
          part.addEventListener('input', refreshRow);
        }
      }
      refreshRow();
    }

    list.append(li);
  }
  card.append(list);

  return card;
}

/**
 * Put ONE review card into (or out of) its busy state while a row's Accept is in flight: the accepting
 * row's button reports progress ("Applying…"), the card is dimmed + marked aria-busy, and EVERY other
 * control on the card is disabled so no sibling row (or the name field) can be driven — by mouse or by
 * keyboard — while the write is open. Controls that were already disabled stay disabled when the busy
 * state lifts. This is the per-card alternative to the whole-section "Saving your changes…" panel,
 * which unmounted every other card (and the melting one) mid-animation.
 */
function setAssistantCardApplying(card, acceptBtn, busy) {
  const on = Boolean(busy);
  if (card) {
    card.classList.toggle('assistant-contact--applying', on);
    if (on) card.setAttribute('aria-busy', 'true');
    else card.removeAttribute('aria-busy');
    for (const el of card.querySelectorAll('button, input, select')) {
      if (on) {
        if (el.disabled) el.dataset.assistantWasDisabled = '1';
        el.disabled = true;
      } else if (el.dataset.assistantWasDisabled) {
        delete el.dataset.assistantWasDisabled;
      } else {
        el.disabled = false;
      }
    }
  }
  if (acceptBtn) {
    acceptBtn.disabled = on;
    acceptBtn.textContent = on ? 'Applying…' : 'Accept';
  }
}

/**
 * Accept ONE review row: write just that row's finding(s) now, then animate the row out. There is no
 * batch step — Accept and Reject are the row's two options and each resolves it on its own.
 *
 * The unmatched-contact case is the delicate one. Such a card has no person to write to, so the FIRST
 * Accept carries a `create` and every later Accept must fill the person that create made. Two things
 * make a duplicate person impossible: the card's `lock` is taken SYNCHRONOUSLY here, before any await,
 * so two clicks in one tick can't both reach the bridge; and the moment a write comes back the card's
 * shared `target` adopts the created person id (main adopts it onto the staged contact too, so a
 * reload or a rebuilt card can't create a second one either). A blank/rejected name never reaches the
 * bridge — the pure planner answers 'name' and we put the cursor in the field instead.
 */
async function acceptAssistantFinding({ contact, target, row, lock, li, rows, card, acceptBtn, nameInput, createRow }) {
  // Synchronous claim: everything below can await, and nothing else on this card may start a write.
  if (!lock.acquire()) return;
  const RA = window.DunbarAssistantReview;
  if (!RA || typeof RA.planRowAccept !== 'function') {
    lock.release();
    showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t apply', body: 'The review helper didn’t load — reload the window and try again.' });
    return;
  }
  // The reviewer may have re-picked a family finding's relationship and corrected the relative's name
  // before pressing Accept; read both controls NOW so the last keystroke is what gets written, and so
  // the confirmation names what was actually saved rather than the model's original guess. The planner
  // refuses a missing or role-word name outright — the disabled Accept button is its visible half.
  const editedName = row.relativeNameInput
    ? findingRelativeIdentity(row.finding, row.relativeNameInput.value, row.relativeLink, target)
    : null;
  const editedRelationship = row.relSelect ? row.relSelect.value : null;
  const editedBirthday = findingRelativeBirthday(row.relativeBirthday);
  const plan = RA.planRowAccept(target, {
    ids: row.ids,
    canCreate: Boolean(nameInput),
    createName: nameInput ? nameInput.value : null,
    relationship: editedRelationship,
    modelRelationship: row.finding.relationship || null,
    name: editedName,
    birthday: editedBirthday,
    finding: row.finding,
    replace: Boolean(row.replaceToggle && row.replaceToggle.checked),
  });
  if (!plan.ok) {
    lock.release();
    if (plan.reason === 'name') {
      showToast({ kind: 'error', key: 'assistant', title: 'Name required', body: 'Enter a name for the new person before accepting.' });
      if (nameInput) nameInput.focus();
    } else if (plan.reason === 'relativeName') {
      // Only reachable if something drove the button while it was disabled — say what's missing and
      // put the cursor where it goes, rather than spending a write on a role word.
      showToast({ kind: 'error', key: 'assistant', title: 'Name required', body: 'Enter this relative’s real name before accepting.' });
      if (row.relativeNameInput) row.relativeNameInput.focus();
    } else if (plan.reason === 'selfLink') {
      showToast({ kind: 'error', key: 'assistant', title: 'Can’t link to themselves', body: 'Someone can’t be their own relative — pick a different friend, or type a name.' });
      if (row.relativeNameInput) row.relativeNameInput.focus();
    } else if (plan.reason === 'relativeBirthday') {
      // A birthday is optional, so this is only ever a HALF-typed or impossible one. Refuse rather
      // than dropping it silently — the reviewer meant to record it.
      showToast({ kind: 'error', key: 'assistant', title: 'Check the birthday', body: 'Enter a full month and day, or clear the birthday before accepting.' });
      if (row.relativeBirthday) row.relativeBirthday.month.focus();
    } else if (plan.reason === 'replace') {
      showToast({ kind: 'error', key: 'assistant', title: 'Birthday already set', body: 'Tick Replace to overwrite the birthday Dunbar already has.' });
      if (row.replaceToggle) row.replaceToggle.focus();
    } else {
      showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t apply', body: 'There’s no person to save this to.' });
    }
    return;
  }

  // Claim the LIST for the duration too: the job flips to 'applying' and back to 'ready'/'done' while
  // we await, and both snapshots would otherwise rebuild the whole section (blanking every card and
  // unmounting this row mid-melt). The row's own button carries the progress instead.
  assistantCardApplyInFlight += 1;
  setAssistantCardApplying(card, acceptBtn, true);
  // The card lock lifts as soon as the write is reconciled; the LIST latch is held a beat longer, until
  // the melt finishes, so no snapshot can repaint the section out from under the animating row.
  const releaseLatch = () => { assistantCardApplyInFlight = Math.max(0, assistantCardApplyInFlight - 1); };
  const giveUp = () => {
    setAssistantCardApplying(card, acceptBtn, false);
    lock.release();
    releaseLatch();
  };
  let result;
  try {
    result = await window.dunbar.assistantApply(plan.payload);
  } catch (err) {
    result = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  if (!result || !result.ok) {
    giveUp();
    showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t apply', body: (result && result.error) || 'The write did not complete.' });
    return;
  }

  // Reconcile from the authoritative post-apply state, touching ONLY this card.
  let snap;
  try {
    snap = await window.dunbar.assistantJobState();
  } catch {
    giveUp();
    return; /* the next progress event will repaint */
  }
  const updated = Array.isArray(snap.contacts) ? snap.contacts.find((c) => sameAssistantContact(c, contact)) : null;
  adoptAssistantCreatedPerson(target, updated, nameInput, createRow);
  // Creating the person changes what main hashes the remaining findings' rejection signatures from
  // (handle → person id), so re-point each surviving row at its refreshed finding before anyone can
  // reject it — otherwise the rejection would be stored against an identity that no longer matches.
  refreshAssistantRows(rows, updated);

  const outcome = RA.summarizeRowResults(result.results, row.ids);
  if (!outcome.resolved) {
    // Something came back invalid (or nothing came back at all): leave the row where it is so the
    // reviewer can fix it and try again, rather than melting a suggestion that was never saved.
    giveUp();
    showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t apply', body: outcome.reason || 'That suggestion wasn’t saved.' });
    return;
  }
  // An edited accept is TWO facts: "save the corrected version" (the write above) and "stop offering
  // the version I corrected". The edit changes nothing about extraction, so without the second the
  // same suggestion returns on every future scan — and a corrected placeholder name returns as a row
  // asking for the name the reviewer already gave. What gets suppressed is the MODEL's original
  // (relationship, subject name): that is the phrasing that will recur, it is exactly the signature
  // the Reject button would have stored, and it is exactly what the next scan recomputes.
  //
  // Deliberately AFTER the resolved check, so a write that never landed can't suppress a suggestion
  // that was never saved. The store is idempotent by signature (INSERT OR IGNORE), so an accept that
  // repeats an existing rejection costs nothing.
  // Guarded like every other helper lookup: this runs AFTER a successful write, so a missing helper
  // must degrade to "not suppressed", never throw and strand the row mid-settle.
  if (typeof RA.acceptCorrectedSuggestion === 'function' && RA.acceptCorrectedSuggestion(plan.payload)) {
    // Take the identity from the POST-APPLY snapshot: when this accept CREATED the person, main has
    // just re-keyed every rejection signature from handle → person id, and one stored under the old
    // identity would suppress nothing.
    const settled = updated && Array.isArray(updated.findings)
      ? updated.findings.find((f) => f && f.id === row.finding.id)
      : null;
    try {
      await window.dunbar.assistantReject(findingRejectPayload(target, settled || row.finding));
    } catch {
      // The save is the fact the reviewer asked for and it succeeded; a failed suppression only
      // degrades to the old behaviour (the corrected suggestion reappears next scan), so it must never
      // turn a successful save into an error toast.
    }
  }

  const who = target.personName || assistantContactLabel(contact);
  if (outcome.applied > 0) {
    showToast({
      key: 'assistant',
      title: 'Saved to Dunbar',
      body: `${describeEditedFinding(row.finding, editedName, editedRelationship)} — added to ${who}.`,
    });
  } else {
    showToast({ key: 'assistant', title: 'Already saved', body: `Dunbar already had this for ${who}.` });
  }

  const settle = () => {
    releaseLatch();
    // Refresh the summary/empty copy around the cards from the visible count — never the card list.
    updateAssistantReviewChrome(snap, {
      live: false,
      visibleCount: els.assistantReviewList ? els.assistantReviewList.children.length : 0,
    });
  };
  setAssistantCardApplying(card, acceptBtn, false);
  lock.release();
  finishAssistantRow(row, { li, rows, card }, settle);
}

/**
 * Point the card's write target (and its "New person — Accept will create […]" line) at the person a
 * create-on-accept just made, so every later Accept on this card fills that person rather than making
 * another. The id comes from the post-apply snapshot, which is main's own record of the adoption.
 */
function adoptAssistantCreatedPerson(target, updated, nameInput, createRow) {
  if (!updated || !updated.personId || !target.adopt) return;
  if (!target.adopt(updated.personId, updated.personName)) return;
  // The person now exists: the field is no longer an instruction, it's a fact. Lock it and say so.
  if (nameInput) {
    nameInput.value = target.personName || nameInput.value;
    nameInput.readOnly = true;
  }
  if (createRow) {
    createRow.classList.add('is-created');
    const text = createRow.querySelector('span');
    if (text) text.textContent = 'Created — the rest of this card is being added to';
  }
}

/** Re-point each still-mounted row at its finding in the post-apply snapshot, so a later reject sends
 *  the rejection identity main computes NOW (creating a person changes it). Rows whose finding is gone
 *  from the snapshot keep the copy they already have. */
function refreshAssistantRows(rows, updated) {
  const findings = updated && Array.isArray(updated.findings) ? updated.findings : [];
  if (!findings.length) return;
  for (const row of rows) {
    const fresh = findings.find((f) => f && f.id === row.finding.id);
    if (fresh) row.finding = fresh;
  }
}

/**
 * Take one resolved row out of the review list — the SHARED exit for Accept and Reject, so both leave
 * the same way. Its entry is dropped first (nothing else can act on a row on its way out), then it
 * fades + collapses; when it was the contact's last ACTIONABLE row the whole CARD melts in one motion
 * instead of collapsing the row and leaving a card with nothing left to do in it.
 */
function finishAssistantRow(row, { li, rows, card }, done) {
  const idx = rows.indexOf(row);
  if (idx >= 0) rows.splice(idx, 1);
  const run = typeof done === 'function' ? done : () => {};
  if (!rows.length && card && card.isConnected) {
    meltAssistantCard(card, () => { card.remove(); run(); });
  } else {
    meltAssistantRow(li, () => { li.remove(); run(); });
  }
}

/**
 * Reject ONE finding as "not related": persist a desktop-local rejection (so it's suppressed on this
 * view, on rehydrate, and on every future scan) and animate it out of the live DOM immediately. When
 * the contact has no findings left, its card melts away too — the same fade/collapse an accepted row
 * gets, so accept and reject read as one family. Optimistic: the row starts leaving right away and a
 * persist failure only surfaces a toast (the main-process signature is authoritative on the next
 * scan/rehydrate regardless).
 */
async function rejectAssistantFinding(contact, target, row, { li, rows, card }) {
  const finding = row.finding;
  finishAssistantRow(row, { li, rows, card });

  try {
    const res = await window.dunbar.assistantReject(findingRejectPayload(target || contact, finding));
    if (!res || !res.ok) {
      showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t reject', body: 'The rejection was not saved; it may reappear on the next scan.' });
    }
  } catch (err) {
    showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t reject', body: (err && err.message) || 'The rejection was not saved.' });
  }
}

/** Do two contact refs (across job snapshots) point at the same thread? Handle is the stable identity
 *  of a review row; personId is a useful tiebreak for a matched contact. Used to locate the just-applied
 *  contact in the fresh snapshot so we can decide whether its card should melt. */
function sameAssistantContact(a, b) {
  if (!a || !b) return false;
  if (a.handle && b.handle && a.handle === b.handle) return true;
  return Boolean(a.personId && b.personId && a.personId === b.personId);
}

/** Fade + collapse one element out of the review list, then run `done`. The animatable end-values are
 *  set inline; the transition itself lives on `meltingClass` in styles.css, which is disabled under
 *  prefers-reduced-motion — in that case we skip the animation and reconcile immediately. Shared by
 *  the applied/emptied CARD melt and the rejected ROW melt so both leave the same way. */
function meltAssistantElement(el, meltingClass, done) {
  const run = typeof done === 'function' ? done : () => {};
  const reduce = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || !el || !el.isConnected) {
    run();
    return;
  }
  // Lock the current height so the CSS transition has a concrete start value to collapse from (auto
  // height can't animate), force a reflow, then flip to the collapsed end-state so the transition runs.
  el.style.height = `${el.offsetHeight}px`;
  el.classList.add(meltingClass);
  void el.offsetHeight;
  el.style.opacity = '0';
  el.style.height = '0px';
  el.style.marginTop = '0px';
  el.style.marginBottom = '0px';
  el.style.paddingTop = '0px';
  el.style.paddingBottom = '0px';
  const ms = (window.DunbarAssistantReview && window.DunbarAssistantReview.CARD_MELT_MS) || 260;
  window.setTimeout(run, ms);
}

/** Melt a fully-applied (or fully-rejected) review card out, then run `done` — the caller's in-place
 *  reconcile, which drops the melted card and refreshes the section's copy. */
function meltAssistantCard(card, done) {
  meltAssistantElement(card, 'assistant-contact--melting', done);
}

/** Melt ONE rejected finding row out of a card, then run `done`. */
function meltAssistantRow(li, done) {
  meltAssistantElement(li, 'assistant-finding--melting', done);
}

// >0 while ONE row's Accept owns the review list: its card is busy, then the row (or the whole card)
// melts out. Job snapshots that land in that window (the job's own 'applying' tick and the
// 'ready'/'done' tick that follows) must NOT rebuild the section — the rebuild is what used to blank
// every card and unmount the melting one mid-animation. Reset by the accept path on every exit.
let assistantCardApplyInFlight = 0;

/** User-facing copy for a refused Discover start (pure logic lives in assistantReview.js). */
function assistantStartRefusalBody(refusal) {
  const review = window.DunbarAssistantReview;
  if (review && typeof review.startRefusalMessage === 'function') return review.startRefusalMessage(refusal);
  return (refusal && refusal.error) || 'Dunbar couldn’t start the scan.';
}

// ── Pre-scan household question ───────────────────────────────────────────────────────────────────
// Asked at most once, from the Discover click, before the run. The DECISION is pure
// (assistantReview.shouldPromptForHousehold); this half is the panel and the two ways out of it.
// There is no household editor here on purpose — the real one is the app's own family picker on the
// Profile screen, which writes REAL links (relatedPersonId + the reciprocal row) that sync. A second
// editor in the chrome would be a second way to get that wrong.

/** Mark the household question asked, so it never returns on its own. Best-effort. */
async function markHouseholdPromptSeen() {
  const review = window.DunbarAssistantReview;
  const key = review && review.HOUSEHOLD_PROMPT_SEEN_KEY;
  if (!key) return;
  try {
    await window.dunbar.assistantSetSettings({ [key]: String(Date.now()) });
  } catch { /* the prompt reappearing once is harmless; a failed scan is not */ }
}

/**
 * Show the household question and resolve once the user has chosen. Resolves either way — the caller
 * starts the scan regardless, which is what makes this skippable rather than a gate.
 * @returns {Promise<void>}
 */
function askAboutHousehold() {
  const panel = els.assistantHouseholdPrompt;
  if (!panel || !els.assistantHouseholdSetup || !els.assistantHouseholdSkip) return Promise.resolve();
  panel.hidden = false;
  return new Promise((resolve) => {
    const done = () => {
      panel.hidden = true;
      els.assistantHouseholdSetup.onclick = null;
      els.assistantHouseholdSkip.onclick = null;
      markHouseholdPromptSeen().finally(resolve);
    };
    els.assistantHouseholdSetup.onclick = () => {
      // Hand off to the app's Profile screen (its Household section is the picker). The scan still
      // starts behind them: making the user finish a form before Dunbar will look at their messages
      // is exactly the nagging this is supposed to avoid.
      try { navigateApp('/profile'); } catch { /* stay put; the scan still runs */ }
      done();
    };
    els.assistantHouseholdSkip.onclick = done;
  });
}

/**
 * Show the household question if this Discover click is the one that should ask. The household + self
 * status ride in on the ALLOWED gate answer; the seen flag is a synced setting, so a device that has
 * already asked doesn't ask again.
 * @param {{household?:{names?:string[],hasSelfPerson?:boolean}}|null} gate
 */
async function maybeAskAboutHousehold(gate) {
  const review = window.DunbarAssistantReview;
  if (!review || typeof review.shouldPromptForHousehold !== 'function') return;
  const info = (gate && gate.household) || {};
  let seen = null;
  try {
    const stored = (await window.dunbar.assistantGetSettings([review.HOUSEHOLD_PROMPT_SEEN_KEY])) || {};
    seen = stored[review.HOUSEHOLD_PROMPT_SEEN_KEY];
  } catch {
    return; // can't tell whether we've asked → don't risk asking twice
  }
  const ask = review.shouldPromptForHousehold({
    hasSelfPerson: Boolean(info.hasSelfPerson),
    household: Array.isArray(info.names) ? info.names : [],
    seen,
  });
  if (ask) await askAboutHousehold();
}

/** Kick off a background Discover run with the persisted provider/mode + selected scope. */
async function startAssistantDiscover() {
  ensureAssistantProgressSub();
  // The button's disabled-ness came from the LAST rendered snapshot, so re-ask main before touching
  // anything: a stale snapshot (most easily, a run that has since paused) otherwise gets the user a
  // click that quietly does nothing. Refuse loudly, repaint from the live snapshot, and leave the
  // settings accordion / progress panel alone — no run started.
  let gate = null;
  try {
    gate = await window.dunbar.assistantCanDiscover();
    if (gate && gate.ok === false) {
      showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t start Discover', body: assistantStartRefusalBody(gate) });
      try { renderAssistantJob(await window.dunbar.assistantJobState()); } catch { /* events will drive it */ }
      return;
    }
  } catch {
    // A dead/absent gate must not block the run — the handler re-checks authoritatively anyway.
  }
  // Ask the household question first, if this is the once it gets asked. It never refuses the run:
  // whatever the user does with the panel, the scan starts below.
  try {
    await maybeAskAboutHousehold(gate);
  } catch { /* never let the prompt cost the user their scan */ }
  // Pressing "Discover relationships" (run START) collapses the settings accordion so the progress +
  // results take focus, and persists that so it stays collapsed across navigation/restart until the
  // user re-expands via the gear. This is the ONLY automatic collapse — completion/failure/cancel never
  // touch it.
  setAssistantSettingsOpen(false);
  assistantToastArmed = true; // this session started the run → allow one completion toast
  const scope = els.assistantScanScope ? els.assistantScanScope.value : '2y';
  if (els.assistantResults) els.assistantResults.hidden = false;
  if (els.assistantReviewPanel) els.assistantReviewPanel.hidden = true;
  if (els.assistantProgressPanel) els.assistantProgressPanel.hidden = false;
  if (els.assistantDiscover) els.assistantDiscover.disabled = true;
  // Immediate pill feedback (events/renderAssistantJob will keep it in sync as the job progresses).
  setSearchPillGate(false, 'Assistant Search is already running — hang tight.');
  updateAssistantScanProgress({ state: 'scanning', indeterminate: true, counts: {} });
  try {
    // Resolves when the run is UNDERWAY, not when it finishes — so an { ok:false } here is a genuine
    // refusal (the job's own, now that it is propagated) and always earns a toast.
    const res = await window.dunbar.assistantDiscover({ scope });
    if (res && res.ok === false) {
      showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t start Discover', body: assistantStartRefusalBody(res) });
    }
  } catch (err) {
    showToast({ kind: 'error', key: 'assistant', title: 'Couldn’t start Discover', body: err && err.message ? err.message : String(err) });
  }
  // The job streams progress via events; also pull the current state so the panel reflects it at once.
  try {
    renderAssistantJob(await window.dunbar.assistantJobState());
  } catch {
    /* events will drive it */
  }
  // Piggyback the text-back sweep on the Discover-run cadence (no new timer) so a friend's texted-back
  // answer surfaces alongside a Discover pass. Fire-and-forget: it gates itself on Path-2 capabilities.
  runInfoTextbackSweep('discover-run');
}

// ── Text-back review (WS-F): confirm-then-apply answers friends TEXTED back ──────────────────────────
// A friend replying to a "Request updated information" ask (their address / birthday / email / phone)
// is scanned on-device by main's `info-textback-sweep` (read-only chat.db). This surfaces each parsed
// answer as a small review row so the user can ACCEPT (one-tap → info-textback-apply, the SAME
// repository seam as the website poll) or DISMISS it. It runs ONLY on an existing cadence (the Discover
// run + Assistant view open), never on its own timer, and shows ONLY when Path 2 is available
// (Full Disk Access + an on-device model, per app-capabilities — the chrome-renderer equivalent of the
// app-view's window.__dunbarCapabilities). Only the extracted value is ever shown — never the raw
// reply text.

const INFO_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
// Plain noun per requestable field (for the human sentence + toast copy).
const INFO_FIELD_NOUN = {
  mailing_address: 'address',
  birthday: 'birthday',
  email: 'email',
  phone: 'phone number',
};
// Short uppercase pill label per field (mirrors the Discover finding-type pill).
const INFO_FIELD_PILL = {
  mailing_address: 'Address',
  birthday: 'Birthday',
  email: 'Email',
  phone: 'Phone',
};

// Per-value dismissals persist in the STABLE Electron chrome origin's localStorage (durable here,
// unlike the ephemeral app <webview>) — same store the Assistant accordion uses. A dismissed/applied
// value's signature is remembered so it never resurfaces on a later sweep.
const TEXTBACK_DISMISSED_KEY = 'dunbar.textbackDismissed';

/** The set of dismissed/applied proposal signatures (so a handled value never resurfaces). */
function loadTextbackDismissed() {
  try {
    const raw = window.localStorage.getItem(TEXTBACK_DISMISSED_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

/** Persist the dismissed/applied signature set (best-effort). */
function saveTextbackDismissed(set) {
  try {
    window.localStorage.setItem(TEXTBACK_DISMISSED_KEY, JSON.stringify([...set]));
  } catch {
    /* best-effort */
  }
}

/** Mark a proposal's handled FIELDS (dismissed or applied) so those values never resurface. Records a
 *  PER-FIELD signature (token + field + normalized value, stamped by main), so a later merged re-sweep
 *  that unions in a new field can't change the accepted/dismissed field's signature and resurface it. */
function rememberTextbackHandled(proposal) {
  const set = loadTextbackDismissed();
  for (const sig of window.DunbarInfoReview.proposalHandledSignatures(proposal)) set.add(sig);
  saveTextbackDismissed(set);
}

/** The friend's display label: the enriched `name` (resolved from the desktop mirror at sweep time),
 *  else the reply handle the proposal carries, else a neutral fallback. Delegates to the shared module. */
function textbackDisplayName(proposal) {
  return window.DunbarInfoReview.displayName(proposal);
}

/** Human-readable value for one field (birthday → "March 3[, 1990]"; others verbatim). */
function formatInfoValue(field, answers) {
  const value = answers ? answers[field] : null;
  if (value == null) return '';
  if (field === 'birthday') return formatTextbackBirthday(value);
  return String(value).trim();
}

/** Format a `{ month, day, year? }` birthday to a friendly line, or '' when incomplete. */
function formatTextbackBirthday(birthday) {
  if (!birthday || typeof birthday !== 'object') return '';
  const month = INFO_MONTHS[(Number(birthday.month) || 0) - 1] || '';
  const day = Number(birthday.day) || 0;
  if (!month || !day) return '';
  return birthday.year != null ? `${month} ${day}, ${birthday.year}` : `${month} ${day}`;
}

/** Join a list into "a", "a and b", or "a, b and c". */
function joinTextbackList(items) {
  const a = items.filter(Boolean);
  if (a.length <= 1) return a[0] || '';
  if (a.length === 2) return `${a[0]} and ${a[1]}`;
  return `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
}

/** The field nouns present in a proposal (e.g. ["address", "birthday"]). */
function textbackFieldNouns(proposal) {
  const fields = Array.isArray(proposal && proposal.fields) ? proposal.fields : [];
  return fields.map((f) => INFO_FIELD_NOUN[f] || f).filter(Boolean);
}

/** The joined field phrase for the sentence/toast (e.g. "address and birthday"). */
function textbackFieldsPhrase(proposal) {
  return joinTextbackList(textbackFieldNouns(proposal));
}

/** Refresh the summary line to reflect how many proposals remain in the list. */
function updateTextbackSummary() {
  if (!els.assistantTextbackSummary || !els.assistantTextbackList) return;
  const n = els.assistantTextbackList.children.length;
  els.assistantTextbackSummary.textContent = n === 1
    ? 'A friend shared updated info. Open it to review, then accept to save it to Dunbar.'
    : `${n} friends shared updated info. Open each to review and accept the ones that look right.`;
}

/** Empty the pending review list (gate miss or all handled), then hide the card if nothing's pending. */
function hideInfoTextback() {
  if (els.assistantTextbackList) els.assistantTextbackList.replaceChildren();
  refreshTextbackCardVisibility();
}

/**
 * Reconcile the "Suggested updates" card's visibility with its pending review list: the card (and its
 * heading/summary/list) shows only while there is at least one proposal to review, and collapses
 * entirely once every proposal is handled.
 */
function refreshTextbackCardVisibility() {
  const show = (els.assistantTextbackList ? els.assistantTextbackList.children.length : 0) > 0;
  if (els.assistantTextbackHeading) els.assistantTextbackHeading.hidden = !show;
  if (els.assistantTextbackSummary) els.assistantTextbackSummary.hidden = !show;
  if (els.assistantTextbackList) els.assistantTextbackList.hidden = !show;
  if (els.assistantTextback) els.assistantTextback.hidden = !show;
}

// The persistent "Suggested updates" review toast. Reuses the SAME chrome toast as the Discover
// assistant (kind:'success' green check, bottom-right stack) but with dismissAfterMs:0 so it does NOT
// auto-dismiss — it clears only when the user presses ✕ or when every proposal is resolved. The whole
// card is a "Review" action (→ opens the Assistant tab, where the list lives above Discover).
const REVIEW_TOAST_KEY = 'info-review';
// Latch: the signature-key of a pending set the user manually dismissed (✕), so the same set doesn't
// re-raise the toast on the next sweep. A genuinely NEW/changed set (different key) re-shows.
let reviewToastSuppressedKey = '';

/** Open the matched friend's detail card (the per-field Accept/Reject surface) — the app's own
 *  friend-detail SidePanel drawer — as a DRAWER-ONLY OVERLAY presented OVER the Assistant, so the
 *  Assistant stays visible behind the drawer's dim scrim (rather than dropping the user onto the
 *  underlying app tab).
 *
 *  A <webview> can't paint above sibling chrome DOM, so we lift the WHOLE app webview above the
 *  Assistant via the existing `assistant-fronted` machinery. What keeps the Assistant visible BEHIND
 *  the drawer is the app's dedicated `/person-overlay/<id>` route: it renders ONLY the friend drawer +
 *  scrim on a TRANSPARENT page, so the webview composites transparently and the Assistant chrome shows
 *  THROUGH the transparent regions (verified with a spike: an Electron <webview> whose guest page has a
 *  transparent html/body lets the DOM behind the webview element show through). Dismissing the drawer
 *  (scrim / ✕ / Escape / router.back) lowers the webview and reveals the Assistant again.
 *
 *  Falls back to the previous behavior — CLOSE the Assistant and navigate the app to /person/<id>,
 *  landing on the friend drawer presented normally over the app — when the fronting hook isn't wired
 *  yet (pre-init) or the webview isn't ready. */
function openPersonCardFromReview(personId) {
  if (!personId) return;
  // Preferred: front the transparent drawer-only overlay OVER the Assistant. The hook returns true
  // once the front is actually armed (webview ready); a falsy return drops us to the fallback below.
  if (
    typeof window.__dunbarFrontPersonOverlay === 'function' &&
    window.__dunbarFrontPersonOverlay(personId)
  ) {
    return;
  }
  if (typeof window.__dunbarCloseAssistant === 'function') window.__dunbarCloseAssistant();
  if (typeof window.__dunbarNavigateApp === 'function') {
    window.__dunbarNavigateApp(`/person/${encodeURIComponent(personId)}`);
  }
}

/** Best-effort: resolve each proposal's friend NAME from the desktop mirror so the row/toast reads
 *  "…from Sam" rather than a raw handle (the proposal shape carries only personId + handle). Mutates
 *  the proposals in place; a lookup miss just leaves the handle fallback. */
async function enrichReviewProposalNames(proposals) {
  if (!Array.isArray(proposals) || !proposals.length) return;
  if (!window.dunbar || typeof window.dunbar.getContactName !== 'function') return;
  await Promise.all(
    proposals.map(async (p) => {
      if (!p || !p.personId || p.name) return;
      try {
        const res = await window.dunbar.getContactName(p.personId);
        const name = res && res.name ? String(res.name).trim() : '';
        if (name) p.name = name;
      } catch {
        /* best-effort — the handle fallback still labels the row */
      }
    }),
  );
}

/**
 * Reconcile the review SURFACE (the `#assistant-textback` list) + the persistent toast with the freshly
 * swept proposals. The pure decision (filter handled → de-dupe → copy → show/suppress) lives in
 * `DunbarInfoReview.computeReviewToast`; this fn applies its side effects:
 *   - nothing pending          → hide the list + dismiss the toast (auto-clear on resolve),
 *   - pending + not-dismissed  → paint the list AND raise/refresh the persistent toast,
 *   - pending + dismissed set  → paint the list but leave the toast dismissed (manual-dismiss sticks).
 */
function applyInfoReviewProposals(proposals) {
  const decision = window.DunbarInfoReview.computeReviewToast(proposals, {
    dismissed: loadTextbackDismissed(),
    suppressedKey: reviewToastSuppressedKey,
  });
  if (decision.cleared) {
    hideInfoTextback();
    dismissToast(REVIEW_TOAST_KEY);
    reviewToastSuppressedKey = '';
    return;
  }
  renderInfoTextbackProposals(decision.pending);
  // A review has now been RUN and surfaced something to review → minimize the settings accordion (once
  // per session) so the review list + Discover take focus. Reversible via the gear.
  collapseAssistantSettingsForReview();
  if (!decision.show) return;
  // The whole card is the "Review" action. When the pending set is ONE friend, tap opens THEIR detail
  // drawer directly (the per-field Accept/Reject "Suggested updates" surface) — matching the copy
  // "…from <Name>. Tap to review". Previously this only opened the Assistant tab, so a "…from Andrew"
  // toast never took you to Andrew's card. For several friends there's no single card to land on, so we
  // fall back to opening the Assistant list.
  const singlePendingPersonId = window.DunbarInfoReview.reviewToastTargetPersonId(decision.pending);
  showToast({
    kind: 'success',
    key: REVIEW_TOAST_KEY,
    title: decision.title,
    body: decision.body,
    dismissAfterMs: 0,
    closeLabel: 'Dismiss suggested updates',
    onClick: () => {
      if (singlePendingPersonId) {
        openPersonCardFromReview(singlePendingPersonId);
        return;
      }
      if (typeof window.__dunbarOpenAssistant === 'function') window.__dunbarOpenAssistant();
    },
    // ✕ latches THIS pending set so it won't re-raise on the next sweep; the list stays reviewable.
    onClose: () => {
      reviewToastSuppressedKey = decision.key;
      dismissToast(REVIEW_TOAST_KEY);
    },
  });
}

/**
 * Run the info sweeps (vCard + text-back) on the CURRENT (Discover-run / view-open) cadence and surface
 * the results in the DESKTOP CHROME (Option A): a persistent review toast + the `#assistant-textback`
 * list above "Discover relationships". Main STILL pushes the same proposals into the app view (so the
 * friend-card "Suggested updates" section — reached by clicking a row — remains the per-field
 * Accept/Reject surface); here we additionally consume the sweeps' RETURN so the chrome owns the
 * toast + list. Gating: capabilities (FDA + LLM + switch) → do nothing if missing (mirrors
 * __dunbarCapabilities). Never throws — any failure is swallowed (main also independently gates +
 * delivers to the app).
 */
async function runInfoTextbackSweep(trigger = 'unknown') {
  // Path-2 gate: Full Disk Access + an available on-device model (+ the master switch). This is the
  // chrome-renderer counterpart of the app-view's window.__dunbarCapabilities (same app-capabilities IPC).
  let caps = null;
  try {
    caps = await window.dunbar.appCapabilities();
  } catch {
    caps = null;
  }
  // FDA + the master switch gate BOTH sweeps; the LLM gate applies ONLY to the freeform text-back path.
  if (!caps || !caps.fda || caps.textBackEnabled === false) return;

  const collected = [];

  // Thread the persisted accept/dismiss signatures into the sweep so main can filter the app-view
  // payload (not just the chrome list) — the app card must respect a desktop-side accept/dismiss too.
  const dismissed = [...loadTextbackDismissed()];

  // Share-My-Info (vCard) sweep: a shared contact card is STRUCTURED, so it runs with NO LLM. Its
  // RETURN carries the token-less proposals (changed fields) — collect them for the chrome review list.
  try {
    const res = await window.dunbar.infoVcardSweep({ trigger, dismissed });
    if (res && res.ok && Array.isArray(res.proposals)) collected.push(...res.proposals);
  } catch {
    /* best-effort — a renderer-side hiccup just means fewer rows this pass */
  }

  // Text-back sweep: freeform replies need the on-device LLM, so gate this one on caps.llm. Its RETURN
  // carries the tokened proposals (answers to pending requests).
  if (caps.llm) {
    try {
      const res = await window.dunbar.infoTextbackSweep({ trigger, dismissed });
      if (res && res.ok && Array.isArray(res.proposals)) collected.push(...res.proposals);
    } catch {
      /* best-effort */
    }
  }

  // Label rows/toast with the friend's NAME (best-effort) before reconciling the surface.
  await enrichReviewProposalNames(collected);
  applyInfoReviewProposals(collected);
}

/** Paint the proposal list + summary and reveal the card. */
function renderInfoTextbackProposals(proposals) {
  if (!els.assistantTextbackList) return;
  els.assistantTextbackList.replaceChildren(...proposals.map(buildInfoTextbackItem));
  updateTextbackSummary();
  refreshTextbackCardVisibility();
}

/**
 * Build ONE proposal row: friend avatar + a human sentence ("<Name> texted back their address —
 * apply?") + ONLY the extracted value(s), with a one-tap Accept (default action for a high-confidence
 * single-field proposal) and a subtle Dismiss. The avatar reuses the Discover review card's avatar
 * (matched person's photo by personId, else an initials chip).
 */
function buildInfoTextbackItem(proposal) {
  const item = document.createElement('div');
  item.className = 'assistant-textback-item';
  const label = textbackDisplayName(proposal);
  const personId = (proposal && proposal.personId) || null;
  // Whoever forwarded the card, when that isn't the person it's about ('' for an ordinary self-share).
  // The spoken labels below have to make the same distinction the visible sentence does, or a screen
  // reader hears the misattribution the sighted row no longer shows.
  const sharer = window.DunbarInfoReview.sharerOf(proposal);
  const fromWhom = sharer && sharer !== label ? `${sharer}, for ${label}` : label;
  // Group the row's controls under an accessible name so assistive tech announces whose answer this is.
  item.setAttribute('role', 'group');
  item.setAttribute('aria-label', `Suggested update from ${fromWhom}`);

  // Reuse the Discover card avatar builder ({ personId } → photo data: URI, else initials chip).
  item.append(buildContactAvatar({ personId }, label));

  // The body is a "Review" target: clicking (or Enter/Space) opens the friend's detail card in the app
  // view (the per-field Accept/Reject surface). The Accept/Dismiss buttons are siblings, so they keep
  // their own one-tap behavior without triggering the row's open.
  const body = document.createElement('div');
  body.className = 'assistant-textback-body';
  if (personId) {
    body.classList.add('assistant-textback-body--clickable');
    body.setAttribute('role', 'button');
    body.setAttribute('tabindex', '0');
    body.setAttribute('aria-label', `Review ${textbackFieldsPhrase(proposal)} from ${fromWhom} on their card`);
    body.addEventListener('click', () => openPersonCardFromReview(personId));
    body.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openPersonCardFromReview(personId);
      }
    });
  }

  // "<Name> shared their address — review it.", or, for a card someone forwarded on another's behalf,
  // "<Sharer> shared <Subject>'s address — review it." The bolded lead is whoever did the sharing.
  const sentence = window.DunbarInfoReview.sharedUpdateSentence(proposal);
  const primary = document.createElement('p');
  primary.className = 'assistant-textback-primary';
  const name = document.createElement('span');
  name.className = 'assistant-textback-name';
  name.textContent = sentence.lead;
  primary.append(name, document.createTextNode(sentence.rest));
  body.append(primary);

  // ONLY the extracted value(s) — one labelled line per field. The raw reply text is never shown.
  for (const field of proposal.fields) {
    const value = formatInfoValue(field, proposal.answers);
    if (!value) continue;
    const line = document.createElement('p');
    line.className = 'assistant-textback-value';
    const pill = document.createElement('span');
    pill.className = 'assistant-textback-field';
    pill.textContent = INFO_FIELD_PILL[field] || field;
    line.append(pill, document.createTextNode(` ${value}`));
    body.append(line);
  }
  item.append(body);

  const actions = document.createElement('div');
  actions.className = 'assistant-textback-actions';
  const accept = button('Accept', 'primary', () => acceptInfoTextback(proposal, item));
  accept.setAttribute(
    'aria-label',
    `Accept the ${textbackFieldsPhrase(proposal)} ${sharer && sharer !== label ? `${sharer} shared for ${label}` : `${label} shared`}`,
  );
  actions.append(accept);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'assistant-textback-dismiss';
  dismiss.textContent = 'Dismiss';
  dismiss.setAttribute('aria-label', `Dismiss the suggested update from ${fromWhom}`);
  dismiss.addEventListener('click', () => dismissInfoTextback(proposal, item));
  actions.append(dismiss);
  item.append(actions);

  return item;
}

/** Remove one row; if it was the last, hide the card AND clear the persistent toast (auto-clear when
 *  all proposals are resolved), else refresh the summary count. */
function removeTextbackItem(itemEl) {
  if (itemEl && itemEl.isConnected) itemEl.remove();
  if (els.assistantTextbackList && !els.assistantTextbackList.children.length) {
    hideInfoTextback();
    dismissToast(REVIEW_TOAST_KEY);
    reviewToastSuppressedKey = '';
  } else {
    updateTextbackSummary();
  }
}

/**
 * Accept ONE proposal (the D3 one-tap accept): apply { token, personId, answers } through the SAME
 * repository seam as the website poll (info-textback-apply, which branches token → __dunbarApplyInfoAnswer
 * vs token-less → __dunbarApplyInfoAnswerToPerson), then drop the row and remember the value so a lagging
 * re-sweep can't resurface it. A failure surfaces a toast and keeps the row.
 */
async function acceptInfoTextback(proposal, itemEl) {
  let res = null;
  try {
    res = await window.dunbar.infoTextbackApply({
      token: proposal.token,
      personId: proposal.personId,
      answers: proposal.answers,
      // The handle the friend actually replied FROM, so main's closing acknowledgement lands in the
      // same thread as the exchange (and is tied to the matched reply, not to arbitrary contact info).
      replyHandle: (proposal.reply && proposal.reply.handle) || '',
    });
  } catch (err) {
    res = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  if (!res || res.ok === false) {
    showToast({
      kind: 'error',
      key: 'assistant',
      title: 'Couldn’t save',
      body: (res && res.error) || 'The answer didn’t save. Please try again.',
    });
    return;
  }
  rememberTextbackHandled(proposal);
  // The friend responded AND their details were saved → its `info_updated_at` stamp surfaces them in
  // the DB-backed "Recently updated" section (repainted on the main `info-update-applied` broadcast).
  removeTextbackItem(itemEl);
  showToast({
    key: 'assistant',
    title: 'Saved to Dunbar',
    body: `Saved ${textbackDisplayName(proposal)}’s ${textbackFieldsPhrase(proposal)} to Dunbar.`,
  });
}

/** Dismiss ONE proposal: remember the value (so it won't resurface) and drop the row. */
function dismissInfoTextback(proposal, itemEl) {
  rememberTextbackHandled(proposal);
  removeTextbackItem(itemEl);
}

/**
 * Handle the main→chrome `info-update-applied` broadcast: an info update was applied through main (a
 * review-row accept via `info-textback-apply`, a vCard photo auto-fill, or an undo/revert). That apply
 * stamped `people.info_updated_at`, so the friend now surfaces in the DB-backed "Recently updated"
 * section — repaint it (a no-op paint unless the Assistant view is on screen). Best-effort.
 */
function onInfoUpdateApplied(payload) {
  if (!payload) return;
  renderRecentlyUpdated();
}

// ── "Recently updated" (Assistant page): friends whose info was updated by a COMPLETED friend-update ──
// Distinct from the "updated friends" footer above (which mirrors accepted DESKTOP suggested-updates from
// durable chrome storage): this section reads the app DB mirror directly, so it captures EVERY completed
// friend-update — including the website-poll path (a friend fills the private link → the app's
// applyInfoRequestAnswer stamps `info_updated_at`) that never routes through the chrome accept flow. The
// pure recency window + cap + ordering live in window.DunbarRecentlyUpdated (renderer/recentlyUpdated.js).

// Per-item dismissals persist in the STABLE Electron chrome origin's localStorage (durable here, unlike
// the ephemeral app <webview>) — the SAME store + pattern the "Suggested updates" per-value dismissals
// (TEXTBACK_DISMISSED_KEY) use. The signature keys the person PLUS the exact update stamp
// (dismissalSignature = `personId:infoUpdatedAt`), so dismissing Jon's current update remembers ONLY
// this stamp: a LATER friend-update re-stamps info_request_answered_at → a new signature → the row
// re-surfaces. This is per-update acknowledgement, not a whole-section watermark, so newer updates are
// never hidden by an older dismissal.
const RECENTLY_UPDATED_DISMISSED_KEY = 'dunbar.recentlyUpdatedDismissed';

/** The set of acknowledged (dismissed) recently-updated signatures so a handled row never resurfaces. */
function loadRecentlyUpdatedDismissed() {
  try {
    const raw = window.localStorage.getItem(RECENTLY_UPDATED_DISMISSED_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

/** Persist the acknowledged signature set (best-effort). */
function saveRecentlyUpdatedDismissed(set) {
  try {
    window.localStorage.setItem(RECENTLY_UPDATED_DISMISSED_KEY, JSON.stringify([...set]));
  } catch {
    /* best-effort */
  }
}

/** Remember one recently-updated row as acknowledged (its person+stamp signature) so it stays dismissed
 *  across reloads until a NEWER update for that friend re-stamps info_updated_at → a new signature. */
function rememberRecentlyUpdatedDismissed(entry) {
  const set = loadRecentlyUpdatedDismissed();
  set.add(window.DunbarRecentlyUpdated.dismissalSignature(entry));
  saveRecentlyUpdatedDismissed(set);
}

// ── Assistant sidebar badge ──────────────────────────────────────────────────────────────────────
// The "Assistant" nav tab carries one red count = pending "Review what Dunbar found" findings +
// "Recently updated" rows + merge/update suggestions, so the user sees there's something to act on
// without opening the view. `assistantReviewCount` comes from the Discover job snapshot; the other two
// are set by renderRecentlyUpdated. All three must be primed WITHOUT opening the Assistant view — the
// progress subscription only emits while a job runs, so a finished run's pending findings would
// otherwise stay invisible until the first click (the badge read 3, then jumped to 5 on open).
let assistantReviewCount = 0;
let assistantRecentlyUpdatedCount = 0;
let assistantMergeSuggestionCount = 0;

/** Paint the Assistant nav-tab badge from the three sources' sum (capped "99+", hidden at 0). Mirrors
 *  the Today `today-badge` painter. Safe to call any time; no-op if the element isn't mounted. */
function paintAssistantBadge() {
  const raw = assistantReviewCount + assistantRecentlyUpdatedCount + assistantMergeSuggestionCount;
  const n = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  // Main adds this to the Today unread count for the combined Dock badge. Reported even when the
  // badge element isn't mounted yet, so the Dock is right from the first paint.
  try {
    window.dunbar.setAssistantBadgeCount(n);
  } catch {
    /* older shell without the bridge fn — sidebar badge still works */
  }
  const badge = document.getElementById('assistant-badge');
  if (!badge) return;
  if (n <= 0) {
    badge.hidden = true;
    badge.textContent = '';
    return;
  }
  badge.textContent = n > 99 ? '99+' : String(n);
  badge.hidden = false;
}

/**
 * Prime the pending-findings portion of the Assistant badge from the job snapshot, without painting
 * the Assistant view. The view-open path already rehydrates the full panel via `renderAssistantJob`;
 * this is the cheap read for when the user has never opened it.
 */
async function refreshAssistantReviewCount() {
  try {
    const snap = await window.dunbar.assistantJobState();
    assistantReviewCount = Number(snap && snap.reviewCount) || 0;
  } catch {
    assistantReviewCount = 0;
  }
  paintAssistantBadge();
}

// ── Merge/update SUGGESTION rows (a "New Friends" intake contact that duplicates an existing one) ────
const MERGE_SUGGESTIONS_DISMISSED_KEY = 'dunbar.mergeSuggestionsDismissed';

/** Stable per-suggestion dismissal key — the intake+match pair. */
function mergeSignature(entry) {
  return `${(entry && entry.intakeId) || ''}→${(entry && entry.matchId) || ''}`;
}

/** The set of dismissed merge-suggestion signatures so a declined match doesn't resurface. */
function loadMergeDismissed() {
  try {
    const raw = window.localStorage.getItem(MERGE_SUGGESTIONS_DISMISSED_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

/** Persist the dismissed merge-suggestion set (best-effort). */
function saveMergeDismissed(set) {
  try {
    window.localStorage.setItem(MERGE_SUGGESTIONS_DISMISSED_KEY, JSON.stringify([...set]));
  } catch {
    /* best-effort */
  }
}

/** Remember one merge suggestion as declined (its intake→match signature) so it stays hidden. */
function rememberMergeDismissed(entry) {
  const set = loadMergeDismissed();
  set.add(mergeSignature(entry));
  saveMergeDismissed(set);
}

/** Human label for the match reason chip. */
function mergeReasonLabel(entry) {
  const r = String((entry && entry.reason) || '').trim();
  return r || (entry && entry.confidence === 'low' ? 'Similar name' : 'Possible match');
}

/** Build ONE merge-suggestion row: intake avatar + "<New> may already be <Existing>" + a reason chip,
 *  with Merge (accept) and ✕ (dismiss) actions. Reuses the review row shell so it reads as one family
 *  with the recently-updated rows below it. */
function buildMergeSuggestionItem(entry) {
  const item = document.createElement('div');
  item.className = 'assistant-textback-item assistant-merge-suggestion-item';
  const intakeName = String((entry && entry.intakeName) || '').trim() || 'A new contact';
  const matchName = String((entry && entry.matchName) || '').trim() || 'an existing friend';
  item.setAttribute('role', 'group');
  item.setAttribute('aria-label', `${intakeName} may already be ${matchName} — ${mergeReasonLabel(entry)}`);
  item.append(
    buildContactAvatar({ personId: entry && entry.intakeId, photoUri: entry && entry.intakePhotoUri }, intakeName),
  );

  const body = document.createElement('div');
  body.className = 'assistant-textback-body assistant-textback-body--clickable';
  body.setAttribute('role', 'button');
  body.setAttribute('tabindex', '0');
  body.setAttribute('aria-label', `Open ${intakeName}’s card`);
  const openIntake = () => {
    if (entry && entry.intakeId) openPersonCardFromReview(entry.intakeId);
  };
  body.addEventListener('click', openIntake);
  body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openIntake();
    }
  });

  const primary = document.createElement('p');
  primary.className = 'assistant-textback-primary';
  const name = document.createElement('span');
  name.className = 'assistant-textback-name';
  name.textContent = intakeName;
  const matchEl = document.createElement('span');
  matchEl.className = 'assistant-textback-name';
  matchEl.textContent = matchName;
  primary.append(name, document.createTextNode(' may already be '), matchEl);
  body.append(primary);

  const meta = document.createElement('p');
  meta.className = 'assistant-textback-value assistant-merge-suggestion-reason';
  meta.textContent = mergeReasonLabel(entry);
  body.append(meta);
  item.append(body);

  // Merge (accept): fold the intake contact into the existing one. Sits BEFORE ✕ so the constructive
  // action reads first.
  const merge = button('Merge', 'ghost', (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    acceptMergeSuggestion(entry, item, merge);
  });
  merge.classList.add('assistant-merge-suggestion-accept');
  merge.setAttribute('aria-label', `Merge ${intakeName} into ${matchName}`);
  item.append(merge);

  // Dismiss ✕: decline the match so the row won't resurface (keeps them as separate contacts).
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'icon-btn assistant-recently-updated-dismiss';
  dismiss.setAttribute('aria-label', `Dismiss: keep ${intakeName} and ${matchName} separate`);
  dismiss.textContent = '✕';
  dismiss.addEventListener('click', (e) => {
    e.stopPropagation();
    rememberMergeDismissed(entry);
    item.remove();
    renderRecentlyUpdated();
  });
  item.append(dismiss);
  return item;
}

/** Accept a merge suggestion — merge the intake contact into the existing one via the write bridge
 *  ([matchId, intakeId] → mergeRank keeps the existing row). On success we retire the row, remember
 *  it, repaint the section + badge, and refresh the app view. On failure the row stays put with the
 *  button re-enabled.
 *
 *  The app view refresh is NOT optional. This used to assume "the app's reactive stores repaint the
 *  board on their own", which left the absorbed contact sitting in the New Friends circle until the
 *  user refreshed by hand — every other host-initiated write (import, device sync, deep-link
 *  suppression) calls reloadAppView() for exactly this reason, and merge was the lone exception. The
 *  merge does bump the guest's store from inside the write bridge, but that in-guest signal fires
 *  while the app <webview> is occluded behind the Assistant, so it cannot be relied on to have
 *  repainted the board by the time the user navigates back to it. */
async function acceptMergeSuggestion(entry, itemEl, buttonEl) {
  if (!window.dunbar || typeof window.dunbar.mergePeople !== 'function') return;
  if (buttonEl) {
    buttonEl.disabled = true;
    buttonEl.textContent = 'Merging…';
  }
  let ok = false;
  try {
    const res = await window.dunbar.mergePeople({ ids: [entry.matchId, entry.intakeId] });
    ok = Boolean(res && res.ok);
  } catch {
    ok = false;
  }
  if (!ok) {
    if (buttonEl) {
      buttonEl.disabled = false;
      buttonEl.textContent = 'Merge';
    }
    return;
  }
  rememberMergeDismissed(entry);
  if (itemEl && typeof itemEl.remove === 'function') itemEl.remove();
  try {
    showToast({
      key: 'merge',
      title: 'Merged',
      body: `${String(entry.intakeName || 'New contact')} merged into ${String(entry.matchName || 'existing friend')}.`,
    });
  } catch {
    /* toast is best-effort */
  }
  renderRecentlyUpdated();
  // Drop the absorbed contact out of New Friends (and out of search) for real.
  reloadAppView();
}

/** Build ONE recently-updated row: avatar + "<Name> updated their details." + a relative time. Reuses
 *  the review row shell (.assistant-textback-item family) so it reads as one family with the lists above.
 *  Clicking (or Enter/Space) opens that friend's card in the app view (openPersonCardFromReview). */
function buildRecentlyUpdatedItem(entry, now) {
  const RU = window.DunbarRecentlyUpdated;
  const item = document.createElement('div');
  item.className = 'assistant-textback-item assistant-recently-updated-item';
  const label = RU.displayName(entry);
  const personId = (entry && entry.personId) || null;
  // WHICH details the friend answered, worded by the review surface so this row and the "updated
  // friends" row above it describe the same update in the same words. Empty for rows answered before
  // the field was recorded, which is what keeps the old anonymous wording available as a fallback.
  const phrase = window.DunbarInfoReview.fieldsPhrase(entry);
  item.setAttribute('role', 'group');
  item.setAttribute('aria-label', RU.recentlyUpdatedLine(entry, phrase));
  item.append(buildContactAvatar({ personId, photoUri: entry && entry.photoUri }, label));

  const body = document.createElement('div');
  body.className = 'assistant-textback-body';
  if (personId) {
    body.classList.add('assistant-textback-body--clickable');
    body.setAttribute('role', 'button');
    body.setAttribute('tabindex', '0');
    body.setAttribute('aria-label', `Open ${label}’s card`);
    body.addEventListener('click', () => openPersonCardFromReview(personId));
    body.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openPersonCardFromReview(personId);
      }
    });
  }

  const primary = document.createElement('p');
  primary.className = 'assistant-textback-primary';
  const name = document.createElement('span');
  name.className = 'assistant-textback-name';
  name.textContent = label;
  primary.append(name, document.createTextNode(phrase ? ` updated their ${phrase}.` : ' updated their details.'));
  body.append(primary);

  const when = RU.formatUpdatedWhen(entry && entry.infoUpdatedAt, now);
  if (when) {
    const meta = document.createElement('p');
    meta.className = 'assistant-textback-value assistant-recently-updated-when';
    meta.textContent = when;
    body.append(meta);
  }
  item.append(body);

  // UNDO: present only when this update was applied AUTOMATICALLY (main sends `undo` with the ledger
  // signatures) and hasn't been reverted yet. Distinct from ✕ on purpose — dismiss hides a row, this puts
  // the stored values back. Sits BEFORE the ✕ so the destructive-but-recoverable action reads first.
  const undoEntries = Array.isArray(entry && entry.undo) ? entry.undo : [];
  if (undoEntries.length) {
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'assistant-recently-updated-undo';
    undo.textContent = 'Undo';
    undo.setAttribute('aria-label', `Undo the update to ${label}’s details`);
    undo.addEventListener('click', (e) => {
      e.stopPropagation();
      undoRecentlyUpdated(entry, item, undo);
    });
    item.append(undo);
  }

  // Dismiss ✕: acknowledge THIS update (person + stamp) so the row won't resurface on reload/re-render.
  // A later friend-update for the same person re-stamps info_updated_at → a new signature → it returns.
  // Mirrors the toast ✕ affordance (icon-btn, transparent), and stops propagation so it never doubles as
  // the row's "open card" click.
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'icon-btn assistant-recently-updated-dismiss';
  dismiss.setAttribute('aria-label', `Dismiss: ${RU.recentlyUpdatedLine(entry)}`);
  dismiss.textContent = '✕';
  dismiss.addEventListener('click', (e) => {
    e.stopPropagation();
    dismissRecentlyUpdated(entry, item);
  });
  item.append(dismiss);
  return item;
}

/** Revert an AUTO-applied update: put the stored fields back, then treat the row as handled (dismissed)
 *  so it leaves the list. The button is disabled for the duration so a double-click can't fire twice —
 *  main is idempotent per signature regardless, but the UI shouldn't invite it. On failure the row stays
 *  put with the button re-enabled, rather than claiming a revert that didn't happen. */
async function undoRecentlyUpdated(entry, itemEl, buttonEl) {
  if (!window.dunbar || typeof window.dunbar.undoAutoApplied !== 'function') return;
  const signatures = (Array.isArray(entry && entry.undo) ? entry.undo : []).map((u) => u && u.signature).filter(Boolean);
  if (!signatures.length) return;
  if (buttonEl) {
    buttonEl.disabled = true;
    buttonEl.textContent = 'Undoing…';
  }
  let ok = false;
  try {
    const res = await window.dunbar.undoAutoApplied({ personId: (entry && entry.personId) || '', signatures });
    ok = Boolean(res && res.ok);
  } catch {
    ok = false;
  }
  if (!ok) {
    if (buttonEl) {
      buttonEl.disabled = false;
      buttonEl.textContent = 'Undo';
    }
    return;
  }
  dismissRecentlyUpdated(entry, itemEl);
}

/** Acknowledge one recently-updated row: persist its signature, drop it optimistically for instant
 *  feedback, then reconcile the section (summary count + hide-when-empty) via a repaint. */
function dismissRecentlyUpdated(entry, itemEl) {
  rememberRecentlyUpdatedDismissed(entry);
  if (itemEl && typeof itemEl.remove === 'function') itemEl.remove();
  renderRecentlyUpdated();
}

/** Paint the Assistant "Possible duplicates" section (merge suggestions only). Hidden when there are
 *  none. Best-effort — a bridge miss leaves it hidden rather than surfacing an error.
 *
 *  "Recently updated" friends used to render here too, but that tier MOVED to the app's Inbox (Today)
 *  where it shows as a reminder row like birthdays (dunbar-app TodayStream `recentlyUpdated`). So this
 *  surface is now merge-only, the Assistant badge counts merges only, and the recently-updated fetch +
 *  row builders below are left dormant (never invoked). */
async function renderRecentlyUpdated() {
  const section = els.assistantRecentlyUpdated;
  const listEl = els.assistantRecentlyUpdatedList;
  if (!section || !listEl) return;
  let suggestions = [];
  try {
    if (window.dunbar && typeof window.dunbar.listMergeSuggestions === 'function') {
      const res = await window.dunbar.listMergeSuggestions();
      suggestions = (res && Array.isArray(res.suggestions)) ? res.suggestions : [];
    }
  } catch {
    suggestions = [];
  }
  const mergeDismissed = loadMergeDismissed();
  const merges = suggestions.filter(
    (s) => s && s.intakeId && s.matchId && !mergeDismissed.has(mergeSignature(s)),
  );

  // The Assistant nav-tab badge now counts merge suggestions only — recently-updated moved to the
  // Inbox. Clear the recently-updated contribution to 0 so a stale count never lingers on the badge.
  assistantRecentlyUpdatedCount = 0;
  assistantMergeSuggestionCount = merges.length;
  paintAssistantBadge();

  if (!merges.length) {
    section.hidden = true;
    listEl.replaceChildren();
    return;
  }
  section.hidden = false;
  listEl.replaceChildren(...merges.map((e) => buildMergeSuggestionItem(e)));
  if (els.assistantRecentlyUpdatedSummary) {
    els.assistantRecentlyUpdatedSummary.textContent =
      `${merges.length} possible ${merges.length === 1 ? 'match' : 'matches'} to review`;
  }
}

const IMPORT_TOAST_KEY = 'import';

// True while a LinkedIn import is actually running in main. Set by onImportFromMac around its LinkedIn
// step; read by renderImportToast so the toast's ✕ becomes a confirm-then-cancel affordance ONLY while
// there's a live import to abort (otherwise ✕ dismisses normally). See confirmCancelLinkedinImport.
let linkedinImportRunning = false;

/** Thousands-grouped integer for readout copy (e.g. 10001 → "10,001"). */
function fmtCount(n) {
  return Number(n || 0).toLocaleString();
}

// Update the import toast's LinkedIn sub-progress line + bar IN PLACE (mutate the existing nodes) so a
// rapid stream of progress ticks never tears down + re-creates the toast (which replays the enter
// animation → the visible flash the old renderImportToast-per-tick path caused). Returns false when
// the card has no sub-progress region yet (the first tick), so the caller creates it once via
// renderImportToast. Idempotent + cheap: safe to call on every tick.
function updateImportProgress(label, progress) {
  const existing = liveToasts.get(IMPORT_TOAST_KEY);
  if (!existing || !existing.el) return false;
  const track = existing.el.querySelector('.toast-progress-track');
  const fill = existing.el.querySelector('.toast-progress-fill');
  const labelEl = existing.el.querySelector('.toast-subprogress-label');
  if (!track || !fill || !labelEl) return false;
  applyProgressBar(track, fill, labelEl, progress, () => label);
  return true;
}

// The ✕-on-a-running-import handler: show a minimal inline confirm INSIDE the import toast ("Cancel
// LinkedIn import?" · Cancel / Confirm) rather than dismissing outright. Confirm calls main's cancel
// bridge (linkedinImportCancel), which flips the cooperative abort flag; the running import then
// resolves with { canceled:true } and onImportFromMac renders the terminal "canceled" state. Cancel
// just removes the confirm and leaves the import running. Matches the toast's existing styling.
function confirmCancelLinkedinImport() {
  const entry = liveToasts.get(IMPORT_TOAST_KEY);
  if (!entry || !entry.el) return;
  const content = entry.el.querySelector('.toast-content');
  if (!content || content.querySelector('.toast-confirm')) return; // already asking
  // Hold the (already persistent) card open while the user decides.
  pauseToastTimer(IMPORT_TOAST_KEY);

  const confirm = document.createElement('div');
  confirm.className = 'toast-confirm';
  const question = document.createElement('p');
  question.className = 'toast-confirm-question';
  question.textContent = 'Cancel LinkedIn import?';
  const actions = document.createElement('div');
  actions.className = 'toast-confirm-actions';

  const keep = button('Cancel', 'ghost', () => confirm.remove());
  const abort = button('Confirm', 'danger', () => {
    confirm.remove();
    if (typeof window.dunbar.linkedinImportCancel === 'function') {
      window.dunbar.linkedinImportCancel().catch(() => {});
    }
  });

  actions.append(keep, abort);
  confirm.append(question, actions);
  content.append(confirm);
  // Land focus on the safe (non-destructive) choice.
  keep.focus();
}

// Render the import progress/results in the SAME bottom-right toast the Assistant uses: one multi-line,
// themed card in the 'import' slot, updated as each source finishes (title = headline, `lines` = the
// per-source readout). While the run is in progress the card persists (dismissAfterMs:0); the terminal
// call passes done:true so it falls back to the normal auto-dismiss (success retires on its own, an
// error stays until dismissed). This replaces the old inline `#status` + `.counts` readout block.
//
// `subProgress` (optional) renders a determinate/indeterminate progress bar + label UNDER the readout
// lines, reusing the shared `.toast-progress` styling — used to show the LinkedIn import running below
// the Mac-source lines. Shape: `{ label, progress:{ percent?, indeterminate? } }` (null = no bar).
function renderImportToast(title, lines, { kind = 'success', done = false, subProgress = null } = {}) {
  showToast({
    key: IMPORT_TOAST_KEY,
    kind,
    title,
    details: lines.filter(Boolean),
    dismissAfterMs: done ? undefined : 0,
    subProgress,
    // While a LinkedIn import is live, the ✕ confirms-then-cancels the run instead of merely dismissing
    // the toast; once it's done (or none is running), ✕ falls back to the normal dismiss.
    onClose: linkedinImportRunning ? confirmCancelLinkedinImport : undefined,
    closeLabel: linkedinImportRunning ? 'Cancel LinkedIn import' : undefined,
  });
}

// Build the per-source count lines for a Mac import (DB + archive sources) plus its people/rows total.
// Returns strings so the caller can accumulate them into the shared import-readout toast.
function macCountLines(result) {
  const labelFor = (id) => (CATALOG.find((s) => s.id === id) || {}).label || id;
  const lines = [];
  for (const s of result.perSource) {
    if (s.fromArchive) {
      const note = s.format === 'html' ? ' (HTML export — JSON is more reliable)' : '';
      lines.push(`${labelFor(s.id)}: ${s.count} people from archive${note}`);
    } else if (s.available) {
      lines.push(`${labelFor(s.id)}: ${s.count} 1:1 handles`);
    } else {
      lines.push(`${labelFor(s.id)}: unavailable, skipped`);
    }
  }
  lines.push(`→ ${result.people} people (${result.rows} rows) from Mac sources.`);
  return lines;
}

// Show the scannable QR only. The QR image (result.qrDataUrl) still ENCODES the full
// `https://thedunbar.app/import?…&mode=syncdevices&token=…` universal link — we just don't print it.
function renderHandoff(result) {
  els.handoff.hidden = false;
  if (result.deepLink && result.qrDataUrl) {
    els.qr.src = result.qrDataUrl;
    els.qr.hidden = false;
    els.noLan.hidden = true;
  } else {
    // No LAN address: CSV still written, but nothing to scan.
    els.qr.hidden = true;
    els.noLan.hidden = false;
  }
}

// Build (or REUSE) the always-on phone-sync QR shown in the Connect sources overlay. main's
// `connect-sync-serve` is idempotent — the FIRST call starts a persistent, reusable LAN server + QR;
// later calls (each time the panel reopens) return the SAME token/QR from the still-live server, so the
// code never regenerates and stays scannable across many phone scans. Best-effort + self-contained: a
// failure shows an inline status, never blocks the rest of the panel. Permission-free (no TCC prompt).
async function ensureConnectSyncQr() {
  if (!els.connectSyncStatus) return;
  els.connectSyncStatus.textContent = 'Preparing this Mac’s data and building the phone code…';
  try {
    const result = await window.dunbar.connectSyncServe();
    els.connectHandoff.hidden = false;
    if (result.deepLink && result.qrDataUrl) {
      els.connectQr.src = result.qrDataUrl;
      els.connectQr.hidden = false;
      els.connectNoLan.hidden = true;
      els.connectSyncStatus.textContent =
        'Ready — scan the QR with your iPhone Camera. The code stays ready; scan it any time.';
    } else {
      els.connectQr.hidden = true;
      els.connectNoLan.hidden = false;
      els.connectSyncStatus.textContent = '';
    }
  } catch (err) {
    els.connectHandoff.hidden = true;
    els.connectSyncStatus.textContent = `Couldn’t build the phone code: ${err && err.message ? err.message : err}`;
  }
}

/** Hand CSV text to the embedded app's import bridge; resolves to its {added, updated} or null. */
function importCsvIntoApp(csv) {
  const csvLiteral = JSON.stringify(csv);
  return appWebview.executeJavaScript(
    `window.__dunbarImportCsv ? window.__dunbarImportCsv(${csvLiteral}) : null`,
  );
}

// PASTE-LINK direction (Flow D): hand the phone's pulled JSON snapshot to the embedded app's Sync
// devices bridge (__dunbarSyncDevices), which runs the SAME non-destructive union + CircleConflictResolver
// inside the app view and applies it to appdb. Resolves to the MergeStats (a plain object across the
// executeJavaScript boundary) or null if the bridge isn't installed yet.
function syncDevicesIntoApp(snapshotJson) {
  const jsonLiteral = JSON.stringify(snapshotJson);
  return appWebview.executeJavaScript(
    `window.__dunbarSyncDevices ? window.__dunbarSyncDevices(${jsonLiteral}) : null`,
  );
}

// Reverse "Sync devices" via a pasted link (the Mac has no camera): pull the phone's snapshot over
// Node (sync-devices-pull), apply the union into the app view (__dunbarSyncDevices), then serve this
// Mac's union and ask the phone to converge too (sync-devices-converge-peer) — leaving both devices
// equal. Surfaces success/error status + the converged people counts, and reloads the app view so the
// combined data shows.
async function onSyncPaste() {
  const link = els.syncPasteInput.value.trim();
  if (!link) {
    els.syncPasteStatus.textContent =
      'Paste the link your phone shows under Settings ▸ Pair devices.';
    return;
  }
  if (!appWebview || !appWebviewReady) {
    els.syncPasteStatus.textContent = 'The app view is still loading — try again in a moment.';
    return;
  }
  els.syncPasteSubmit.disabled = true;
  els.syncPasteStatus.textContent = 'Reading your phone’s data over Wi-Fi…';
  try {
    const { snapshotJson, peer } = await window.dunbar.syncDevicesPull({ link });
    const stats = await syncDevicesIntoApp(snapshotJson);
    if (!stats) {
      els.syncPasteStatus.textContent =
        'The app view pairing bridge wasn’t ready — try again in a moment.';
      return;
    }
    els.syncPasteStatus.textContent = 'Combining… bringing your phone to match.';
    // Return hop: serve this Mac's union and ask the phone to converge (best-effort — the phone can
    // also reopen its Sync devices screen to pull the union if this hop can't reach it).
    const converge = await window.dunbar.syncDevicesConvergePeer(peer);
    const people = stats.peopleMerged ?? '';
    const added = stats.peopleAdded ?? 0;
    if (converge && converge.ok) {
      els.syncPasteStatus.textContent = `Both devices combined ✓ — ${people} people, ${added} new. Refreshing…`;
    } else {
      els.syncPasteStatus.textContent = `Combined on this Mac ✓ — ${people} people, ${added} new. Reopen Pair devices on your phone to finish bringing it to match.`;
    }
    els.syncPasteInput.value = '';
    reloadAppView();
  } catch (err) {
    els.syncPasteStatus.textContent = `Couldn’t pair from that link: ${err && err.message ? err.message : err}`;
  } finally {
    els.syncPasteSubmit.disabled = false;
  }
}

// Reveal the post-import affordance once data has landed in Dunbar: the single "Continue" → Circles
// button, which sits BESIDE the Import button in the action row (so post-import that row reads
// [Import] [Continue]). The device-to-device sync QR is NO LONGER tied to import — it lives in the
// dedicated Sync devices overlay (auto-started on open), so Connect sources no longer builds a QR.
// Idempotent: re-imports just re-reveal an already-visible button.
function revealPostImport() {
  if (els.continueCircles) els.continueCircles.hidden = false;
}

// PRIMARY desktop action: read EVERY selected source in the card and import them together into THIS
// app's DB. DB + archive sources are read+merged by the host (import-from-mac) into one CSV; Contacts
// (AddressBook) and the picked Spreadsheet each produce their own CSV. Every CSV is fed to the embedded
// app via the SAME guest bridge (__dunbarImportCsv → importCsvText) and the {added, updated} counts are
// summed. The app view reloads once at the end so Circles/Today reflect the whole batch. No QR, no
// phone — the desktop reads the Mac directly.
async function onImportFromMac() {
  const enabled = selectedDbSources();
  const archives = selectedArchives();
  const wantContacts = isSourceChecked('contacts');
  const wantCalls = isSourceChecked('callhistory');
  const wantSpreadsheet = isSourceChecked('spreadsheet') && Boolean(pickedSpreadsheet);
  const wantEmail = isSourceChecked('email') && Boolean(stagedEmailCreds);
  const wantLinkedin = isSourceChecked('linkedin') && Boolean(pickedLinkedin);
  if (
    enabled.length === 0 &&
    archives.length === 0 &&
    !wantContacts &&
    !wantCalls &&
    !wantSpreadsheet &&
    !wantEmail &&
    !wantLinkedin
  ) {
    els.status.textContent = 'Select at least one source, connect email, pick an archive or choose a CSV.';
    return;
  }
  if (!appWebview || !appWebviewReady) {
    els.status.textContent = 'The app view is still loading — try again in a moment.';
    return;
  }
  els.importMac.disabled = true;
  // The readout now lives in the bottom-right (Assistant-style) toast, not the inline #status/.counts
  // block — clear the inline surfaces and drive a single multi-line toast that updates per source.
  els.status.textContent = '';
  els.counts.replaceChildren();
  const RUNNING_TITLE = 'Reading this Mac and importing into Dunbar…';
  const readout = [];
  renderImportToast(RUNNING_TITLE, readout);
  let added = 0;
  let updated = 0;
  let anyBridge = false;
  // Phone calls write touchpoints straight to appdb (no CSV/bridge, no people added) — track them
  // separately so a calls-only import still counts as "did something" and refreshes the app view.
  let anyTouchpoints = false;
  // Mac-sources people subtotal (from importFromMac). Kept so the completion readout can print a GRAND
  // total that folds LinkedIn-created contacts into it while still labelling the Mac subtotal.
  let macPeople = 0;
  // LinkedIn cancel state — set when the user confirms the toast's ✕ mid-import. The completion block
  // then renders a terminal "LinkedIn import canceled — {X} imported" toast instead of the usual ✓.
  let linkedinCanceled = false;
  let linkedinCanceledImported = 0;
  try {
    // 1. DB + archive sources — read + merged by the host into one CSV, then imported.
    if (enabled.length > 0 || archives.length > 0) {
      const result = await window.dunbar.importFromMac({ enabled, archives });
      macPeople = result.people || 0;
      readout.push(...macCountLines(result));
      renderImportToast(RUNNING_TITLE, readout);
      const imported = await importCsvIntoApp(result.csv);
      if (imported) {
        anyBridge = true;
        added += imported.added || 0;
        updated += imported.updated || 0;
      }
    }
    // 2. Contacts (AddressBook) — its own CSV via the same import bridge. FDA-gated, so an empty
    //    result almost always means FDA isn't granted.
    if (wantContacts) {
      const res = await window.dunbar.importContacts();
      if (res && res.count) {
        const imported = await importCsvIntoApp(res.csv);
        if (imported) {
          anyBridge = true;
          added += imported.added || 0;
          updated += imported.updated || 0;
        }
        readout.push(`Contacts: ${res.count} from your Mac’s address book`);
      } else {
        readout.push('Contacts: none found — grant Full Disk Access above, then relaunch');
      }
      renderImportToast(RUNNING_TITLE, readout);
    }
    // 2b. Phone calls — read straight in main and recorded as 'Called' touchpoints anchoring
    //     last-connected/cadence (same as a text). No CSV/bridge; calls only enrich existing people,
    //     never create one. FDA-gated, so an empty result usually means access isn't granted.
    if (wantCalls) {
      const res = await window.dunbar.importCallHistory();
      if (res && res.error) {
        readout.push(`Phone calls: couldn’t read — ${res.error}`);
      } else if (res && (res.calls || res.matchedHandles || res.interactionsAdded)) {
        if (res.interactionsAdded > 0) anyTouchpoints = true;
        readout.push(
          `Phone calls: ${fmtCount(res.matchedHandles || 0)} 1:1 handles · ${fmtCount(res.interactionsAdded || 0)} interactions`,
        );
      } else {
        readout.push('Phone calls: none matched your contacts — grant Full Disk Access above, then relaunch');
      }
      renderImportToast(RUNNING_TITLE, readout);
    }
    // 3. Spreadsheet — the CSV the user staged earlier via "Choose a CSV…".
    if (wantSpreadsheet) {
      const imported = await importCsvIntoApp(pickedSpreadsheet.csv);
      if (imported) {
        anyBridge = true;
        added += imported.added || 0;
        updated += imported.updated || 0;
      }
      readout.push('Spreadsheet: imported the chosen CSV');
      renderImportToast(RUNNING_TITLE, readout);
    }
    // 4. Email (IMAP, headers-only) — main connects with the staged session creds, aggregates
    //    correspondents, and returns CSV text for the same import bridge. Creds never persist.
    if (wantEmail) {
      const res = await window.dunbar.importEmail(stagedEmailCreds);
      if (res && res.error) {
        readout.push(`Email: couldn’t connect — ${res.error}`);
      } else if (res && res.count) {
        const imported = await importCsvIntoApp(res.csv);
        if (imported) {
          anyBridge = true;
          added += imported.added || 0;
          updated += imported.updated || 0;
        }
        readout.push(`Email: ${res.count} correspondents from your inbox + sent mail`);
      } else {
        readout.push('Email: no correspondents found in the lookback window');
      }
      renderImportToast(RUNNING_TITLE, readout);
    }
    // 5. LinkedIn — the staged export (.zip / Connections.csv). Unlike the CSV sources it writes
    //    THROUGH the app-view write bridge (connections → contacts, folding role/employer into tags)
    //    and straight to appdb (1:1 message history → interaction touchpoints) in main; created maps
    //    to "added", enriched (tagged) to "updated". Idempotent — a re-run of the same export is a
    //    no-op. Runs main's `linkedin-import` on the staged file (no dialog). While it runs, a live
    //    progress bar/line shows BELOW the Mac-source lines (main streams `linkedin-import-progress`).
    if (wantLinkedin) {
      // Connections are known from the staged pick up front; the message total lands on the first
      // messages-phase tick. Both refine as ticks arrive.
      let connTotal = (pickedLinkedin && pickedLinkedin.connections) || 0;
      let msgTotal = 0;
      const renderLinkedinProgress = (tick) => {
        const phase = tick && tick.phase === 'messages' ? 'messages' : 'connections';
        if (tick) {
          if (tick.phase === 'connections') connTotal = tick.total || connTotal;
          if (tick.phase === 'messages') msgTotal = tick.total || msgTotal;
        }
        const processed = tick ? tick.processed || 0 : 0;
        const total = tick ? tick.total || 0 : 0;
        const percent = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : null;
        const noun = phase === 'messages' ? 'messages' : 'connections';
        // The REAL imported count so far = created + enriched (from the runner's live tallies), NOT the
        // export total. A run REVIEWS every connection but only imports the subset that create/enrich —
        // "reviewing N / total … — X imported" (mirrors lib/linkedinImport.formatImportProgressLine).
        const importedSoFar = tick ? (tick.created || 0) + (tick.enriched || 0) : 0;
        const label = `LinkedIn: reviewing ${fmtCount(processed)} / ${fmtCount(total)} ${noun} — ${fmtCount(importedSoFar)} imported`;
        const progress = { percent, indeterminate: percent === null };
        // Mutate the existing toast in place on every tick so the card never remounts (no flash). Only
        // the first tick (no sub-progress region yet) falls back to a full render to create the bar.
        if (!updateImportProgress(label, progress)) {
          renderImportToast(RUNNING_TITLE, readout, { subProgress: { label, progress } });
        }
      };
      // Mark the import live so the toast's ✕ becomes confirm-then-cancel, then seed an indeterminate
      // bar immediately so LinkedIn is represented the moment its import starts.
      linkedinImportRunning = true;
      renderLinkedinProgress(null);
      const offLinkedinProgress =
        typeof window.dunbar.onLinkedinProgress === 'function'
          ? window.dunbar.onLinkedinProgress((tick) => renderLinkedinProgress(tick))
          : null;
      let res;
      try {
        res = await window.dunbar.linkedinImport();
      } finally {
        if (typeof offLinkedinProgress === 'function') offLinkedinProgress();
        // The run is over (completed or canceled) — the ✕ reverts to a normal dismiss.
        linkedinImportRunning = false;
      }
      if (res && res.error) {
        readout.push(`LinkedIn: couldn’t import — ${res.error}`);
      } else if (res && res.canceled) {
        // Canceled mid-run: already-imported people are intact. Fold the partial created/enriched into
        // the batch totals and record the terminal copy for the completion block below.
        const created = res.created || 0;
        const enriched = res.enriched || 0;
        linkedinCanceledImported = created + enriched;
        added += created;
        updated += enriched;
        if (created || enriched || res.interactionsAdded) anyBridge = true;
        linkedinCanceled = true;
        readout.push(`LinkedIn import canceled — ${fmtCount(linkedinCanceledImported)} imported`);
      } else if (res) {
        anyBridge = true;
        added += res.created || 0;
        updated += res.enriched || 0;
        // LinkedIn summary — surfaces created AND enriched (previously enriched was invisible) plus the
        // interaction count, in the shape the readout calls for. Shown even on an idempotent re-run
        // (created/enriched 0) so the export is always represented alongside the Mac sources.
        const created = res.created || 0;
        const enriched = res.enriched || 0;
        const interactions = res.interactionsAdded || 0;
        readout.push(
          `LinkedIn: ${fmtCount(res.connections || 0)} connections (${fmtCount(created)} created · ${fmtCount(enriched)} enriched) · ${fmtCount(interactions)} interactions`,
        );
        readout.push(
          `→ ${fmtCount(res.skippedConnections || 0)} skipped · ${fmtCount(res.messagesUnmatched || 0)} messages unmatched`,
        );
        // Fold LinkedIn creations into a GRAND people total so the tally reflects them too, while the
        // Mac subtotal ("→ … from Mac sources.") stays scoped to the Mac. Only shown when LinkedIn
        // actually created people this run.
        if (created > 0) {
          readout.push(
            `→ ${fmtCount(macPeople + created)} people total (${fmtCount(macPeople)} from Mac + ${fmtCount(created)} from LinkedIn).`,
          );
        }
      }
      renderImportToast(RUNNING_TITLE, readout);
    }

    if (!anyBridge && !anyTouchpoints) {
      renderImportToast('Read this Mac, but the app view import bridge wasn’t ready.', readout, {
        kind: 'error',
        done: true,
      });
    } else {
      // Data has now been imported into Dunbar → reveal the "Continue" → Circles button. Only reached
      // on a completed import (the catch below skips this). Device-to-device sync lives in its own
      // Sync devices overlay now, so no QR is built here.
      revealPostImport();
      if (linkedinCanceled) {
        // Terminal canceled state — dismissable (done:true). Refresh only if the partial run actually
        // landed people so the imported subset shows.
        renderImportToast(`LinkedIn import canceled — ${fmtCount(linkedinCanceledImported)} imported`, readout, {
          done: true,
        });
        if (added || updated || anyTouchpoints) reloadAppView();
      } else if (added || updated) {
        renderImportToast(`Imported ✓ — ${added} added, ${updated} updated. Refreshing…`, readout, {
          done: true,
        });
        reloadAppView();
      } else if (anyTouchpoints) {
        // Calls (and no new/updated people): last-connected was anchored, so refresh so it shows.
        renderImportToast('Imported ✓ — updated when you last connected. Refreshing…', readout, {
          done: true,
        });
        reloadAppView();
      } else {
        renderImportToast('Imported ✓ — no new people (already up to date).', readout, { done: true });
      }
    }
  } catch (err) {
    renderImportToast(`Import failed: ${err && err.message ? err.message : err}`, readout, {
      kind: 'error',
      done: true,
    });
  } finally {
    els.importMac.disabled = false;
  }
}

// PRIMARY (and now only) device-to-device action: "Sync devices" (non-destructive union). Serve THIS
// Mac's DB as the JSON snapshot (mode=syncdevices) and show a QR; the phone scans it and its /import
// screen pulls the snapshot, UNIONS it with the phone's DB (dedupe, keep-deleted-hidden, ask only on
// circle conflicts), and applies the result. The phone then converges this Mac back to the union
// automatically (see onSyncDevicesConverged). Nothing is deleted or duplicated on either side.
//
// There is NO "Sync devices" button: startSyncDevices() runs automatically when the dedicated Sync
// devices overlay opens (openSync). The QR is now the ALWAYS-ON, REUSABLE code (main's
// `sync-devices-serve` returns the same shared reusable server + persisted token as Connect-sources),
// so one code supports MANY phone scans/converges and survives closing + reopening the overlay.
// Session lifecycle:
//   - syncStarting  — a serve call is in flight (blocks concurrent double-starts within one open).
//   - syncSessionActive — the reusable QR has been rendered this session; reopening the overlay just
//     re-shows the already-rendered code (main is idempotent — it returns the same live server). The
//     flag is only reset on a failed converge so the retry can re-render; the reusable code itself
//     never expires per-scan.
let syncStarting = false;
let syncSessionActive = false;

async function startSyncDevices({ force = false } = {}) {
  // Double-start guard: don't spin up a second LAN server if one is already live or being started.
  // A forced call (explicit retry after an error) bypasses the "already active" short-circuit.
  if (syncStarting) return;
  if (syncSessionActive && !force) return;

  syncStarting = true;
  els.syncError.hidden = true;
  els.handoff.hidden = true;
  els.syncDevicesStatus.textContent = 'Preparing this Mac’s data and building the phone code…';
  try {
    const result = await window.dunbar.syncDevicesServe();
    renderHandoff(result);
    syncSessionActive = true;
    // On success the static body copy + the QR carry the description, so the status line stays blank
    // until a real status (e.g. "Both devices combined ✓ — N people here") replaces it. Only surface a
    // status when there's no LAN address to scan.
    els.syncDevicesStatus.textContent = result.deepLink
      ? ''
      : 'Prepared the data, but no Wi-Fi/LAN address was found — connect to Wi-Fi and try again.';
  } catch (err) {
    // Inline error state (with a Try again affordance) instead of a silently blank panel.
    syncSessionActive = false;
    els.handoff.hidden = true;
    els.syncErrorText.textContent = `Couldn’t start pairing this Mac: ${err && err.message ? err.message : err}`;
    els.syncError.hidden = false;
    els.syncDevicesStatus.textContent = '';
  } finally {
    syncStarting = false;
  }
}

// Legacy single-use handoff signal. The reusable Sync-devices QR no longer emits this (it never tears
// down on fetch/converge/timeout), so this now only fires for the single-use "Mirror to my phone"
// flow; for that flow it still reflects the outcome on the status line and clears the session flag.
// The reusable overlay QR's completion is reported via onSyncDevicesConverged (toast + reload) instead.
window.dunbar.onHandoffDone(({ reason }) => {
  syncSessionActive = false;
  if (reason === 'converged') {
    // Sync devices closed loop: `onSyncDevicesConverged` already raised the completion toast +
    // reloaded. Nothing to do here.
  } else if (reason === 'fetched') {
    els.syncDevicesStatus.textContent = 'Combined on your phone ✓.';
  } else if (reason === 'stopped') {
    // The overlay was closed (server torn down on purpose) — no user-facing message needed; the flag
    // reset above means the next open regenerates a fresh code.
  } else {
    els.syncDevicesStatus.textContent = 'Phone code timed out — reopen Pair devices to make a new one.';
  }
});

els.importMac.addEventListener('click', onImportFromMac);
// Delegated: any checkbox toggle in the card updates the "Import to Dunbar" enabled state, and we
// persist the user's manual selection for the probe-less rows (Contacts opt-in, Spreadsheet) so a
// focus re-probe (which rebuilds the rows) doesn't drop it.
els.sourceList.addEventListener('change', (e) => {
  const cb = e.target;
  if (cb && cb.dataset) {
    if (cb.dataset.sourceId === 'contacts') contactsSelected = cb.checked;
    if (cb.dataset.sourceId === 'spreadsheet') spreadsheetSelected = cb.checked;
    if (cb.dataset.sourceId === 'email') emailSelected = cb.checked;
  }
  setActionsEnabled();
});

// Email connect modal wiring: provider preset prefill, submit (stage creds), and cancel/close.
els.emailProvider.addEventListener('change', () => {
  applyEmailPreset();
  updateEmailAspHelp();
});
els.emailAspLink.addEventListener('click', () => {
  const help = EMAIL_ASP_HELP[els.emailProvider.value];
  if (help) window.dunbar.openExportUrl(help.linkKey);
});
els.emailForm.addEventListener('submit', onEmailSubmit);
els.emailCancel.addEventListener('click', closeEmailForm);
els.emailCancel2.addEventListener('click', closeEmailForm);
els.emailConnect.addEventListener('click', (e) => {
  // Click on the dimmed backdrop (outside the card) closes the modal.
  if (e.target === els.emailConnect) closeEmailForm();
});
// The QR now auto-starts on overlay open; the only manual trigger is retrying after a failed start.
els.syncRetry.addEventListener('click', () => startSyncDevices({ force: true }));

// Paste-link fallback (Flow D): submit on button click or Enter in the input.
els.syncPasteSubmit.addEventListener('click', onSyncPaste);
els.syncPasteInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    onSyncPaste();
  }
});

// Single app-wide "Grant Full Disk Access…" control for the local-import section. FDA is one
// process-level macOS permission, so we open the pane via any FDA-gated source; the window-focus
// re-probe flips the whole section to the green granted indicator once access is returned.
els.fdaGrant.addEventListener('click', () => onRequestSource('imessage'));

// CLOSED LOOP (scan direction): the Mac showed the QR, the phone merged, then called this Mac's
// /sync-converge; main pulled the phone's union and hydrated appdb. Reflect it + reload the app view so
// both devices now show the combined data — no manual "copy back" step needed.
//
// CHANNEL SPLIT (so the same news isn't told three times): the TOAST owns the completion message —
// what happened and, on failure, why. The overlays keep only what the toast can't carry: progress
// while a step is running, and the "Try again" control. main fires the native OS banner only when the
// window isn't in front (see syncNotify.shouldNotifyNatively), i.e. when the toast can't be seen.
// Throttled transfer progress from main while the Mac pulls the phone's DB — render the determinate
// bar in the always-visible progress toast. The completion handler below replaces it.
window.dunbar.onSyncProgress((progress) => {
  updateSyncProgress(progress);
});

window.dunbar.onSyncDevicesConverged((data) => {
  // The transfer is done (succeeded or failed) — the completion toast below replaces the progress
  // toast in the shared 'sync' slot.
  if (data && data.error) {
    syncSessionActive = false;
    // Plain-language, actionable reason (timeout / cut-off transfer / unreachable / expired) from main;
    // fall back to a generic line for older payloads that didn't carry `reason`/`message`.
    const reason =
      (data && data.reason) || 'bringing it back to this Mac failed — reopen Pair devices to retry.';
    showSyncToast((data && data.message) || { kind: 'error', title: 'Pairing didn’t finish', body: reason });
    // Overlay: the served QR died with the converge, so drop it and offer the retry the toast can't —
    // terse label only, since the toast is already explaining what went wrong.
    els.syncDevicesStatus.textContent = '';
    if (els.connectSyncStatus) els.connectSyncStatus.textContent = '';
    if (!els.syncOverlay.hidden) {
      els.handoff.hidden = true;
      els.syncErrorText.textContent = 'Pairing didn’t finish.';
      els.syncError.hidden = false;
    }
    return;
  }
  const counts = (data && data.counts) || {};
  // Prefer the composed message main built (headline + any extra summary lines); fall back to the
  // before→after summary, then the raw after-count, for payloads from an older main.
  const summary = (data && data.summary) || `${counts.people ?? ''} people here`;
  showSyncToast((data && data.message) || { kind: 'success', title: 'Paired with your phone', body: summary });
  // The overlays keep PROGRESS only — the counts live in the toast. Clear it once the reload has had
  // time to land so a stale "Refreshing…" doesn't sit there forever.
  const refreshing = 'Refreshing the app view…';
  els.syncDevicesStatus.textContent = refreshing;
  if (els.connectSyncStatus) els.connectSyncStatus.textContent = refreshing;
  setTimeout(() => {
    if (els.syncDevicesStatus.textContent === refreshing) els.syncDevicesStatus.textContent = '';
    if (els.connectSyncStatus && els.connectSyncStatus.textContent === refreshing) {
      els.connectSyncStatus.textContent = '';
    }
  }, 4000);
  reloadAppView();
  // A converge just changed the paired state — re-evaluate the bottom-of-rail CTA now instead of
  // waiting up to ~2s for the next poll (QR → "Share Dunbar"). No-op while a preview override is set.
  refreshRailPairing();
});

// Re-sync permissions when the user returns to the window — e.g. after granting Full Disk Access in
// System Settings and tabbing back. This ALWAYS runs the prompt-free FDA probe, which is exactly how
// "grant in Settings, return to the app" auto-unlocks with no click. It reads another app's data
// ONLY when FDA is confirmed granted (syncPermissionsPassively gates the source probe on that), so a
// plain focus of an ungranted app never fires the macOS "…access data from other apps" (TCC App
// Data) prompt. It never opens the FDA pane, so returning to the app can't trigger a settings-jump loop.
window.addEventListener('focus', () => {
  syncPermissionsPassively();
  // Re-probe the Assistant prereqs when returning to the app with its view open (mirrors the passive
  // FDA sync): granting Apple Intelligence / Full Disk Access in System Settings and tabbing back then
  // auto-unlocks the Discover button. Gated on the view being open so we don't spawn the helper on
  // every focus.
  if (els.assistantView && !els.assistantView.hidden) refreshAssistantPrereqs();
});

// Immediate paint from cached/default state (synchronous, no probe) so the section shows instantly.
// The passive FDA sync in initShell() then upgrades it: it runs the prompt-free FDA probe and, if
// Full Disk Access is already granted, auto-unlocks the sources — all without reading another app's
// data while FDA is absent, so no TCC "App Data" prompt fires on boot.
renderSectionFromCache();

// ── Unified shell: top-bar tab nav (drives the embedded app) + Connect & Sync overlay ─────────────
// The Electron top bar IS the app's primary nav. Clicking a top-bar icon posts a `dunbar:navigate`
// event into the <webview>, where the DesktopNavBridge inside dunbar-app calls expo-router. The
// webview publishes its current route on `window.__dunbarPathname`, which we poll to highlight the
// active tab. Connect & Sync opens as a dismissible overlay layered over the app view.
(function initShell() {
  const viewApp = document.getElementById('view-app');
  const navtabs = [...document.querySelectorAll('.navtab')];

  // Drive the embedded app's router across the process boundary.
  function navigateApp(route) {
    if (!appWebview || !appWebviewReady || !route) return;
    const js = `window.dispatchEvent(new CustomEvent('dunbar:navigate', { detail: ${JSON.stringify(route)} }));`;
    appWebview.executeJavaScript(js).catch(() => {});
  }

  // Hand keyboard/click focus to the app <webview> guest. A CHROME-driven navigation (a top-bar tab
  // click, a nudge deep link) leaves focus on the chrome element that triggered it, so the guest is
  // UNFOCUSED. Electron then spends the user's FIRST click inside the guest transferring focus to the
  // webview rather than landing on the clicked element — most visibly, clicking straight into the
  // Inbox message field does nothing until a second click. Focusing the guest here pre-empts that so
  // the first click lands on the field. Deferred a frame so it follows the route dispatch and any
  // Assistant-chrome teardown (which can briefly toggle the webview's visibility). Safe/no-op when the
  // webview isn't ready or is occluded (a hidden element can't take focus). Never throws.
  function focusAppWebview() {
    requestAnimationFrame(() => {
      if (!appWebview || !appWebviewReady) return;
      try {
        appWebview.focus();
      } catch {
        /* webview not focusable yet — the next click will still transfer focus */
      }
    });
  }
  // Expose to the module-scope review flow so a suggestion row can open the friend's card
  // (openPersonCardFromReview → /person/<id>) through the SAME dunbar:navigate bridge the tabs use.
  window.__dunbarNavigateApp = navigateApp;

  navtabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      // A left-nav click always dismisses any open overlay (Connections OR the Sync devices overlay)
      // so it can't stay layered on top / block interaction. The guest's open-request counters are
      // unchanged, so pollGuestState won't immediately reopen either.
      closeConnect();
      closeSync();
      // Assistant is a CHROME view, not an app route → open it instead of navigating the webview.
      if (tab.dataset.view === 'assistant') {
        openAssistant();
        return;
      }
      // Any app tab: light the clicked tab OPTIMISTICALLY (keyed to the webview route at click time)
      // so closeAssistant()'s re-light just below — and the ~700ms route poll — can't flash the
      // previously-active tab during the navigation's in-flight window. The poll clears this pick once
      // the webview's route actually moves. Then close the Assistant chrome view and drive the app.
      optimisticNavName = tab.dataset.name;
      optimisticNavFromPath = currentPath;
      closeAssistant();
      navigateApp(tab.dataset.route);
      // Restore guest focus so the first click in the newly-shown tab (e.g. the Inbox message field)
      // lands on the element instead of being spent focusing the webview. See focusAppWebview().
      focusAppWebview();
    });
  });

  // Daily-nudge deep link: main sends the route (e.g. `/(tabs)/today?focusPerson=<id>`) when a
  // notification is clicked. Dismiss any overlay/chrome view and drive the app view to it like a tab.
  window.dunbar.onNavigateAppView((route) => {
    closeConnect();
    closeSync();
    // Same optimistic highlight as a manual tab click so a nudge deep link lands on the destination
    // tab without flashing the tab we're leaving (null for non-tab routes → fall back to the poll).
    optimisticNavName = navNameForRoute(route);
    optimisticNavFromPath = currentPath;
    closeAssistant();
    navigateApp(route);
    // A nudge deep link is also chrome-driven → hand focus to the guest (see focusAppWebview()).
    focusAppWebview();
  });

  // Highlight the active tab from the webview's current route (group-stripped, e.g. "/circles") OR
  // from an open chrome view. A tab with `data-view` (the Assistant) lights when that chrome view is
  // open; the route-backed app tabs light by path, but only when NO chrome view is open (so opening
  // Assistant visibly takes over the selection). Caches the last path so closeAssistant can re-light
  // the right app tab without waiting for the next poll.
  function highlightActive(path) {
    if (typeof path === 'string') currentPath = path;
    // The active-tab decision (chrome view > optimistic click > polled route) is the pure, unit-tested
    // DunbarNavHighlight.isTabActive — see renderer/navHighlight.js.
    const state = { currentPath, openChromeView, optimisticName: optimisticNavName };
    navtabs.forEach((tab) => {
      tab.classList.toggle(
        'active',
        window.DunbarNavHighlight.isTabActive({ view: tab.dataset.view, name: tab.dataset.name }, state),
      );
    });
  }

  // Map a route we're navigating the app to (a tab click's data-route, or a deep-link route like
  // `/(tabs)/today?focusPerson=<id>`) to its app-tab `data-name`, so host-initiated navigations can
  // light the destination tab optimistically. Non-tab routes (e.g. `/person/<id>`) return null → no
  // optimistic pick, so the highlight falls back to the polled route.
  function navNameForRoute(route) {
    if (typeof route !== 'string') return null;
    const clean = route.split('?')[0].split('#')[0].replace(/\/+$/, '');
    const match = navtabs.find(
      (tab) => tab.dataset.name && window.DunbarNavHighlight.pathMatchesName(clean, tab.dataset.name),
    );
    return match ? match.dataset.name : null;
  }

  // Guest→host: the last Connect-Sync open-request counter we've acted on. The app (guest) bumps
  // `window.__dunbarConnectSyncRequests` from Settings ▸ Connect sources; when it climbs past this we
  // open the overlay. Reset to 0 on each (re)load so a fresh guest window (counter back at 0) still
  // triggers — see the dom-ready handler.
  let lastConnectReq = 0;
  // Guest→host: the last Sync-devices open-request counter we've acted on. The app (guest) bumps
  // `window.__dunbarSyncRequests` from Settings ▸ Your data ▸ Sync devices (web branch); when it climbs
  // past this we open the dedicated Sync overlay. Reset to 0 on each (re)load alongside lastConnectReq.
  let lastSyncReq = 0;
  // Which CHROME view (not an embedded app route) is currently open, if any. Today only 'assistant'.
  // While a chrome view is open the app tabs de-highlight and the chrome view's own navtab lights up.
  let openChromeView = null;
  // Fronted-from-Assistant state. When an Assistant surface opens an app SidePanel drawer — the
  // "Request information" card (/request-info) or a "Suggested updates" review row (/person/<id>) — we
  // keep the Assistant view OPEN and drive the embedded app to that route, then lift the app <webview>
  // above the Assistant overlay so the app's own drawer shows OVER the Assistant (see
  // openAssistantFrontedRoute). `assistantFrontActive` gates the dedicated watcher below;
  // `assistantFrontSeenOpen` flips true once we've observed the drawer actually mount, so the raise
  // happens only when the drawer is up and a dismiss (route leaving the fronted route) tears it back
  // down. `assistantFrontMatch(path)` tests whether the guest route is still the fronted drawer.
  let assistantFrontActive = false;
  let assistantFrontSeenOpen = false;
  let assistantFrontWatch = null;
  let assistantFrontMatch = null;
  // Pending "reveal after paint" timer for the prime-then-reveal person-overlay flow (see
  // openAssistantFrontedRoute). Cleared on teardown so a dismiss mid-prime can't reveal late.
  let assistantFrontRevealTimer = null;
  // True while the ACTIVE front is a primed /person-overlay (prime-then-reveal on open, hide-then-lower
  // on dismiss). /request-info fronts leave this false so they keep their unchanged lift-on-route-match
  // behavior. Reset by endAssistantFront.
  let assistantFrontPrimed = false;
  // True once a primed front has begun dismissing (app signalled via ipc-message 'overlay-dismissing'
  // or the polled __dunbarOverlayDismissing flag). Makes the hide-then-lower idempotent — the first
  // signal hides the webview (opacity:0) and any later signal is a no-op until the next front.
  let assistantFrontDismissing = false;
  // Fallback timer that completes the lower (endAssistantFront) after the immediate hide, so the webview
  // never stays stuck fronted-but-invisible if the route-leave poll misses the teardown.
  let assistantFrontDismissTimer = null;
  // Timestamp (ms) when the ACTIVE primed front was actually REVEALED (priming class dropped). Used to
  // ignore a SIGNAL-based dismiss (`overlay-dismissing` ipc / polled `__dunbarOverlayDismissing`) that
  // arrives within a short grace of the reveal — a stale/echoed signal from a just-dismissed prior
  // overlay, or a spurious beforeRemove during the open reconcile, would otherwise flash-then-vanish the
  // drawer we just opened. Reset on teardown. See renderer/assistantFront.js for the pure decision.
  let assistantFrontRevealedAt = 0;
  // How many /person-overlay screens the guest currently reports stacked (window.__dunbarOverlayDepth),
  // cached from the primed-front poll. The friend drawer can PUSH a second /person-overlay/<child> over
  // a parent (tapping a linked family member); dismissing the CHILD pops back to the still-transparent
  // PARENT overlay, so the front must stay armed. Depth ≥ 2 at a dismiss SIGNAL means "child pop → keep
  // fronted"; depth ≤ 1 means the last overlay is leaving → lower. The ipc fast-path reads this cache
  // (the child was opened well over a poll ago, so it reflects the stack at dismiss time). Defaults to 1
  // (single overlay) and resets to 1 on open/teardown. See renderer/assistantFront.js.
  let assistantFrontDepth = 1;
  // The app <webview>'s last-reported route (group-stripped), cached so closeAssistant can re-light
  // the correct app tab immediately without waiting for the next 700ms poll.
  let currentPath = '';
  // Optimistic nav-highlight target. A left-nav click (or a nudge deep link) lights its tab IMMEDIATELY
  // — before the webview's route, polled at 700ms and thus up to a poll behind, catches up. Without it
  // closeAssistant()'s re-light and the next poll both read the STALE cached route and flash the
  // PREVIOUSLY-active tab (the reported bug: Insights → Assistant → Settings briefly re-lighting
  // Insights). Holds the target tab's `data-name`; `optimisticNavFromPath` is the webview route at click
  // time, so the poll can tell "still catching up" (keep the optimistic pick) from "the webview moved"
  // (trust the route again). Null except during that catch-up window, so webview-INITIATED navigations
  // (in-app buttons, redirects) still light straight from the polled route.
  let optimisticNavName = null;
  let optimisticNavFromPath = '';
  // Guest→host: the last in-app theme preference we've pushed to main. The app view publishes its
  // `theme_pref` ('system' | 'light' | 'dark') on `window.__dunbarThemePref`; when it differs from
  // this we forward it so the native chrome flips via `nativeTheme.themeSource` (see main.js). Null
  // until the first non-empty read, and reset on each (re)load so a fresh guest re-announces.
  let lastThemePref = null;

  // Pin the chrome's color scheme on <html> from the app's in-app theme preference. main.js already
  // drives `nativeTheme.themeSource` (which themes the native frost/menus and the app <webview>), but
  // this window uses macOS vibrancy, where the RENDERER's `prefers-color-scheme` can lag
  // `nativeTheme.themeSource`. The translucent nav still looked right (it reveals the frost, which
  // tracks themeSource), but the OPAQUE chrome surfaces — the Connect/Sync overlays and toasts —
  // painted the stale-scheme tokens (e.g. a DARK Sync devices panel while the app was light). Setting
  // an explicit `data-theme` + `color-scheme` makes theme.generated.css resolve its `--c-*` tokens
  // deterministically from the preference, independent of the media query. 'system' still defers to
  // the OS via matchMedia (the only signal we have for it).
  const prefersDarkMql = window.matchMedia('(prefers-color-scheme: dark)');
  function resolveChromeScheme(pref) {
    if (pref === 'light' || pref === 'dark') return pref;
    return prefersDarkMql.matches ? 'dark' : 'light';
  }
  function applyChromeScheme(pref) {
    const scheme = resolveChromeScheme(pref);
    document.documentElement.dataset.theme = scheme;
    document.documentElement.style.colorScheme = scheme;
  }
  // Boot: follow the OS until the app view announces its preference (matches the pre-pin behavior,
  // but now explicit so the opaque surfaces never trust a stuck media query).
  applyChromeScheme(lastThemePref);
  // Keep a 'system' preference in step with live OS light/dark toggles.
  prefersDarkMql.addEventListener('change', () => applyChromeScheme(lastThemePref));

  // Single guest poll: read the current route (for top-bar highlight) AND both overlay open-requests
  // (Connect & Sync, Sync devices) AND the in-app theme preference in one round-trip. Opening either
  // overlay lives ONLY here (Settings-driven) and in no top-bar button.
  function pollGuestState() {
    if (!appWebview || !appWebviewReady) return;
    appWebview
      .executeJavaScript(
        '({ path: (window.__dunbarPathname || (location && location.pathname) || ""),' +
          ' connectReq: (window.__dunbarConnectSyncRequests || 0),' +
          ' syncReq: (window.__dunbarSyncRequests || 0),' +
          ' themePref: (window.__dunbarThemePref || "") })',
      )
      .then((state) => {
        if (!state) return;
        // Retire an optimistic nav pick once the webview's route has actually LEFT the pre-click path:
        // until then the polled route is still the previous tab (the lag we're papering over) and must
        // not override the optimistic highlight; after it moves, the poll confirms/corrects it.
        if (
          optimisticNavName &&
          window.DunbarNavHighlight.shouldClearOptimistic(state.path, optimisticNavFromPath)
        ) {
          optimisticNavName = null;
        }
        highlightActive(state.path);
        // Remember where the guest is so a reload can rebuild an open panel route's stack instead of
        // rebooting into a rootless modal (see `reloadAppView`).
        if (typeof state.path === 'string') lastGuestPath = state.path;
        // Follow the app's in-app theme: when the guest reports a (changed) preference, push it to main
        // so the chrome's prefers-color-scheme tokens flip to match. Empty means "not announced yet" —
        // leave the boot value (read from the DB in main) in place.
        if (typeof state.themePref === 'string' && state.themePref !== '' && state.themePref !== lastThemePref) {
          lastThemePref = state.themePref;
          // Pin the chrome renderer's scheme locally (survives the vibrancy prefers-color-scheme lag)…
          applyChromeScheme(state.themePref);
          // …and forward to main so the native frost/menus + the app <webview> flip too.
          if (window.dunbar && typeof window.dunbar.setChromeTheme === 'function') {
            window.dunbar.setChromeTheme(state.themePref);
          }
        }
        if (typeof state.syncReq === 'number' && state.syncReq > lastSyncReq) {
          lastSyncReq = state.syncReq;
          openSync();
        }
        if (typeof state.connectReq === 'number' && state.connectReq > lastConnectReq) {
          lastConnectReq = state.connectReq;
          // Gate the onboarding-only Back/Skip affordances by WHERE the open request came from. The
          // web app bumps the SAME `__dunbarConnectSyncRequests` counter for both the onboarding
          // handoff (connect-sources.tsx, first-run) and Settings ▸ Connect sources — there's no flag
          // on the bridge. But the two fire from different routes: the onboarding handoff fires while
          // the guest is on `/onboarding/connect-sources`, whereas Settings fires from `/settings`.
          // So we read the guest's current pathname (already fetched here for the tab highlight) and
          // treat an `/onboarding/` route as the onboarding entry. No dunbar-app change needed.
          const isOnboarding = typeof state.path === 'string' && state.path.includes('/onboarding/');
          openConnect(isOnboarding);
        }
      })
      .catch(() => {});
  }

  // ── Connections screen ──────────────────────────────────────────────────────────
  // The desktop connect SCREEN (full-window over the app view): import from THIS Mac
  // (Messages/WhatsApp/Instagram/Facebook + Full Disk Access) and the QR-scan "Sync devices" flow.
  // It is opened only from the app's Settings ▸ Connect sources via the
  // guest→host counter above — there is no top-bar button. Dismissible via the close button or Escape.
  const overlay = document.getElementById('connect-overlay');
  function openConnect(isOnboarding = false) {
    overlay.hidden = false;
    // Show Back + Skip ONLY during onboarding; hide them for the Settings entry. Set explicitly on
    // every open so a later Settings open always clears the affordances a prior onboarding open showed.
    if (els.onboardingBack) els.onboardingBack.hidden = !isOnboarding;
    if (els.skipOnboarding) els.skipOnboarding.hidden = !isOnboarding;
    // Passive permission sync on open: run the prompt-free FDA probe so a Full Disk Access grant
    // made since the last open auto-unlocks the rows with no click. It reads another app's data ONLY
    // when FDA is already granted (syncPermissionsPassively gates the source probe on that), so
    // merely viewing Connect & Sync without FDA never fires the macOS TCC "App Data" prompt.
    syncPermissionsPassively();
    // Build (or reuse) the always-on, reusable phone-sync QR in this panel. Idempotent + permission-
    // free: it starts/reuses a persistent LAN server that serves only THIS Mac's own Dunbar data, so
    // it never fires the macOS "App Data" TCC prompt and never regenerates the code between opens.
    ensureConnectSyncQr();
  }
  function closeConnect() {
    overlay.hidden = true;
  }
  // Closing the Connections overlay (the ✕ or Escape) during ONBOARDING must behave exactly like
  // "Skip for now" — NOT a bare hide. Onboarding hands off to this panel from the web `connect-sources`
  // first-run, which renders only a bare background placeholder behind the overlay (dunbar-app), so
  // merely hiding the overlay would strand the user on a BLANK screen (a dead end). Detect the
  // onboarding entry by the onboarding-only "Skip" affordance being visible and, in that case, drive
  // the app view to Circles just like Skip/Continue — completing onboarding (the `onboarding_complete`
  // flag is already persisted by the web handoff) so the user always lands back in the app. Opened from
  // Settings the Skip button is hidden, so this stays a plain close back to the prior app view.
  function closeConnectOrSkip() {
    const onboarding = Boolean(els.skipOnboarding) && !els.skipOnboarding.hidden;
    closeConnect();
    if (onboarding) navigateApp('/(tabs)/circles');
  }
  // Host-side hook so the DUNBAR_OVERLAY QA screenshot path (main.js) can open the overlay now that
  // there's no button to click. Not part of the normal UX — Settings ▸ Connect sources is the entry.
  window.__dunbarOpenConnect = openConnect;
  document.getElementById('close-connect').addEventListener('click', closeConnectOrSkip);

  // ── Sync devices overlay ──────────────────────────────────────────────────────────
  // A DEDICATED overlay (separate from Connect & Sync), opened from the app's Settings ▸ Your data ▸
  // Sync devices via the guest→host `__dunbarSyncRequests` counter. Opening AUTO-STARTS (or re-shows)
  // the ALWAYS-ON reusable QR; closing leaves that reusable server alive so the same code keeps working.
  const syncOverlay = els.syncOverlay;
  function openSync() {
    syncOverlay.hidden = false;
    // Clear any stale paste status from a previous session; the QR status/error are managed by
    // startSyncDevices() itself.
    els.syncPasteStatus.textContent = '';
    // Show the always-on reusable QR. Idempotent in main (returns the same shared server + token), and
    // the guards in startSyncDevices() avoid a redundant re-render when the code is already shown.
    startSyncDevices();
  }
  function closeSync() {
    syncOverlay.hidden = true;
    // Clean up only any lingering SINGLE-USE reverse-flow (paste-link) mirror server; the reusable
    // overlay QR is intentionally left alive so closing + reopening the overlay never invalidates a
    // previously-shown code. `sync-devices-stop` no longer touches the reusable server.
    window.dunbar.syncDevicesStop().catch(() => {});
  }
  // Host-side hook (QA parity with __dunbarOpenConnect): open the Sync overlay without the counter.
  window.__dunbarOpenSync = openSync;
  document.getElementById('close-sync').addEventListener('click', closeSync);

  // ── Assistant view ──────────────────────────────────────────────────────────────
  // A CHROME view (not an embedded app route) that reads as an in-app PAGE (like Circles/Settings),
  // opened from the left-nav Assistant tab. It is NOT a modal: no ✕, no scrim, no Escape-to-close and
  // no focus trap — you leave it by picking another nav item (which calls closeAssistant() then
  // navigateApp(...)). open/close just toggle the page's hidden attr, keep the navtab highlight in
  // sync, and (on open) re-probe the prerequisites so the Discover gate reflects reality.
  // Occlude the opaque app <webview> while the Assistant page is open so its frosted top bar/content
  // blur the window vibrancy (like every other tab + the rail) rather than the opaque guest page. The
  // assistant-fronted state re-reveals it (see styles.css) so the app drawer still paints on top.
  function setAppViewOccluded(occluded) {
    if (viewApp) viewApp.classList.toggle('occluded-by-chrome', occluded);
  }

  // ── Assistant screen-DWELL ────────────────────────────────────────────────────────
  // The Assistant is the one "main tab" that is NOT an app route, so the app view's own `screen_time`
  // series (dunbar-app `@/lib/analytics`) structurally can't see it. We time it HERE, in the chrome, and
  // forward it INTO the app view's one consent-gated PostHog pipeline through the same
  // `__dunbarCaptureEvent` hook the pairing funnel uses — so it lands as a `screen_time` row beside the
  // other tabs, inheriting is_desktop/platform. While the Assistant is open the app webview is occluded,
  // so we also PAUSE the underlying tab's clock (`__dunbarSetDwellActive(false)`); otherwise that tab
  // would keep counting the time actually spent in the Assistant. Mirrors the app view's rule: pause
  // while the window is hidden and after 60s idle, and drop a sub-second or >1h (missed-pause) session.
  const ASSISTANT_DWELL_IDLE_MS = 60_000;
  const ASSISTANT_DWELL_MAX_SECONDS = 60 * 60;
  let assistantDwellMs = 0;
  let assistantDwellSegStart = null; // ms timestamp while actively counting, else null
  let assistantDwellIdleTimer = null;
  function assistantDwellAccrue() {
    if (assistantDwellSegStart !== null) {
      assistantDwellMs += Math.max(0, Date.now() - assistantDwellSegStart);
      assistantDwellSegStart = null;
    }
  }
  function assistantDwellResume() {
    if (openChromeView === 'assistant' && assistantDwellSegStart === null && !document.hidden) {
      assistantDwellSegStart = Date.now();
    }
  }
  function assistantDwellArmIdle() {
    if (assistantDwellIdleTimer) clearTimeout(assistantDwellIdleTimer);
    assistantDwellIdleTimer = setTimeout(assistantDwellAccrue, ASSISTANT_DWELL_IDLE_MS);
  }
  function assistantDwellStart() {
    assistantDwellMs = 0;
    assistantDwellSegStart = Date.now();
    assistantDwellArmIdle();
  }
  function assistantDwellStop() {
    assistantDwellAccrue();
    if (assistantDwellIdleTimer) {
      clearTimeout(assistantDwellIdleTimer);
      assistantDwellIdleTimer = null;
    }
    const seconds = Math.round(assistantDwellMs / 1000);
    assistantDwellMs = 0;
    if (seconds >= 1 && seconds <= ASSISTANT_DWELL_MAX_SECONDS && appWebview && appWebviewReady) {
      const props = JSON.stringify({
        screen: '/assistant',
        $screen_name: 'Assistant',
        seconds,
        surface: 'assistant',
      });
      appWebview
        .executeJavaScript(
          `window.__dunbarCaptureEvent && window.__dunbarCaptureEvent('screen_time', ${props})`,
        )
        .catch(() => {});
    }
  }
  // Tell the app view to pause/resume the (occluded) tab's clock while the Assistant is fronted.
  function setAppDwellActive(active) {
    if (!appWebview || !appWebviewReady) return;
    appWebview
      .executeJavaScript(
        `window.__dunbarSetDwellActive && window.__dunbarSetDwellActive(${active ? 'true' : 'false'})`,
      )
      .catch(() => {});
  }
  // Activity + visibility drive the idle/hidden pauses, but only while the Assistant view is open.
  function assistantDwellOnActivity() {
    if (openChromeView !== 'assistant') return;
    assistantDwellResume();
    assistantDwellArmIdle();
  }
  for (const evt of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll']) {
    document.addEventListener(evt, assistantDwellOnActivity, { passive: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (openChromeView !== 'assistant') return;
    if (document.hidden) assistantDwellAccrue();
    else assistantDwellResume();
  });

  // ── Connect an AI client (MCP) panel ────────────────────────────────────────────────────────────
  // Populates the Assistant page's MCP section from main (window.dunbar.mcpGetInfo) and wires its two
  // consent toggles + the copy/reveal buttons. Listener wiring happens once (mcpPanelWired); the token
  // is held only in-memory here and shown masked until the user reveals it.
  let mcpPanelWired = false;
  let mcpTokenValue = '';
  function renderMcpInfo(info) {
    if (!info) return;
    const status = info.status || {};
    const enabledEl = document.getElementById('assistant-mcp-enabled');
    const writesEl = document.getElementById('assistant-mcp-writes');
    const statusText = document.getElementById('assistant-mcp-status-text');
    const urlEl = document.getElementById('assistant-mcp-url');
    const tokenEl = document.getElementById('assistant-mcp-token');
    const revealBtn = document.getElementById('assistant-mcp-token-reveal');
    const cursorEl = document.getElementById('assistant-mcp-cursor');
    const claudeEl = document.getElementById('assistant-mcp-claude');
    const body = document.getElementById('assistant-mcp-body');
    if (enabledEl) enabledEl.checked = Boolean(info.enabled);
    if (writesEl) {
      writesEl.checked = Boolean(info.writesEnabled);
      writesEl.disabled = !info.enabled; // writes are moot while the server is off
    }
    if (body) body.classList.toggle('is-disabled', !info.enabled);
    mcpTokenValue = status.token || '';
    if (urlEl) urlEl.textContent = status.url || (info.enabled ? '(starting…)' : '(server off)');
    if (tokenEl) {
      tokenEl.dataset.revealed = '0';
      tokenEl.textContent = mcpTokenValue ? '••••••••••••••••' : '(server off)';
    }
    if (revealBtn) revealBtn.textContent = 'Reveal';
    if (cursorEl) cursorEl.textContent = (info.configs && info.configs.cursor) || '';
    if (claudeEl) claudeEl.textContent = (info.configs && info.configs.claude) || '';
    if (statusText) {
      statusText.textContent = info.enabled
        ? info.writesEnabled
          ? 'On — AI clients can read, update, and message your connections.'
          : 'On — AI clients can read your connections (updates & messaging off).'
        : 'Off — no AI client can connect.';
    }
    // Show/hide (and lazily load) the "send circle emails from" picker — relevant only when the card is
    // open and writes are on.
    maybeLoadMcpMailFrom();
  }
  function wireMcpPanel() {
    const enabledEl = document.getElementById('assistant-mcp-enabled');
    const writesEl = document.getElementById('assistant-mcp-writes');
    if (enabledEl) {
      enabledEl.addEventListener('change', async () => {
        try {
          renderMcpInfo(await window.dunbar.mcpSetEnabled(enabledEl.checked));
        } catch (_e) {
          refreshMcpPanel();
        }
      });
    }
    if (writesEl) {
      writesEl.addEventListener('change', async () => {
        try {
          renderMcpInfo(await window.dunbar.mcpSetWritesEnabled(writesEl.checked));
        } catch (_e) {
          refreshMcpPanel();
        }
      });
    }
    const tokenEl = document.getElementById('assistant-mcp-token');
    const reveal = document.getElementById('assistant-mcp-token-reveal');
    if (reveal && tokenEl) {
      reveal.addEventListener('click', () => {
        if (!mcpTokenValue) return;
        const shown = tokenEl.dataset.revealed === '1';
        tokenEl.dataset.revealed = shown ? '0' : '1';
        tokenEl.textContent = shown ? '••••••••••••••••' : mcpTokenValue;
        reveal.textContent = shown ? 'Reveal' : 'Hide';
      });
    }
    const copySpecs = [
      ['assistant-mcp-url-copy', () => document.getElementById('assistant-mcp-url').textContent],
      ['assistant-mcp-token-copy', () => mcpTokenValue],
      ['assistant-mcp-cursor-copy', () => document.getElementById('assistant-mcp-cursor').textContent],
      ['assistant-mcp-claude-copy', () => document.getElementById('assistant-mcp-claude').textContent],
    ];
    for (const [id, getText] of copySpecs) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.addEventListener('click', async () => {
        const text = getText() || '';
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
        } catch (_e) {
          return;
        }
        const prev = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => {
          btn.textContent = prev;
        }, 1200);
      });
    }

    // The three large brand buttons (Claude / OpenAI / Grok). Each copies the config its client needs:
    // Claude + OpenAI use the stdio Claude-Desktop config, Grok (HTTP) uses the Cursor/HTTP config.
    // These carry an SVG logo + a name span, so feedback flips the NAME span (not the button's
    // textContent, which would wipe the logo) to "Copied ✓" briefly.
    const clientSpecs = [
      ['assistant-mcp-connect-claude', 'assistant-mcp-claude'],
      ['assistant-mcp-connect-openai', 'assistant-mcp-claude'],
      ['assistant-mcp-connect-grok', 'assistant-mcp-cursor'],
    ];
    for (const [id, srcId] of clientSpecs) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.addEventListener('click', async () => {
        // Clicking any brand logo also EXPANDS the Connect card, so the endpoint/token/config it just
        // copied (and the connect steps) are revealed rather than staying folded behind the heading.
        setAssistantMcpOpen(true);
        const srcEl = document.getElementById(srcId);
        const text = (srcEl && srcEl.textContent) || '';
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
        } catch (_e) {
          return;
        }
        const nameEl = btn.querySelector('.assistant-mcp-client-name');
        const prev = nameEl ? nameEl.textContent : '';
        // Confirm the copy with a toast ("<Client> agent install instructions copied") plus a brief
        // inline flip of the name span, so the feedback is visible whether the user's eye is on the
        // button or elsewhere on screen.
        const client = (prev && prev.trim()) || 'Agent';
        showToast({
          kind: 'success',
          key: 'mcp-client-copy',
          title: `${client} agent install instructions copied`,
          body: 'Paste it into the client to finish connecting Dunbar.',
        });
        if (!nameEl) return;
        nameEl.textContent = 'Copied ✓';
        btn.classList.add('is-copied');
        setTimeout(() => {
          nameEl.textContent = prev;
          btn.classList.remove('is-copied');
        }, 1300);
      });
    }
  }
  async function refreshMcpPanel() {
    if (!document.getElementById('assistant-mcp')) return;
    if (!mcpPanelWired) {
      mcpPanelWired = true;
      wireMcpPanel();
    }
    try {
      renderMcpInfo(await window.dunbar.mcpGetInfo());
    } catch (_e) {
      /* leave the panel as-is on a transient IPC error */
    }
  }

  // ── Ask Dunbar (agent chat) panel ───────────────────────────────────────────────────────────────
  // The in-app assistant chat. Sends a message via window.dunbar.agentChatSend (a tool-calling loop in
  // main), streams a live "thinking/looking up…" trace via onAgentChatEvent, renders the final answer,
  // and surfaces a confirmation card for any write (add/update friend) which resolves via
  // agentChatResolveWrite. Local model preferred; a cloud model needs the one-time egress consent.
  let chatPanelWired = false;
  let chatConversationId = null;
  let chatBusy = false;
  let chatCloudOk = false;
  let chatEventUnsub = null;
  let chatTraceEl = null; // the transient "thinking/tool" trace bubble for the in-flight turn

  function chatLogEl() {
    return document.getElementById('assistant-chat-log');
  }

  function appendChatBubble(role, text, opts = {}) {
    const log = chatLogEl();
    if (!log) return null;
    const row = document.createElement('div');
    row.className = `chat-msg chat-msg--${role === 'assistant' ? 'assistant' : 'user'}`;
    if (opts.kind) row.dataset.kind = opts.kind;
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    bubble.textContent = text == null ? '' : String(text);
    row.appendChild(bubble);
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
    return { row, bubble };
  }

  function renderChatHistory(convo) {
    const log = chatLogEl();
    if (!log) return;
    chatTraceEl = null;
    log.textContent = '';
    const msgs = (convo && convo.messages) || [];
    if (msgs.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'chat-empty';
      empty.textContent = 'Ask a question to get started.';
      log.appendChild(empty);
      return;
    }
    for (const m of msgs) {
      appendChatBubble(m.role === 'assistant' ? 'assistant' : 'user', m.content, { kind: m.meta && m.meta.kind });
    }
  }

  function setChatTrace(text) {
    const log = chatLogEl();
    if (!log) return;
    if (!chatTraceEl) {
      const row = document.createElement('div');
      row.className = 'chat-msg chat-msg--assistant chat-trace';
      const bubble = document.createElement('div');
      bubble.className = 'chat-bubble chat-bubble--trace';
      row.appendChild(bubble);
      log.appendChild(row);
      chatTraceEl = { row, bubble };
    }
    chatTraceEl.bubble.textContent = text;
    log.scrollTop = log.scrollHeight;
  }

  function clearChatTrace() {
    if (chatTraceEl && chatTraceEl.row && chatTraceEl.row.parentNode) {
      chatTraceEl.row.parentNode.removeChild(chatTraceEl.row);
    }
    chatTraceEl = null;
  }

  function renderWriteProposal(proposal) {
    const log = chatLogEl();
    if (!log || !proposal) return;
    const row = document.createElement('div');
    row.className = 'chat-msg chat-msg--assistant chat-proposal';
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble chat-bubble--proposal';
    const p = document.createElement('p');
    p.className = 'chat-proposal-text';
    p.textContent = proposal.summary || 'Apply this change?';
    bubble.appendChild(p);
    const actions = document.createElement('div');
    actions.className = 'chat-proposal-actions';
    const yes = document.createElement('button');
    yes.className = 'btn small primary';
    yes.type = 'button';
    yes.textContent = proposal.op === 'create' ? 'Add friend' : 'Apply update';
    const no = document.createElement('button');
    no.className = 'btn small secondary';
    no.type = 'button';
    no.textContent = 'Not now';
    actions.appendChild(yes);
    actions.appendChild(no);
    bubble.appendChild(actions);
    row.appendChild(bubble);
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;

    const resolve = async (decision) => {
      yes.disabled = true;
      no.disabled = true;
      row.classList.add('is-resolved');
      p.textContent = `${proposal.summary || 'Change'} — ${decision === 'confirm' ? 'applying…' : 'skipped.'}`;
      chatBusy = true;
      if (decision === 'confirm') setChatTrace('Applying the change…');
      try {
        const res = await window.dunbar.agentChatResolveWrite({ conversationId: chatConversationId, decision });
        handleChatResult(res);
      } catch (_e) {
        clearChatTrace();
        appendChatBubble('assistant', 'Something went wrong applying that change.');
      } finally {
        chatBusy = false;
      }
    };
    yes.addEventListener('click', () => resolve('confirm'));
    no.addEventListener('click', () => resolve('reject'));
  }

  function handleChatResult(res) {
    clearChatTrace();
    if (!res) return;
    if (res.status === 'final') {
      appendChatBubble('assistant', res.message || '');
    } else if (res.status === 'proposal') {
      renderWriteProposal(res.proposal);
    } else if (res.status === 'needs-consent') {
      showChatConsent(true);
    } else if (res.status === 'error') {
      appendChatBubble('assistant', res.error ? `Sorry — ${res.error}` : 'Sorry, something went wrong.');
    }
  }

  function labelForChatEvent(e) {
    switch (e.type) {
      case 'thinking':
        return 'Thinking…';
      case 'tool':
        return e.label ? `${e.label}…` : 'Looking things up…';
      case 'writing':
        return 'Applying the change…';
      default:
        return null; // tool-result / write-result keep the prior label
    }
  }

  function ensureChatEventSub() {
    if (chatEventUnsub || !window.dunbar.onAgentChatEvent) return;
    chatEventUnsub = window.dunbar.onAgentChatEvent((data) => {
      if (!data || data.conversationId !== chatConversationId) return;
      // final / error / proposal are handled by the awaited invoke result (avoids double-render).
      if (data.type === 'final' || data.type === 'error' || data.type === 'proposal') return;
      const label = labelForChatEvent(data);
      if (label) setChatTrace(label);
    });
  }

  function showChatConsent(show) {
    const consent = document.getElementById('assistant-chat-consent');
    if (consent) consent.hidden = !show;
  }

  async function sendChat(text) {
    if (chatBusy) return;
    const trimmed = String(text || '').trim();
    if (!trimmed) return;
    chatBusy = true;
    const log = chatLogEl();
    const empty = log && log.querySelector('.chat-empty');
    if (empty) empty.remove();
    appendChatBubble('user', trimmed);
    ensureChatEventSub();
    setChatTrace('Thinking…');
    try {
      const res = await window.dunbar.agentChatSend({ conversationId: chatConversationId, text: trimmed, cloudOk: chatCloudOk });
      if (res && res.conversationId) chatConversationId = res.conversationId;
      handleChatResult(res);
    } catch (_e) {
      clearChatTrace();
      appendChatBubble('assistant', 'Sorry, something went wrong.');
    } finally {
      chatBusy = false;
    }
  }

  function wireChatPanel() {
    const form = document.getElementById('assistant-chat-form');
    const input = document.getElementById('assistant-chat-input');
    const newBtn = document.getElementById('assistant-chat-new');
    const consentBtn = document.getElementById('assistant-chat-consent-btn');
    if (form && input) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = input.value;
        input.value = '';
        input.style.height = 'auto';
        sendChat(text);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (typeof form.requestSubmit === 'function') form.requestSubmit();
          else sendChat(input.value), (input.value = '');
        }
      });
      input.addEventListener('input', () => {
        input.style.height = 'auto';
        input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
      });
    }
    if (newBtn) {
      newBtn.addEventListener('click', async () => {
        try {
          const convo = await window.dunbar.agentChatNew();
          chatConversationId = (convo && convo.id) || null;
        } catch (_e) {
          chatConversationId = null;
        }
        clearChatTrace();
        renderChatHistory(null);
        if (input) input.focus();
      });
    }
    // Quick-action pills beside the input: the two Assistant capabilities (Search = Discover, Request =
    // the request-info drawer). Search mirrors Discover's gate (FDA + selected model, and not already
    // running) via the module-level assistantSearchGate*; when blocked it surfaces the reason as a toast
    // instead of silently doing nothing. (The old description cards are gone, so this is the sole entry.)
    const searchPill = document.getElementById('assistant-chat-tool-search');
    const requestPill = document.getElementById('assistant-chat-tool-request');
    if (searchPill) {
      searchPill.addEventListener('click', () => {
        if (!assistantSearchGateEnabled) {
          showToast({ key: 'assistant', title: 'Set up Assistant Search', body: assistantSearchGateReason });
          return;
        }
        startAssistantDiscover();
      });
    }
    if (requestPill) {
      requestPill.addEventListener('click', () => {
        openAssistantRequestInfo();
      });
    }
    if (consentBtn) {
      consentBtn.addEventListener('click', async () => {
        try {
          await window.dunbar.agentChatSetCloudOk(true);
        } catch (_e) {
          /* still let the user proceed this session */
        }
        chatCloudOk = true;
        showChatConsent(false);
        await refreshChatPanel();
      });
    }
  }

  async function refreshChatPanel() {
    if (!document.getElementById('assistant-chat')) return;
    if (!chatPanelWired) {
      chatPanelWired = true;
      wireChatPanel();
    }
    const modelEl = document.getElementById('assistant-chat-model');
    const unavailable = document.getElementById('assistant-chat-unavailable');
    const form = document.getElementById('assistant-chat-form');

    let caps;
    try {
      caps = await window.dunbar.agentChatCapabilities();
    } catch (_e) {
      caps = { available: false, reason: 'error', detail: 'Chat is unavailable right now.' };
    }

    showChatConsent(false);
    if (unavailable) unavailable.hidden = true;
    if (form) form.hidden = false;

    if (caps.available) {
      if (modelEl) modelEl.textContent = caps.cloud ? `Cloud · ${caps.providerId}` : `Local · ${caps.providerId}`;
    } else if (caps.reason === 'needs-consent') {
      showChatConsent(true);
      if (modelEl) modelEl.textContent = '';
    } else {
      if (modelEl) modelEl.textContent = '';
      if (unavailable) {
        unavailable.hidden = false;
        unavailable.textContent = caps.detail || 'Add a local model or an API key to chat.';
      }
      if (form) form.hidden = true;
    }

    try {
      if (!chatConversationId) {
        const list = await window.dunbar.agentChatList();
        if (list && list.length) chatConversationId = list[0].id;
      }
      const convo = chatConversationId ? await window.dunbar.agentChatGet(chatConversationId) : null;
      renderChatHistory(convo);
    } catch (_e) {
      renderChatHistory(null);
    }
  }

  function openAssistant() {
    if (!els.assistantView) return;
    els.assistantView.hidden = false;
    setAppViewOccluded(true);
    openChromeView = 'assistant';
    // Opening the Assistant chrome view takes over the selection, so drop any pending optimistic app-tab
    // pick (e.g. a rapid app-tab click immediately followed by Assistant) — the chrome view owns it now.
    optimisticNavName = null;
    highlightActive();
    // Restore the persisted accordion state (memory across navigation + restart): default EXPANDED on
    // first run (no stored value) so setup is visible, otherwise honor the user's last choice — e.g. it
    // stays collapsed after pressing Discover until the user re-expands via the gear.
    const storedOpen = storedAssistantSettingsOpen();
    setAssistantSettingsOpen(storedOpen === null ? true : storedOpen);
    // Probe Apple Intelligence + Full Disk Access and toggle Discover accordingly.
    refreshAssistantPrereqs();
    // Rehydrate any in-flight/completed Discover job so leaving the view and returning shows live
    // progress or the ready review list (the job lives in main and survives view switches).
    ensureAssistantProgressSub();
    window.dunbar.assistantJobState().then(renderAssistantJob).catch(() => {});
    // Surface any texted-back answers on the SAME view-open cadence as the prereq re-probe (no new
    // timer). It self-gates on Path-2 capabilities.
    runInfoTextbackSweep('assistant-open');
    // Paint the "Recently updated" section — friends whose info_updated_at was stamped by a completed
    // friend-update — read fresh from the app DB mirror so it reflects the live DB every open.
    renderRecentlyUpdated();
    // Populate the "Connect an AI client (MCP)" section (endpoint/token/config + consent toggles).
    refreshMcpPanel();
    // Restore the MCP card's disclosure state: MINIMIZED by default (null → collapsed); only an explicit
    // stored `true` opens it. The user's toggle persists across navigation + restart.
    setAssistantMcpOpen(storedAssistantMcpOpen() === true);
    // Populate the "Ask Dunbar" chat (capabilities + most-recent conversation).
    refreshChatPanel();
    // Screen-dwell: pause the now-occluded app tab's clock and start timing the Assistant.
    setAppDwellActive(false);
    assistantDwellStart();
  }
  function closeAssistant() {
    if (!els.assistantView) return;
    // Any exit from the Assistant page (a nav-tab click, a nudge deep link) also ends an in-flight
    // fronted presentation (/request-info OR /person-overlay/<id>): stop the watcher and drop the webview
    // back beneath the page so we never leave the app view lifted with no Assistant behind it.
    endAssistantFront();
    els.assistantView.hidden = true;
    setAppViewOccluded(false);
    if (openChromeView === 'assistant') openChromeView = null;
    // Screen-dwell: emit the Assistant's time-on-tab, then resume the app view's underlying tab clock.
    assistantDwellStop();
    setAppDwellActive(true);
    // Re-light the app tab for the current route now that the chrome view is gone.
    highlightActive(currentPath);
  }
  // Host-side hook (QA parity with __dunbarOpenConnect/__dunbarOpenSync).
  window.__dunbarOpenAssistant = openAssistant;
  // Host-side hook so external flows (or QA) can dismiss the Assistant chrome view. Also the FALLBACK
  // path for the suggested-update review rows: when the transparent drawer-only overlay can't be fronted
  // (webview not ready), openPersonCardFromReview closes the Assistant and navigates to the friend card.
  window.__dunbarCloseAssistant = closeAssistant;

  // Load + persist the selector scaffolding once (provider / review mode / scan scope).
  initAssistantSelectors();

  // Assistant settings: the compact gear control (⚙ "Assistant settings", above the chat) folds the
  // reqs + fields body away. This user toggle is the ONLY thing that collapses/expands it. Open state
  // is driven off the body's `hidden` attr so aria-expanded + the chevron stay in lockstep.
  if (els.assistantSettingsToggle) {
    els.assistantSettingsToggle.addEventListener('click', () => {
      const isOpen = els.assistantSettingsBody ? !els.assistantSettingsBody.hidden : true;
      setAssistantSettingsOpen(!isOpen);
    });
  }

  // Connect an AI client (MCP) card: the heading button folds the whole card away (minimized by default).
  if (els.assistantMcpToggle) {
    els.assistantMcpToggle.addEventListener('click', () => {
      const isOpen = els.assistantMcpCollapse ? !els.assistantMcpCollapse.hidden : false;
      setAssistantMcpOpen(!isOpen);
    });
  }

  // Record info updates applied through main (the review-row accept AND the vCard photo auto-fill) into
  // the same "updated friends" store, so accepts that DON'T originate from the chrome row still appear.
  // De-duped against the row's optimistic record. Subscribed once; the store is durable regardless of
  // which view is open.
  if (window.dunbar && typeof window.dunbar.onInfoUpdateApplied === 'function') {
    window.dunbar.onInfoUpdateApplied((payload) => {
      onInfoUpdateApplied(payload);
    });
  }

  // Discover (WS-E): start the background scan/extract/guard job in main and show progress + review.
  // Disabled until both prereqs are met (refreshAssistantPrereqs toggles it) and while a job runs.
  if (els.assistantDiscover) {
    els.assistantDiscover.addEventListener('click', () => {
      startAssistantDiscover();
    });
  }
  // Cancel an in-flight scan; the job returns to idle (collapsing the results panel), so acknowledge
  // the cancel with a calm toast rather than leaving the user wondering what happened.
  if (els.assistantCancelScan) {
    els.assistantCancelScan.addEventListener('click', () => {
      window.dunbar.assistantCancelDiscover().catch(() => {});
      showToast({ key: 'assistant', title: 'Scan cancelled', body: 'You can run Discover again any time.' });
    });
  }
  // Start over / error "Start over" both clear staged results (+ the userData checkpoint) → idle.
  const clearAssistantScan = async () => {
    try {
      await window.dunbar.assistantClearDiscover();
      renderAssistantJob(await window.dunbar.assistantJobState());
    } catch {
      /* ignore */
    }
  };
  if (els.assistantClearScan) els.assistantClearScan.addEventListener('click', clearAssistantScan);
  if (els.assistantErrorClear) els.assistantErrorClear.addEventListener('click', clearAssistantScan);
  // The review-panel header X dismisses the review the same way "Start over" does: clear → idle →
  // the results panel collapses out of view.
  if (els.assistantReviewDismiss) els.assistantReviewDismiss.addEventListener('click', clearAssistantScan);
  // Subscribe to background job progress so the view updates live even while it's open.
  ensureAssistantProgressSub();

  // Prime the Assistant nav-tab badge at boot and keep it fresh on window focus, so ALL THREE counts
  // are live even when the Assistant view has never been opened (e.g. a new intake contact auto-filed
  // while the user was on Today, or a Discover run that finished earlier and left findings waiting).
  // Best-effort and cheap; the progress subscription keeps findings current once a run is under way.
  renderRecentlyUpdated();
  refreshAssistantReviewCount();
  window.addEventListener('focus', () => {
    renderRecentlyUpdated();
    refreshAssistantReviewCount();
  });

  // Fronted-from-Assistant presentation (WS-F + "Suggested updates" review rows) → reuse an app
  // SidePanel route UNCHANGED (/request-info OR /person/<id>), but present it OVER the Assistant view
  // instead of dropping the user onto the underlying tab (e.g. the circles board / Where). The app
  // <webview> sits beneath the Assistant overlay, so navigating it alone would hide the drawer behind
  // the chrome panel; and a <webview> can't paint above sibling chrome DOM. So we keep the Assistant
  // view OPEN (it stays the active/return context) and lift the webview above the overlay ONLY once
  // the drawer has actually mounted — then the drawer paints over the Assistant, and dismissing it
  // (scrim / ✕ / Escape / Done → router.back()) drops the webview back beneath the overlay, revealing
  // the Assistant view again rather than the underlying tab.
  function stopAssistantFrontWatch() {
    if (assistantFrontWatch) {
      clearInterval(assistantFrontWatch);
      assistantFrontWatch = null;
    }
    if (assistantFrontRevealTimer) {
      clearTimeout(assistantFrontRevealTimer);
      assistantFrontRevealTimer = null;
    }
    if (assistantFrontDismissTimer) {
      clearTimeout(assistantFrontDismissTimer);
      assistantFrontDismissTimer = null;
    }
  }
  // Tear down a fronted presentation: stop the watcher, clear state, and lower the webview. Safe to
  // call when nothing is active (idempotent) — closeAssistant() calls it unconditionally. Also drops
  // the transient priming class so a torn-down prime never leaves the webview stuck invisible.
  function endAssistantFront() {
    stopAssistantFrontWatch();
    assistantFrontActive = false;
    assistantFrontSeenOpen = false;
    assistantFrontMatch = null;
    assistantFrontPrimed = false;
    assistantFrontDismissing = false;
    assistantFrontRevealedAt = 0;
    assistantFrontDepth = 1;
    if (viewApp) viewApp.classList.remove('assistant-fronted', 'assistant-front-priming');
  }
  // Hide-then-lower teardown for a primed /person-overlay front, driven by the app's EARLY dismiss
  // signal (the ipc-message 'overlay-dismissing' from beforeRemove, or the polled
  // __dunbarOverlayDismissing flag) — which fires BEFORE the back navigation repaints the underlying
  // tab (Circles) inside the still-fronted webview. Ordering matters and is guaranteed here:
  //   1. HIDE NOW — add `assistant-front-priming` (opacity:0) so the webview goes invisible instantly;
  //      the Assistant behind shows through and any imminent Circles repaint is never seen. (opacity:0
  //      still composites, so this is a clean instant hide with no transition.)
  //   2. LOWER NEXT TICK — endAssistantFront removes `assistant-fronted` (→ occluded/visibility:hidden),
  //      clears the priming class + timers, and resets state, so the webview ends fully lowered, opaque
  //      and ready for its next normal use.
  // Only acts for an active, primed front and is idempotent (first signal wins). Inert for /request-info
  // (never primed) so that flow is completely unchanged. A hard fallback also lowers via the deferred
  // timer even if this is somehow re-entered, so the webview never stays stuck invisible.
  //
  // `reason` distinguishes a SIGNAL-based dismiss ('signal': the guest's `overlay-dismissing` ipc or its
  // polled `__dunbarOverlayDismissing` flag) from a ROUTE-LEAVE ('route-left'). The pure helper
  // (renderer/assistantFront.js) decides whether to actually lower:
  //   - route-left → always lower (the guest genuinely left the /person-overlay family);
  //   - a signal within the post-reveal grace → ignore (spurious stale/echoed signal — the flash-then-
  //     vanish guard from before);
  //   - a signal while ≥ 2 overlays are stacked → ignore (a stacked CHILD pop returns to a parent overlay
  //     that must stay fronted; the guest animates child→parent inside the still-lifted webview);
  //   - otherwise (the last overlay is leaving) → lower with the anti-flash hide.
  function beginPrimedFrontDismiss(reason) {
    if (!assistantFrontActive || !assistantFrontPrimed || assistantFrontDismissing) return;
    const action =
      window.DunbarAssistantFront &&
      typeof window.DunbarAssistantFront.primedFrontDismissAction === 'function'
        ? window.DunbarAssistantFront.primedFrontDismissAction({
            reason,
            overlayDepth: assistantFrontDepth,
            revealedAt: assistantFrontRevealedAt,
            now: Date.now(),
          })
        : 'lower';
    if (action !== 'lower') return;
    assistantFrontDismissing = true;
    // A late reveal must not un-hide us mid-dismiss.
    if (assistantFrontRevealTimer) {
      clearTimeout(assistantFrontRevealTimer);
      assistantFrontRevealTimer = null;
    }
    if (viewApp) viewApp.classList.add('assistant-front-priming'); // HIDE (opacity:0) before Circles paints
    // LOWER on the next macrotask so the opacity:0 hide is in effect first, then occlude/reset.
    if (assistantFrontDismissTimer) clearTimeout(assistantFrontDismissTimer);
    assistantFrontDismissTimer = setTimeout(endAssistantFront, 0);
  }
  // Generalized fronting driver: navigate the embedded app to `route` and, once its drawer is mounted
  // (guest route satisfies `matchFn`), lift the webview above the Assistant overlay. Leaves the
  // Assistant view open (do NOT closeAssistant) so it stays the active context and the Assistant navtab
  // stays lit. A dismiss (route no longer matches, after we've seen it open) tears the fronting down.
  //
  // `options.readyCheck` (optional) is an async predicate queried on the guest: when provided, the lift
  // is armed once `matchFn(path)` passes AND EITHER `readyCheck()` resolves true OR a short safety budget
  // (FRONT_READY_TIMEOUT_MS) has elapsed since the route first matched — the timeout GUARANTEES the
  // drawer always appears even if the signal never arrives (correctness first).
  //
  // `options.prime` (optional) enables PRIME-THEN-REVEAL for the transparent drawer-only /person-overlay.
  // The occluded webview (`visibility:hidden`) can't PAINT while hidden, so simply un-hiding it shows the
  // compositor's last frame (the prior tab, Circles) for a frame before it repaints — the flash. Instead
  // we first lift it ON TOP but INVISIBLE via `assistant-front-priming` (opacity:0, which still composites
  // so the guest actually paints the transparent overlay), wait for a real paint (guest double rAF — now
  // safe, the guest is paintable at opacity:0), THEN drop the priming class so the first VISIBLE frame is
  // the already-painted overlay, never Circles. A reveal timeout (FRONT_REVEAL_TIMEOUT_MS from route
  // match) guarantees we always reveal. Flows without options (e.g. /request-info) lift on the route match
  // exactly as before — no behavior change.
  const FRONT_READY_TIMEOUT_MS = 400;
  const FRONT_REVEAL_TIMEOUT_MS = 600;
  function openAssistantFrontedRoute(route, matchFn, options) {
    if (!appWebview || !appWebviewReady) return;
    const readyCheck = options && options.readyCheck;
    const prime = !!(options && options.prime);
    assistantFrontActive = true;
    assistantFrontSeenOpen = false;
    assistantFrontMatch = matchFn;
    assistantFrontPrimed = prime;
    assistantFrontDismissing = false;
    assistantFrontDepth = 1;
    navigateApp(route);
    // Confirm the guest has PAINTED the (opacity:0) primed overlay via a double rAF, then reveal by
    // dropping the priming class. Hard-capped so we always reveal even if the paint signal never lands.
    const revealAfterPaint = (matchedAt) => {
      const reveal = () => {
        if (assistantFrontRevealTimer) {
          clearTimeout(assistantFrontRevealTimer);
          assistantFrontRevealTimer = null;
        }
        if (assistantFrontActive && viewApp) viewApp.classList.remove('assistant-front-priming');
        // Mark the reveal so a spurious dismiss signal in the next few hundred ms is ignored (a genuine
        // user dismiss always lands well after the drawer has animated in). See beginPrimedFrontDismiss.
        assistantFrontRevealedAt = Date.now();
      };
      const budgetLeft = Math.max(0, FRONT_REVEAL_TIMEOUT_MS - (Date.now() - matchedAt));
      assistantFrontRevealTimer = setTimeout(reveal, budgetLeft);
      if (!appWebview || !appWebviewReady) {
        reveal();
        return;
      }
      // executeJavaScript resolves with the awaited value of a returned Promise, so this settles only
      // after two animation frames have actually fired in the guest (i.e. it painted at opacity:0).
      appWebview
        .executeJavaScript(
          'new Promise(function(res){requestAnimationFrame(function(){requestAnimationFrame(function(){res(true);});});})',
        )
        .then(() => reveal())
        .catch(() => reveal());
    };
    // Poll the guest route faster than the 700ms shell poll so the raise (on mount) and the reveal
    // (on dismiss) feel immediate rather than laggy. The webview publishes its route on
    // `window.__dunbarPathname`, exactly like pollGuestState reads for the tab highlight.
    stopAssistantFrontWatch();
    let matchedAt = 0; // set when the route first matches, so the readiness budget is measured from there
    // Primed (/person-overlay) fronts ALSO read the early dismiss flag the app sets in `beforeRemove`
    // (window.__dunbarOverlayDismissing) so the poll can hide-then-lower even if the immediate
    // ipc-message bridge is missed — a POLLED fallback for the event-based fast path. /request-info
    // keeps the byte-for-byte path-only query (no behavior change).
    const guestQuery = prime
      ? 'JSON.stringify({p:(window.__dunbarPathname||(location&&location.pathname)||""),d:(window.__dunbarOverlayDismissing===true),depth:(typeof window.__dunbarOverlayDepth==="number"?window.__dunbarOverlayDepth:1)})'
      : '(window.__dunbarPathname || (location && location.pathname) || "")';
    assistantFrontWatch = setInterval(() => {
      if (!assistantFrontActive || !appWebview || !appWebviewReady) return;
      appWebview
        .executeJavaScript(guestQuery)
        .then(async (raw) => {
          if (!assistantFrontActive) return;
          let path = '';
          let dismissing = false;
          if (prime) {
            try {
              const parsed = JSON.parse(raw);
              path = typeof parsed.p === 'string' ? parsed.p : '';
              dismissing = parsed.d === true;
              // Cache the guest's stacked-overlay depth so both this polled path AND the immediate
              // ipc fast-path can tell a stacked child-pop (depth ≥ 2, keep fronted) from the last
              // overlay leaving (depth ≤ 1, lower). See beginPrimedFrontDismiss / assistantFront.js.
              if (typeof parsed.depth === 'number' && parsed.depth >= 0) {
                assistantFrontDepth = parsed.depth;
              }
            } catch {
              path = '';
            }
          } else {
            path = typeof raw === 'string' ? raw : '';
          }
          // Primed dismiss (polled fallback): the app flagged the drawer as dismissing before the
          // route change lands — hide-then-lower now so no Circles frame flashes over the Assistant.
          // beginPrimedFrontDismiss consults the cached depth so a stacked child-pop is NOT lowered.
          if (prime && assistantFrontSeenOpen && dismissing) {
            beginPrimedFrontDismiss('signal');
            return;
          }
          const onRoute = typeof path === 'string' && typeof assistantFrontMatch === 'function' && assistantFrontMatch(path);
          if (onRoute) {
            // Drawer is mounted → lift the webview above the Assistant overlay so it shows over it.
            if (!assistantFrontSeenOpen) {
              if (!matchedAt) matchedAt = Date.now();
              // Gate the lift on the optional readiness handshake so the webview stays occluded
              // (occluded-by-chrome hides it) until the guest reports it committed the transparent
              // overlay. A failing/throwing query just means "not ready yet". CRITICAL: the webview
              // is occluded (visibility:hidden) until we lift, so the guest can't PAINT while we wait
              // — the readiness signal must be commit-based, not paint/rAF-based (which Chromium
              // throttles while hidden). As a hard safety net, once the budget elapses we lift anyway
              // (falls back to the pre-handshake route-match behavior) so the drawer ALWAYS appears.
              if (typeof readyCheck === 'function') {
                let ready = false;
                try {
                  ready = await readyCheck();
                } catch {
                  ready = false;
                }
                // Re-check state after the await: a dismiss or a concurrent tick may have raced ahead.
                if (!assistantFrontActive || assistantFrontSeenOpen) return;
                const timedOut = Date.now() - matchedAt >= FRONT_READY_TIMEOUT_MS;
                if (!ready && !timedOut) return;
              }
              assistantFrontSeenOpen = true;
              if (viewApp) {
                if (prime) {
                  // Lift ON TOP but INVISIBLE (opacity:0 still composites → guest paints), then reveal
                  // after a confirmed paint so no stale Circles frame is ever shown.
                  viewApp.classList.add('assistant-fronted', 'assistant-front-priming');
                  revealAfterPaint(matchedAt || Date.now());
                } else {
                  viewApp.classList.add('assistant-fronted');
                }
              }
            }
            return;
          }
          // Route left the fronted drawer — but only treat it as a dismiss AFTER we've seen the drawer
          // open, so an early tick that races ahead of the navigation doesn't tear down instantly. For a
          // primed front the route change means Circles may already be repainting, so hide-then-lower
          // (idempotent) rather than a plain lower, to cover the case where both the ipc-message and the
          // dismissing flag were missed.
          if (assistantFrontSeenOpen) {
            if (prime) beginPrimedFrontDismiss('route-left');
            else endAssistantFront();
          }
        })
        .catch(() => {});
    }, 120);
  }
  // Assistant Request card: present the request-info assistant as a DRAWER-ONLY overlay OVER the
  // Assistant — the SAME flash-free treatment as the person overlay. Fronts the app's dedicated
  // `/request-info-overlay` route (a TRANSPARENT presentation of the exact same request-info form) so
  // the webview composites transparently and the Assistant shows THROUGH the drawer's scrim. This is
  // DISTINCT from the plain `/request-info` route the app opens IN-APP (friend card CTA), which stays
  // OPAQUE with its tab behind it — only this overlay route is transparent + primed. Uses the same
  // prime-then-reveal (open) + readiness gate + early-dismiss (hide-then-lower) machinery as
  // frontPersonOverlay via `prime: true` + `readyCheck`.
  function openAssistantRequestInfo() {
    openAssistantFrontedRoute(
      '/request-info-overlay',
      (path) => path.includes('/request-info-overlay'),
      {
        readyCheck: () => appWebview.executeJavaScript('(window.__dunbarOverlayReady === true)'),
        prime: true,
      },
    );
  }
  // "Suggested updates" review rows: present the friend detail as a DRAWER-ONLY overlay OVER the
  // Assistant. Fronts the app's dedicated `/person-overlay/<id>` route — which renders ONLY the friend
  // drawer + scrim on a TRANSPARENT page — so the webview composites transparently and the Assistant
  // chrome shows THROUGH the drawer's dim scrim (rather than the underlying tab). Dismissing lowers the
  // webview and reveals the Assistant again, exactly like the request-info flow. Returns true once the
  // front is armed (webview ready) so the module-scope caller (openPersonCardFromReview) knows the
  // overlay path was taken; a falsy return lets it fall back to close-Assistant + navigate /person/<id>.
  function frontPersonOverlay(personId) {
    if (!personId || !appWebview || !appWebviewReady) return false;
    openAssistantFrontedRoute(
      `/person-overlay/${encodeURIComponent(personId)}`,
      (path) => path.includes('/person-overlay'),
      {
        // Arm the lift once the guest overlay has COMMITTED its transparent DOM (the route sets
        // window.__dunbarOverlayReady in a useEffect — commit-based, so it fires even while the webview
        // is occluded, unlike rAF). A throw/false = "not yet"; the driver's readiness timeout arms
        // anyway if the signal never arrives, so the drawer always appears.
        readyCheck: () => appWebview.executeJavaScript('(window.__dunbarOverlayReady === true)'),
        // Prime-then-reveal: lift invisibly (opacity:0) so the guest paints the transparent overlay,
        // then reveal after a confirmed paint — the first visible frame is the overlay, not Circles.
        prime: true,
      },
    );
    return true;
  }
  window.__dunbarFrontPersonOverlay = frontPersonOverlay;
  if (els.assistantRequestInfo) {
    els.assistantRequestInfo.addEventListener('click', () => {
      openAssistantRequestInfo();
    });
  }

  // Post-import "Continue" → Circles (revealed by revealPostImport after an import completes). Dismiss
  // the overlay and drive the embedded app view to Circles via the same nav bridge the top-bar uses.
  if (els.continueCircles) {
    els.continueCircles.addEventListener('click', () => {
      closeConnect();
      navigateApp('/(tabs)/circles');
    });
  }

  // Onboarding-only "← Back": return to the PREVIOUS onboarding step. Desktop onboarding page 3
  // (the web `connect-sources` first-run) hands off here from the intersection/tips page, so Back
  // dismisses this panel and drives the app view back to `/onboarding/tips` (the step before
  // connect-sources: welcome → tips → connect-sources) via the same nav bridge the top-bar uses.
  if (els.onboardingBack) {
    els.onboardingBack.addEventListener('click', () => {
      closeConnect();
      navigateApp('/onboarding/tips');
    });
  }

  // Onboarding-only "Skip for now": finish onboarding without importing and land on Circles. Reuses
  // the EXACT mechanism the post-import Continue button uses (closeConnect + navigateApp to Circles).
  // `onboarding_complete` is already persisted by the web handoff (connect-sources.tsx marks it on
  // mount when it opens this panel), so — just like Continue — the next app-view load treats the user
  // as returning. Works with no import: the empty Circles board's demo card is handled in dunbar-app.
  if (els.skipOnboarding) {
    els.skipOnboarding.addEventListener('click', () => {
      closeConnect();
      navigateApp('/(tabs)/circles');
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // The Email connect modal layers above the Connections overlay — close it first if open, so
    // Escape dismisses one layer at a time rather than jumping straight back to the app view.
    if (els.emailConnect && !els.emailConnect.hidden) {
      closeEmailForm();
    } else if (!overlay.hidden) {
      closeConnectOrSkip();
    } else if (!syncOverlay.hidden) {
      closeSync();
    } else if (railPreviewMode !== null) {
      // Design-review only: with nothing else consuming Escape, exit an active rail-CTA preview back to
      // the real state (added as the LAST fallback so it never steals Esc from an open overlay/modal).
      window.__dunbarRailPreview(null);
    }
    // The Assistant is an in-app page, not a modal — Escape does NOT close it (you leave via the
    // sidenav), matching Circles/Settings and the other embedded app pages.
  });

  // Embed the real app view: attach preload-app.js (the synchronous sql.js client) + the local URL.
  async function mountAppView() {
    const loading = document.getElementById('app-loading');
    let cfg;
    try {
      cfg = await window.dunbar.getAppViewConfig();
    } catch (err) {
      if (loading) loading.textContent = `Couldn't start the app view: ${err && err.message ? err.message : err}`;
      return;
    }
    if (!cfg || !cfg.available) {
      if (loading) {
        loading.textContent = 'Dunbar app build not found — run: cd ../dunbar-app && npx expo export --platform web';
      }
      return;
    }
    // Remembered so a panel-route reload can reboot the guest at the ROOT and replay the route on
    // top of its tab, rather than reloading straight into a rootless modal (see `reloadAppView`).
    appViewBaseUrl = cfg.url;
    const wv = document.createElement('webview');
    wv.setAttribute('src', cfg.url);
    wv.setAttribute('preload', cfg.preloadUrl);
    // Spike parity with the standalone app window: same-realm guest so the preload can install the
    // sync client on the guest window before the app bundle evaluates.
    wv.setAttribute('webpreferences', 'contextIsolation=no,sandbox=no,nodeIntegration=no');
    // Belt-and-suspenders sizing so the guest reports the real window height (not the 150px default).
    wv.style.flex = '1 1 auto';
    wv.style.width = '100%';
    wv.style.height = '100%';
    wv.style.minHeight = '0';
    wv.addEventListener('dom-ready', () => {
      if (loading) loading.remove();
      appWebview = wv;
      appWebviewReady = true;
      // A fresh/reloaded guest window starts its request counters at 0; reset our watermarks so the
      // next Settings tap (counter → 1) is seen as new even after a full-DB-sync reload.
      lastConnectReq = 0;
      lastSyncReq = 0;
      // Re-announce theme after a reload: the guest re-publishes `__dunbarThemePref` from scratch, so
      // clear our watermark to forward its first post-reload read (the DB-derived boot value in main
      // already covers the gap until then).
      lastThemePref = null;
      pollGuestState();
    });
    wv.addEventListener('did-fail-load', (e) => {
      if (loading) loading.textContent = `App view failed to load (${e.errorCode}). Is the build present?`;
    });
    // Immediate guest→host events (see preload-app.js `__dunbarNotifyHost`). The /person-overlay route
    // fires 'overlay-dismissing' from React Navigation's beforeRemove, BEFORE the back navigation
    // repaints Circles inside the still-fronted webview — react synchronously by hiding the webview
    // (opacity:0) then lowering, so no Circles frame flashes over the Assistant. This is the fast path;
    // the fronting watcher's polled __dunbarOverlayDismissing flag is the fallback. Gated on
    // `assistantFrontSeenOpen` (like the polled path) so an early/stale 'overlay-dismissing' — echoed
    // from a just-dismissed prior overlay or fired while the freshly pushed screen reconciles — can't
    // tear down a front that hasn't even revealed yet. beginPrimedFrontDismiss then applies the pure
    // decision: the post-reveal grace ignores a stale signal just AFTER the reveal, and the cached
    // overlay DEPTH ignores a stacked child-pop (dismissing a /person-overlay/<child> back to a parent
    // overlay) so the parent drawer stays fronted — only the last overlay leaving actually lowers.
    wv.addEventListener('ipc-message', (e) => {
      if (
        e.channel === 'dunbar-guest' &&
        Array.isArray(e.args) &&
        e.args[0] === 'overlay-dismissing' &&
        assistantFrontSeenOpen
      ) {
        beginPrimedFrontDismiss('signal');
      }
    });
    const frame = document.getElementById('app-frame') || viewApp;
    frame.appendChild(wv);
  }

  // Passive permission sync on boot: run the prompt-free FDA probe and, if Full Disk Access is
  // already granted (e.g. enabled in System Settings before this launch, then relaunched), auto-
  // unlock the sources with no click. Reads no app-data while FDA is absent (see
  // syncPermissionsPassively), so this never fires the macOS "App Data" prompt on startup.
  syncPermissionsPassively();

  // Rehydrate the Google Calendar row from the PERSISTED connected marker so a reload/restart shows
  // Connected/Reconnect… (and the status-mirror checkbox stays checked) without re-authing — the
  // connected flag is otherwise in-memory only. Reads the shared `settings` marker via main (appdb is
  // ready before the window opens), independent of the app <webview> load.
  rehydrateGcalConnection();

  mountAppView();

  // Bottom-of-rail invite: fill the offline App Store QR, wire the Share badge, and start the
  // pair/unpair poll that swaps QR ↔ "Share Dunbar" live.
  initRailInvite();

  // Pair-with-your-phone panel: fill the "No app yet?" install helper (App Store QR + listing link).
  initConnectNoAppHint();

  // Poll the guest for its route (top-bar highlight) and any Connect & Sync open request from Settings.
  setInterval(pollGuestState, 700);
})();
