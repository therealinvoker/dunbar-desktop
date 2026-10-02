'use strict';

// Preload: the ONLY bridge between the sandboxed renderer and the main process. We expose a tiny,
// explicit `window.dunbar` API over IPC — no Node, fs, or ipcRenderer leak into the page.

const { contextBridge, ipcRenderer } = require('electron');
const { RELATIONSHIP_OPTIONS } = require('./lib/relationshipOptions');
const { PLACEHOLDER_NAME_WORDS } = require('./lib/assistantGuards');
const { appRelationshipLabel } = require('./lib/relationshipEquivalence');
const { appViewReplayRoute } = require('./lib/appViewRoute');
const { APP_STORE_URL } = require('./lib/appStore');

contextBridge.exposeInMainWorld('dunbar', {
  /**
   * The locale-neutral Dunbar App Store listing URL — the single lib/appStore.js constant, exposed so
   * the sandboxed renderer's left-rail invite can copy it to the clipboard ("Share Dunbar") without a
   * second copy of the string. contextBridge deep-clones it (read-only). The QR encodes the same URL.
   */
  appStoreUrl: APP_STORE_URL,

  /**
   * Hand a renderer-side crash to main's error reporter (lib/errorReport), which applies the consent
   * gate, the scrubbers and the per-run budget before anything is transmitted — see main.js.
   *
   * `send`, not `invoke`: the caller is a `window.onerror` handler, so it must not await anything and
   * must not be able to produce a rejection of its own. Deliberately takes a PLAIN, ALREADY-FLATTENED
   * payload rather than an Error, because contextBridge cannot clone an Error across the boundary —
   * only `{ name, message, stack }` survives, which is exactly the shape a report is allowed to carry.
   *
   * Nothing here decides whether a report is sent; this bridge is a pipe, and main is the gate.
   */
  reportRendererError: (payload) => {
    try {
      ipcRenderer.send('diagnostics-renderer-error', payload);
    } catch {
      // The bridge failing must never become a second error inside an error handler.
    }
  },

  /**
   * Left-rail invite: the App Store listing as an OFFLINE PNG data URL (generated in main via the
   * bundled `qrcode` dep). → { qrDataUrl, url, error? }. Rendered by an <img> at the bottom of the nav.
   */
  getAppStoreQr: () => ipcRenderer.invoke('get-app-store-qr'),

  /**
   * Left-rail invite: whether a phone is paired with this Mac → { paired }. True once any phone
   * snapshot exists under userData/backups (a converge/push happened). Polled to swap QR ↔ Share badge.
   */
  getPairingState: () => ipcRenderer.invoke('get-pairing-state'),

  /** Copy text to the OS clipboard (the "Share Dunbar" badge copies the App Store link) → { ok }. */
  copyText: (text) => ipcRenderer.invoke('copy-text', text),
  /**
   * Assistant (WS-E): the canonical, ordered relationship choices for the review list's editable
   * relationship dropdown — a static [{ value, label }] list DERIVED from the guard vocabulary
   * (FAMILY_REL) so it can't drift ("partner" is excluded). The sandboxed renderer can't require
   * lib/, so it reads this to build the <select>. contextBridge deep-clones it (read-only).
   */
  assistantRelationshipOptions: RELATIONSHIP_OPTIONS,

  /**
   * Assistant: the words that can never be a person's NAME — kinship/role words plus pronouns, the
   * guard's own vocabulary (KINSHIP_ROLE_STOP ∪ PRONOUN_STOP). The review list's editable name field
   * matches a typed value against this so "kiddo"/"mom" can't be saved as a relative's name; the
   * sandboxed renderer can't require lib/, and a second hand-written stoplist would drift from the
   * guard immediately. contextBridge deep-clones it (read-only).
   */
  assistantPlaceholderNames: PLACEHOLDER_NAME_WORDS,

  /**
   * Assistant: the label dunbar-app stores a relationship as when the review row LINKS the relative
   * to an existing person — the app's ten gender-neutral labels, which are the only ones
   * repository.linkRelationship can reverse onto the other person's card. Null when no app label
   * covers the word, which is how the row knows that relationship can't be linked. Pure + unit-tested
   * in lib/relationshipEquivalence; exposed here because the review row has to SAY what it will write
   * and the sandboxed renderer can't require lib/.
   */
  assistantLinkRelationshipLabel: (rel) => appRelationshipLabel(rel),

  /**
   * Given the app view's current route, the route to replay on top of the app root after a reload
   * (or null to reload in place). Pure + unit-tested in lib/; exposed here because the sandboxed
   * renderer can't require lib/. See `lib/appViewRoute.js`.
   */
  appViewReplayRoute: (path) => appViewReplayRoute(path),

  /** Config for the embedded app <webview> → { url, available, preloadUrl, missingBuildDir }. */
  getAppViewConfig: () => ipcRenderer.invoke('get-app-view-config'),

  /** Probe source availability → [{ id, label, available, exists, needsFullDiskAccess }]. */
  checkSources: () => ipcRenderer.invoke('check-sources'),

  /**
   * App-wide Full Disk Access probe (decided from definitively TCC-gated paths, not app source DBs).
   * → { granted, blocked, evidence, checked }.
   */
  checkFullDiskAccess: () => ipcRenderer.invoke('check-fda'),

  /**
   * User clicked/enabled a local-DB source. Re-probes readability and, if FDA is missing, opens the
   * Full Disk Access pane once → { id, available, exists, needsFullDiskAccess, reason, openedFda }.
   */
  requestSource: (id) => ipcRenderer.invoke('request-source', id),

  /**
   * Assistant (WS-A): probe on-device Apple Intelligence availability by spawning the bundled native
   * `fm-extractor --availability` helper → { available, reason, detail, enableSteps }. Never rejects;
   * an unavailable/missing/timed-out helper comes back as `available:false` with a distinct `reason`
   * and user-facing `detail`/`enableSteps`. Drives the Assistant prereq badge + the Discover gate.
   */
  checkAppleIntelligence: () => ipcRenderer.invoke('check-apple-intelligence'),

  /**
   * Assistant (WS-A): open System Settings ▸ Apple Intelligence & Siri (the "Turn on Apple
   * Intelligence" fix button) → { opened, url }. macOS can't toggle it for us; this opens the pane.
   */
  openAppleIntelligenceSettings: () => ipcRenderer.invoke('assistant-open-ai-settings'),

  /**
   * Assistant (WS-A): read selector settings (model provider / review mode / scan scope) from the
   * synced `settings` table for the given keys → { key: value|null }. Read-only.
   */
  assistantGetSettings: (keys) => ipcRenderer.invoke('assistant-get-settings', keys),

  /**
   * Assistant (WS-A): persist selector settings (a { key: value } map) into the synced `settings`
   * table → { ok:true }. Values sync to the phone on the next device sync.
   */
  assistantSetSettings: (entries) => ipcRenderer.invoke('assistant-set-settings', entries),

  /**
   * Assistant (WS-D): check a model provider's availability → the provider's
   * { available, reason, detail, ...extra } shape. `overrides` lets the UI probe a just-typed (unsaved)
   * BYO endpoint/model or pass a one-shot non-loopback confirm. Never throws.
   */
  assistantCheckProvider: (id, overrides) => ipcRenderer.invoke('assistant-check-provider', id, overrides),

  /**
   * Assistant (WS-D): scan this Mac for AI tooling the user already has — cloud API keys (OpenAI,
   * Claude/Anthropic) and local runners (Ollama, LM Studio) — so the Model picker can recommend them.
   * Returns the SAFE shape only: { openai:{found,keyPreview,source}, anthropic:{…}, ollama:{found,
   * endpoint,source}, lmstudio:{…}, anyFound }. Raw keys never cross this boundary. Never throws.
   */
  assistantScanAi: () => ipcRenderer.invoke('assistant-scan-ai'),

  /**
   * Assistant (WS-D): list the selectable models for a CLOUD provider ('openai'|'anthropic') by asking
   * its /models endpoint with the detected key (no message text is sent) → { ok, models:[{id,label}],
   * recommended } or { ok:false } when there's no key / offline. Never throws.
   */
  assistantListModels: (provider) => ipcRenderer.invoke('assistant-list-models', provider),

  /**
   * Assistant (WS-D): start the one-click MLX weights download (resumable + checksum-pinned) →
   * { ok } / { ok:false, error, cancelled? }. Progress arrives via onAssistantDownloadProgress.
   */
  assistantDownloadModel: (id) => ipcRenderer.invoke('assistant-download-model', id),

  /** Assistant (WS-D): cancel an in-flight model download (partial kept for resume) → { cancelled }. */
  assistantCancelDownload: () => ipcRenderer.invoke('assistant-cancel-download'),

  /**
   * Assistant (WS-D): subscribe to MLX download progress. Fires
   * `{ id, phase, file?, received, total, percent, error? }` (phase: downloading|done|cancelled|error).
   * Returns an unsubscribe function.
   */
  onAssistantDownloadProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('assistant-download-progress', listener);
    return () => ipcRenderer.removeListener('assistant-download-progress', listener);
  },

  /**
   * Unread badge: subscribe to the unread-conversation count the embedded app reports (Today unified
   * inbox). Fires the integer count (0 clears). Used to badge the "Today" sidebar tab; the Dock badge
   * is painted in main. Returns an unsubscribe function.
   */
  onUnreadCount: (callback) => {
    const listener = (_event, count) => callback(count);
    ipcRenderer.on('desktop-unread-count', listener);
    return () => ipcRenderer.removeListener('desktop-unread-count', listener);
  },

  /**
   * Report the Assistant sidebar-badge total (pending findings + recently updated + merge suggestions)
   * to main, which adds it to the Today unread count for the single Dock badge. Called on every
   * Assistant badge repaint; main ignores unchanged values.
   */
  setAssistantBadgeCount: (count) => ipcRenderer.send('assistant-badge-count', count),

  /**
   * Assistant (WS-E): start the background Discover job (scan → extract → guard → aggregate) with the
   * currently-selected provider + persisted review mode, bounded by `{ scope }` → { ok, started, state }.
   * Resolves as soon as the run is underway (or refuses with { ok:false, error }) — NOT when the scan
   * finishes; progress arrives via onAssistantProgress and the full state via assistantJobState.
   */
  assistantDiscover: (opts) => ipcRenderer.invoke('assistant-discover', opts),

  /**
   * Assistant (WS-E): re-check at CLICK time whether a Discover run may start right now →
   * { ok:true, state } or { ok:false, error, state }. The Discover button's enabled-ness comes from
   * the last rendered snapshot, so a stale one can let a click through into a state (e.g. `paused`)
   * the job refuses.
   */
  assistantCanDiscover: () => ipcRenderer.invoke('assistant-can-discover'),

  /**
   * Assistant: type-ahead over this device's VISIBLE people for the review row's friend picker →
   * { people:[{ personId, name, blocked, photoUri }] }. Ranked and CAPPED in main (lib/personSearch),
   * so the page only ever receives the handful it shows. Ids passed as `blocked` come back marked
   * (the self-link guard) rather than missing. A blank query returns no people — the picker prompts.
   */
  searchPeople: (opts) => ipcRenderer.invoke('search-people', opts),

  /**
   * Assistant (WS-E): read the background job's current snapshot (state + counts + staged review
   * results) so the view rehydrates progress/results on (re)open after navigating away. Never rejects.
   */
  assistantJobState: () => ipcRenderer.invoke('assistant-job-state'),

  /**
   * Assistant (WS-E): resolve a MATCHED review contact's avatar to a CSP-safe data: URI at render
   * time, by person id. Lets the card fill an avatar even when the staged record predates photo
   * threading (a rehydrated checkpoint has photoUri:null). Resolves to { photoUri } (data: or null).
   */
  getContactPhoto: (personId) => ipcRenderer.invoke('get-contact-photo', personId),

  /**
   * The friend's stored display name, by person id, for the "Suggested updates" review rows/toast
   * (proposals carry only personId + handle). Resolves to { name } ('' when unknown). Best-effort.
   */
  getContactName: (personId) => ipcRenderer.invoke('get-contact-name', personId),

  /**
   * Assistant "Recently updated": the friends whose info was updated by a completed friend-update
   * (info_updated_at, stamped by the app's applyInfoRequestAnswer), most-recently-updated first →
   * { people:[{ personId, name, infoUpdatedAt, photoUri?, undo? }] }. The renderer applies the pure
   * recency window + cap (renderer/recentlyUpdated.js). `undo` is present only when that update was
   * applied AUTOMATICALLY and is still revertable: [{ signature, field }]. Read-only; never rejects.
   */
  listRecentlyUpdated: () => ipcRenderer.invoke('list-recently-updated'),

  /**
   * Assistant merge/update SUGGESTIONS: "New Friends" intake contacts that look like an EXISTING saved
   * contact (same phone/email, same name, or a one-typo name) → { suggestions:[{ intakeId, intakeName,
   * intakePhotoUri, matchId, matchName, matchPhotoUri, confidence, reason }] }. Read-only; never rejects.
   */
  listMergeSuggestions: () => ipcRenderer.invoke('list-merge-suggestions'),

  /**
   * Accept a merge suggestion — fold the intake contact into the existing one (the app's
   * `mergePeopleWithUndo` keeps the stronger/existing row as survivor). input = { ids:[matchId,intakeId] }
   * → { ok, survivorId } | { ok:false, error }. Never rejects.
   */
  mergePeople: (payload) => ipcRenderer.invoke('merge-people', payload),

  /**
   * Take back an AUTO-applied update: revert every field written under `signatures` to the value it had
   * before (or empty, if it had none) → { ok, reverted:[field], failed:[] }. Reverts the stored fields
   * ONLY — it never re-sends a request and never sends a second acknowledgement.
   */
  undoAutoApplied: (payload) => ipcRenderer.invoke('info-undo-auto-applied', payload),

  /** Assistant (WS-E): cancel an in-flight scan/extraction → { cancelled }. */
  assistantCancelDiscover: () => ipcRenderer.invoke('assistant-cancel-discover'),

  /** Assistant (WS-E): pause an in-flight extraction (holds work, keeps findings) → { paused }. */
  assistantPauseDiscover: () => ipcRenderer.invoke('assistant-pause-discover'),

  /** Assistant (WS-E): resume a paused extraction from where it left off → { resumed }. */
  assistantResumeDiscover: () => ipcRenderer.invoke('assistant-resume-discover'),

  /**
   * Assistant (WS-E): apply the user's accepted findings via the write bridge →
   * { ok, results:[{ findingId, status }], contacts }. `payload` =
   * { contacts: [{ handle, personId, createAsNew?, newPerson?, acceptedFindingIds, replaceFindingIds?,
   *   relationshipOverrides? }] }, where `relationshipOverrides` maps a family finding id → the
   *   reviewer's edited relationship word (overrides the model's original on apply).
   */
  assistantApply: (payload) => ipcRenderer.invoke('assistant-apply', payload),

  /**
   * Assistant (WS-E): reject ONE match/finding so it never surfaces again (desktop-local, never
   * synced) — on the current view, on rehydrate, or on any future scan. `payload` =
   * { personId, handle, relationship, subjectName }; main computes the stable signature. Returns
   * { ok, signature }.
   */
  assistantReject: (payload) => ipcRenderer.invoke('assistant-reject', payload),

  /** Assistant (WS-E): drop all staged results + the checkpoint and return to idle (clear/start over). */
  assistantClearDiscover: () => ipcRenderer.invoke('assistant-clear-discover'),

  /**
   * Text-back (WS-F, confirm-then-apply): resolve the Path-2 capabilities the text-back review card
   * gates on — Full Disk Access, an available on-device provider, and the master switch —
   * → { fda, llm, textBackEnabled }. This is the chrome-renderer counterpart of the app-view's
   * `window.__dunbarCapabilities` (both invoke the same `app-capabilities` handler). Never rejects.
   */
  appCapabilities: () => ipcRenderer.invoke('app-capabilities'),

  /**
   * Text-back (WS-F): scan chat.db READ-ONLY for friends' texted replies to pending info requests,
   * match + extract them on-device, and RETURN the confirm-then-apply proposals (nothing is applied) →
   * { ok, proposals:[{ token, personId, fields, answers, reply }] } or { ok:false, reason|error,
   * proposals:[] }. Gated in main on FDA + provider + the master switch. Never rejects.
   */
  infoTextbackSweep: (opts) =>
    ipcRenderer.invoke('info-textback-sweep', typeof opts === 'string' ? { trigger: opts } : opts || {}),

  /**
   * Share-My-Info (vCard): scan chat.db READ-ONLY for shared contact-card attachments a friend sent,
   * parse + diff them on-device, and push the CHANGED fields into the app-view review surface (same
   * toast → friend card as text-back). Gated in main on FDA + the master switch only (NO LLM — a vCard
   * is structured). Returns { ok, proposals:[{ personId, fields, answers, reply }] } | { ok:false,
   * reason|error, proposals:[] }. Never rejects.
   */
  infoVcardSweep: (opts) =>
    ipcRenderer.invoke('info-vcard-sweep', typeof opts === 'string' ? { trigger: opts } : opts || {}),

  /**
   * Text-back (WS-F): apply ONE reviewed proposal (the one-tap accept) through the SAME repository seam
   * as the website poll. Forwards the FULL payload ({ token, personId, answers }) so main can branch:
   * a token routes to `__dunbarApplyInfoAnswer` (request-linked), while a token-less proposal routes to
   * the person-scoped `__dunbarApplyInfoAnswerToPerson` (shared vCard / free-text reply). Returns the
   * bridge result ({ ok, ... } | { ok:false, error }). Never rejects.
   */
  infoTextbackApply: (payload) => ipcRenderer.invoke('info-textback-apply', payload),

  /**
   * Info updates (WS-F): subscribe to main's `info-update-applied` broadcast, fired whenever main applies
   * an info update (the review-row accept via `info-textback-apply`, or the vCard photo auto-fill). The
   * chrome uses it to record the friend into its "updated friends" list from ANY source. Payload is
   * `{ personId, name, fields:[fieldKey], ts }` — identity + which field KEYS changed only, never the
   * values. Returns an unsubscribe function (mirrors onAssistantProgress).
   */
  onInfoUpdateApplied: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('info-update-applied', listener);
    return () => ipcRenderer.removeListener('info-update-applied', listener);
  },

  /**
   * Assistant (WS-E): subscribe to background job progress. Fires the job snapshot
   * `{ state, counts, percent, indeterminate, reviewCount, autoApplied, contacts, ... }` on every
   * transition + throttled during extraction. Returns an unsubscribe function.
   */
  onAssistantProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('assistant-progress', listener);
    return () => ipcRenderer.removeListener('assistant-progress', listener);
  },

  /** Run the pipeline + start the handoff → { rows, people, perSource, deepLink, qrDataUrl, ... }. */
  syncToPhone: (payload) => ipcRenderer.invoke('sync-to-phone', payload),

  /** Read THIS Mac's selected sources and return the merged CSV text for a direct desktop import →
   *  { csv, perSource, people, rows }. (No LAN handoff — the renderer imports it into the app view.) */
  importFromMac: (payload) => ipcRenderer.invoke('import-from-mac', payload),

  /** Pick + parse a Meta DYI archive for a platform → { canceled, count, empty? }. */
  pickArchive: (platform) => ipcRenderer.invoke('pick-archive', platform),

  /** Open a platform's "Download Your Information" export page in the default browser. */
  openExportUrl: (platform) => ipcRenderer.invoke('open-export-url', platform),

  /** Read this Mac's Contacts (AddressBook) as importable people → { csv, count }. */
  importContacts: () => ipcRenderer.invoke('import-contacts'),

  /**
   * Connect Google Calendar from the batch-import panel's Google Calendar row (the real Connect
   * button that replaced the disabled "Coming soon"). Runs the desktop loopback + PKCE OAuth in the
   * SYSTEM browser and then forwards the tokens INTO the embedded app view, where the EXISTING
   * `importGoogleCalendar` + refresh-token persist + background-sync registration run against appdb —
   * the SAME app-side path the in-app connect uses, never a duplicate importer. Resolves the app
   * view's normalized result → { ok:true, people, email?, message? } on success, or { ok:false, error }
   * on a user cancel / denied consent / timeout, or when the app view isn't loaded yet. Never rejects.
   */
  connectGoogleCalendar: () => ipcRenderer.invoke('gcal-connect-import'),

  /**
   * Read the PERSISTED Google Calendar connected state so the row rehydrates on startup (the renderer's
   * connected flag is in-memory only, so without this a reload/restart reverts the row to "Connect…"
   * even though the refresh token + connected-account marker are still on file). Reads the shared
   * `settings` marker via main (the same table the app view wrote on connect) →
   * { connected, count, label, title }. `label` is the compact pill text (primary account + "+N more",
   * shared-calendar ids shown as a friendly name); `title` is the full raw list for the tooltip.
   * Read-only; never rejects (a missing marker → { connected:false }).
   */
  getGoogleCalendarStatus: () => ipcRenderer.invoke('gcal-connection-status'),

  /**
   * Contacts write-back (Phase B step 1). Read the "Let Dunbar update my Contacts" toggle + a fresh
   * Contacts write auth status → { enabled, authStatus }. authStatus is 'authorized'|'denied'|
   * 'restricted'|'notDetermined'|'unknown'|'helper-missing'|'error'.
   */
  contactsWritebackGetState: () => ipcRenderer.invoke('contacts-writeback-get-state'),

  /**
   * Flip the write-back toggle. Enabling LAZILY requests Contacts write access (system prompt shows
   * the first time only) and, when granted, kicks off one opportunistic pass →
   * { enabled, authStatus, run? }.
   */
  contactsWritebackSetEnabled: (enabled) => ipcRenderer.invoke('contacts-writeback-set-enabled', enabled),

  /**
   * Manually run one write-back pass ("Sync my edits to Contacts") → the result summary
   * { ok, updated, synced, needsReview, noAnchor, notFound, failed } or { skipped } / { error }.
   */
  contactsWritebackRun: () => ipcRenderer.invoke('contacts-writeback-run'),

  /**
   * Read this Mac's Call History (incl. Continuity/iPhone calls) and record each call as a 'Called'
   * touchpoint anchoring last-connected/cadence, straight to appdb (never creates a person)
   * → { calls, matchedHandles, interactionsAdded } | { error }. Never rejects.
   */
  importCallHistory: () => ipcRenderer.invoke('import-call-history'),

  /**
   * STAGE a LinkedIn data EXPORT for the batch import: opens a file dialog for the `.zip` (or a bare
   * Connections.csv), validates it, remembers the path in main, and returns a light summary
   * → { canceled? } | { empty:true } | { connections, hasMessages } | { error }. Does NOT import yet.
   */
  pickLinkedin: () => ipcRenderer.invoke('linkedin-pick'),

  /**
   * Import the STAGED LinkedIn export (from pickLinkedin), run as part of the "Import to Dunbar"
   * batch: creates/enriches (tags) contacts via the write bridge and records the 1:1 message history
   * as interaction touchpoints → { created, enriched, skippedConnections, interactionsAdded,
   * messagesUnmatched, connections, messages } | { canceled:true } | { error }. Never rejects.
   */
  linkedinImport: () => ipcRenderer.invoke('linkedin-import'),

  /**
   * Cancel the IN-FLIGHT LinkedIn import (from the import toast's ✕ confirm). Flips main's cooperative
   * abort flag so the running import stops cleanly at its next between-connections checkpoint, leaving
   * already-imported people intact → { ok:true } while a run is active, { ok:false } otherwise. The
   * `linkedinImport()` promise then resolves with `canceled:true` and the partial created/enriched
   * counts. Never rejects.
   */
  linkedinImportCancel: () => ipcRenderer.invoke('linkedin-import-cancel'),

  /**
   * Subscribe to LinkedIn import progress while `linkedinImport()` runs. Fires the pure
   * `{ phase:'connections'|'messages', processed, total, created, enriched, interactionsAdded }`
   * shape (throttled). The renderer renders it as a live line + bar in the import toast. Returns an
   * unsubscribe function.
   */
  onLinkedinProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('linkedin-import-progress', listener);
    return () => ipcRenderer.removeListener('linkedin-import-progress', listener);
  },

  /** IMAP provider presets (host/port/secure only, no credentials) → { gmail, icloud, outlook }. */
  emailPresets: () => ipcRenderer.invoke('email-presets'),

  /**
   * Read Email over IMAP (headers only) with session-only creds { host, port, secure, user,
   * password, years? } → { csv, count } or { error }. The password is used only to connect and is
   * never persisted or logged in main.
   */
  importEmail: (creds) => ipcRenderer.invoke('import-email', creds),

  /** Pick a CSV spreadsheet and return its text → { canceled? , csv? , error? }. */
  pickSpreadsheet: () => ipcRenderer.invoke('pick-spreadsheet'),

  /**
   * Connections ▸ Mail (Apple Mail body mining, Option A): compute the honest local-mail coverage
   * figure + failure state for the Mail card → { available, enabled, state, totalKnown, fullyCached,
   * partial, percent, accounts:[…], caveat }. `state` ∈ needs-fda | no-mail-store | unreadable |
   * no-local-store | no-all-mail | mostly-partial | ok. Read-only; never rejects.
   */
  mailCoverage: () => ipcRenderer.invoke('mail-coverage'),

  /** Connections ▸ Mail: read the opt-in toggle's persisted state → { enabled }. */
  mailConnectionGet: () => ipcRenderer.invoke('mail-connection-get'),

  /** Connections ▸ Mail: persist the opt-in toggle (synced `settings`) → { ok, enabled }. */
  mailConnectionSet: (enabled) => ipcRenderer.invoke('mail-connection-set', enabled),

  /**
   * Connections ▸ Mail: DRY-RUN preview of email-derived last-contacted. Reads Mail metadata + the app
   * DB and returns the impact (how many people would change, top movers, exclusion stats). Writes
   * nothing — this is the gate the user reviews before applying.
   */
  mailTouchpointsPreview: () => ipcRenderer.invoke('mail-touchpoints-preview'),

  /**
   * Connections ▸ Mail: APPLY email-derived last-contacted touchpoints (the only write path; invoked
   * only when the user confirms after the preview) → { ok, peopleChanged, written, anchored }.
   */
  mailTouchpointsApply: () => ipcRenderer.invoke('mail-touchpoints-apply'),

  /** Open an external http/https/mailto URL in the default browser (Mail card's Gmail deep-links). */
  openExternal: (url) => ipcRenderer.invoke('open-external', url),

  /** Bring Apple Mail to the front so it can finish syncing (Mail card's "Open Mail" step). */
  openMailApp: () => ipcRenderer.invoke('open-mail-app'),

  /**
   * Phase 2 full-DB sync (inbound): fetch the phone's whole dunbar.db over the LAN ({ host, port,
   * token }) and re-hydrate the desktop's sql.js instance from it → { ok, bytes, counts }. Rejects
   * with a readable message on failure. The renderer reloads the app view on success.
   */
  syncFullDb: (payload) => ipcRenderer.invoke('sync-full-db', payload),

  /**
   * Phase 2 full-DB sync (outbound, "Mirror to my phone"): start a single-use LAN server serving THIS
   * Mac's whole DB and get the QR/deep-link the phone scans → { host, port, deepLink, qrDataUrl }.
   */
  mirrorFullDbToPhone: () => ipcRenderer.invoke('mirror-full-db-to-phone'),

  /**
   * "Sync devices" (non-destructive union): start a single-use LAN server serving THIS Mac's DB as the
   * JSON snapshot (mode=syncdevices) and get the QR/deep-link the phone scans → { host, port, deepLink,
   * qrDataUrl }. The phone pulls it, unions it with its DB, resolves circle conflicts, and applies —
   * nothing is deleted or duplicated. Converge this Mac afterward with `syncFullDb` (pull the now-merged
   * phone DB, which is a superset).
   */
  syncDevicesServe: () => ipcRenderer.invoke('sync-devices-serve'),

  /**
   * "Sync devices", DESKTOP as the PULLER (paste the phone's link). Pull the phone's JSON snapshot over
   * Node (the webview can't CORS-fetch it) → { snapshotJson, peer }. Hand `snapshotJson` to the app-view
   * bridge `window.__dunbarSyncDevices(json)`, which runs the union + CircleConflictResolver and applies
   * it; then call `syncDevicesConvergePeer(peer)` to bring the phone to the same union.
   */
  syncDevicesPull: (payload) => ipcRenderer.invoke('sync-devices-pull', payload),

  /**
   * Return hop after the app-view applied the union: serve this Mac's merged snapshot and ask the phone
   * (`peer` from `syncDevicesPull`) to converge by pulling it → { ok }. Both devices end at the union.
   */
  syncDevicesConvergePeer: (peer) => ipcRenderer.invoke('sync-devices-converge-peer', peer),

  /**
   * Tear down any live Sync-devices LAN server + mDNS advertisement (called when the dedicated Sync
   * devices overlay closes) so an unscanned single-use server doesn't linger until its timeout →
   * { ok }. Idempotent when nothing is serving.
   */
  syncDevicesStop: () => ipcRenderer.invoke('sync-devices-stop'),

  /**
   * Start (or REUSE) the always-on, reusable Sync-devices QR shown in the Connect-sources panel. The
   * server + token persist across repeated phone scans and across reopening the panel, so the returned
   * { host, port, deepLink, qrDataUrl } stays valid — no regeneration per open. Permission-free.
   */
  connectSyncServe: () => ipcRenderer.invoke('connect-sync-serve'),

  /**
   * Subscribe to the CLOSED-LOOP convergence completing on THIS Mac (scan direction: the phone merged
   * then asked us to pull its union). Fires `{ counts, before, summary, message }` on success or
   * `{ error:true, reason, message }` on failure, where `message` is the composed, channel-agnostic
   * payload from lib/syncNotify (`{ kind, title, body, details[], text, dismissAfterMs }`) that the
   * renderer renders as a chrome-level toast — `details` is the seam for extra summary lines. The
   * renderer also reloads the app view so the merged data shows. Returns an unsubscribe function.
   */
  onSyncDevicesConverged: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('sync-devices-converged', listener);
    return () => ipcRenderer.removeListener('sync-devices-converged', listener);
  },

  /**
   * Subscribe to throttled transfer PROGRESS while the Mac pulls the phone's DB during a converge.
   * Fires the pure `{ indeterminate, percent, received, total }` shape (from lib/syncNotify
   * `formatSyncProgress`) roughly every ~5% (or on a time gate when the total is unknown). The
   * renderer renders it as a determinate bar in the Sync overlay + a progress toast, and clears it
   * once the matching `sync-devices-converged` completion arrives. Returns an unsubscribe function.
   */
  onSyncProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('sync-devices-progress', listener);
    return () => ipcRenderer.removeListener('sync-devices-progress', listener);
  },

  /**
   * Phase 2 (B1) suppression-list sync: pull ONLY the phone's deleted-identity list from a pasted
   * `dunbar://…` link (same link as the full-DB pull) and apply it to this Mac → { ok, received,
   * applied, total }. Does NOT overwrite the whole DB; desktop imports/display then honour the same
   * hidden contacts. Rejects with a readable message on failure.
   */
  syncSuppressionsFromPhone: (payload) => ipcRenderer.invoke('sync-suppressions-from-phone', payload),

  /**
   * MCP server info → { enabled, writesEnabled, writeLog, status: { running, host, port, token, url,
   * mcpPath }, configs: { cursor, claude } | null }. `configs` are ready-to-paste client config JSON
   * strings; `writeLog` is the rolling in-memory audit of applied create/update-friend writes.
   */
  mcpGetInfo: () => ipcRenderer.invoke('mcp-get-info'),

  /**
   * Toggle the read-only MCP server on/off (persisted across launches). Returns the same shape as
   * `mcpGetInfo` reflecting the new state.
   */
  mcpSetEnabled: (enabled) => ipcRenderer.invoke('mcp-set-enabled', enabled),

  /**
   * Toggle the SEPARATE write-consent gate on/off (persisted; default ON — unset reads as enabled).
   * Independent of the read-enable toggle; when off, writes are rejected. Returns the same shape as
   * `mcpGetInfo`.
   */
  mcpSetWritesEnabled: (enabled) => ipcRenderer.invoke('mcp-set-writes-enabled', enabled),

  /**
   * The "send circle emails from" picker state → { accounts: string[], selected: string, effective:
   * string }. `accounts` are the user's Mail account addresses (empty if Mail Automation isn't granted
   * / no Mail); `selected` is the explicitly-chosen sender ('' = follow the default); `effective` is
   * what a send would use now ('' = Mail's own default account).
   */
  mcpGetMailFrom: () => ipcRenderer.invoke('mcp-get-mail-from'),

  /** Persist the chosen "send circle emails from" address ('' clears it → derived default). Same shape. */
  mcpSetMailFrom: (address) => ipcRenderer.invoke('mcp-set-mail-from', address),

  // ── In-app agent chat (lib/agentChat) ──
  /**
   * Whether the assistant chat can run right now → { available, providerId?, cloud?, reason?, detail? }.
   * reason is 'no-model' (no local server + no cloud key) or 'needs-consent' (only a cloud model, and
   * the egress warning hasn't been accepted yet).
   */
  agentChatCapabilities: () => ipcRenderer.invoke('agent-chat-capabilities'),

  /** Accept (or revoke) the cloud-egress consent for the chat → { cloudOk }. */
  agentChatSetCloudOk: (ok) => ipcRenderer.invoke('agent-chat-set-cloud-ok', ok),

  /** Conversation summaries, most-recent first → [{ id, title, updatedAt, messageCount }]. */
  agentChatList: () => ipcRenderer.invoke('agent-chat-list'),

  /** One full conversation (with messages) → conversation | null. */
  agentChatGet: (id) => ipcRenderer.invoke('agent-chat-get', id),

  /** Create a new empty conversation → conversation. */
  agentChatNew: () => ipcRenderer.invoke('agent-chat-new'),

  /** Delete a conversation → { removed }. */
  agentChatDelete: (id) => ipcRenderer.invoke('agent-chat-delete', id),

  /**
   * Send a user message. Runs the tool-calling loop; progress streams via onAgentChatEvent. Resolves
   * { status:'final', message, conversationId } | { status:'proposal', proposal, conversationId }
   * (a write awaiting confirmation) | { status:'needs-consent', providerId } | { status:'error', error }.
   * @param {{ conversationId?:string, text:string, cloudOk?:boolean }} payload
   */
  agentChatSend: (payload) => ipcRenderer.invoke('agent-chat-send', payload),

  /**
   * Resolve a pending write proposal from a prior agentChatSend. `decision` is 'confirm' | 'reject';
   * on confirm the write is applied (mcpWriteBridge) and the loop resumes. Same resolve shape as send.
   * @param {{ conversationId:string, decision:'confirm'|'reject' }} payload
   */
  agentChatResolveWrite: (payload) => ipcRenderer.invoke('agent-chat-resolve-write', payload),

  /**
   * Subscribe to streaming chat events for the live trace: { conversationId, type, ... } where type is
   * 'thinking' | 'tool' | 'tool-result' | 'proposal' | 'writing' | 'write-result' | 'final' | 'error'.
   * Returns an unsubscribe function.
   */
  onAgentChatEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('agent-chat-event', listener);
    return () => ipcRenderer.removeListener('agent-chat-event', listener);
  },

  /**
   * Subscribe to handoff completion ('fetched' once the phone pulls the CSV, or 'timeout').
   * Returns an unsubscribe function.
   */
  onHandoffDone: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('handoff-done', listener);
    return () => ipcRenderer.removeListener('handoff-done', listener);
  },

  /**
   * Push the app's in-app theme preference ('system' | 'light' | 'dark') to the main process so the
   * native chrome (left nav + Connect/Sync overlays + toasts) follows it via `nativeTheme.themeSource`.
   * Fire-and-forget: the renderer calls this when it polls a changed `window.__dunbarThemePref` off the
   * embedded app view, so an in-app theme toggle flips the chrome live.
   */
  setChromeTheme: (pref) => ipcRenderer.send('set-chrome-theme', pref),

  /**
   * Subscribe to a main-process request to deep-link the embedded app view to a route (fired when a
   * daily-nudge Notification is clicked). The renderer dispatches it into the app <webview> via the
   * same `dunbar:navigate` bridge the top-bar tabs use. Returns an unsubscribe function.
   */
  onNavigateAppView: (callback) => {
    const listener = (_event, route) => callback(route);
    ipcRenderer.on('dunbar-navigate-app', listener);
    return () => ipcRenderer.removeListener('dunbar-navigate-app', listener);
  },

  /**
   * Subscribe to the main-process ⌃⇧P (Control+Shift+P) designer shortcut. Main intercepts the combo on
   * both the app <webview> guest and the shell chrome (via before-input-event) — because the guest
   * usually owns keyboard focus — and fires this so the renderer runs its single rail-CTA preview cycle
   * (real→setup→qr→share→real). Returns an unsubscribe function.
   */
  onCycleRailPreview: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('dunbar-cycle-rail-preview', listener);
    return () => ipcRenderer.removeListener('dunbar-cycle-rail-preview', listener);
  },
});
