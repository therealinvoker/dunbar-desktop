'use strict';

// Preload for the desktop "app view" window (the Expo Web build of dunbar-app).
//
// Exposes `window.__DUNBAR_SQLJS_CLIENT__` — a SYNCHRONOUS SQLite client that dunbar-app's db.ts
// picks up on web. Every method proxies to the main-process sql.js DB via `ipcRenderer.sendSync`
// (blocking IPC), so the whole surface stays synchronous exactly as the repository + Drizzle expect.
// The object is set synchronously here, before the app bundle evaluates, so db.ts finds it at
// module-eval time.
//
// This window runs with contextIsolation:false (spike) so we can assign the client directly onto the
// page's window; it loads only our own trusted local build over 127.0.0.1.

const { ipcRenderer } = require('electron');
const { isMailComposeUrl } = require('./lib/mailCompose');
const { isExternalHttpUrl } = require('./lib/externalUrl');

function call(op, sql, params) {
  return ipcRenderer.sendSync('sqljs', { op, sql, params: params || [] });
}

function makeStatement(sql) {
  return {
    // Object-mode — backs Drizzle .run()/.all()/.get() (no explicit field map).
    executeSync(params) {
      const r = call('exec', sql, params);
      return {
        changes: r.changes,
        lastInsertRowId: r.lastInsertRowId,
        getAllSync: () => r.rows,
        getFirstSync: () => (r.rows.length > 0 ? r.rows[0] : null),
      };
    },
    // Array-mode — backs Drizzle .values() (field-mapped selects).
    executeForRawResultSync(params) {
      const r = call('rawAll', sql, params);
      return { getAllSync: () => r.rows };
    },
    finalizeSync() {},
  };
}

const client = {
  prepareSync(sql) {
    return makeStatement(sql);
  },
  execSync(sql) {
    call('run', sql, []);
  },
  getAllSync(sql, params) {
    return call('all', sql, params).rows;
  },
  getFirstSync(sql, params) {
    const rows = call('all', sql, params).rows;
    return rows.length > 0 ? rows[0] : null;
  },
  runSync(sql, params) {
    return call('run', sql, params);
  },
  withTransactionSync(fn) {
    call('begin');
    try {
      fn();
      call('commit');
    } catch (err) {
      call('rollback');
      throw err;
    }
  },
};

// Install synchronously, before the app bundle evaluates, so db.ts finds it at module-eval time.
globalThis.__DUNBAR_SQLJS_CLIENT__ = client;

// ── Desktop app version bridge ────────────────────────────────────────────────────────────────────
// Expose the REAL shipped desktop version (main's app.getVersion(), driven by package.json which
// scripts/sync-version.mjs keeps in lockstep with expo.version) synchronously on the window BEFORE the
// app bundle evaluates, so the app's getDisplayVersion() (dunbar-app/src/lib/app-version.ts) can render
// the correct version on first paint. The embedded Expo Web bundle's own Constants.expoConfig.version
// is baked at export time and can go stale relative to the shipped desktop build (the dist is embedded,
// not delivered OTA), so the app prefers this injected value on the desktop shell.
try {
  globalThis.__dunbarAppVersion = ipcRenderer.sendSync('app-version');
} catch (err) {
  console.log('[dunbar] failed to read app version:', String(err));
}

// ── Desktop debug flag bridge ──────────────────────────────────────────────────────────────────
// Mirror the main-process DUNBAR_DEBUG env flag onto the app view as `globalThis.__dunbarDebug` BEFORE
// the app bundle evaluates, so dev-only app logs (e.g. where.tsx's [linkedin-geo] resolve trace) can
// gate on it — the Expo Web bundle can't read process.env at runtime. Same env var as the main process
// (see lib/debugFlag.js). Off-desktop the global is simply undefined, so those logs stay silent. Enable
// for a session with `DUNBAR_DEBUG=1 npm start`.
try {
  globalThis.__dunbarDebug = require('./lib/debugFlag').isDebugEnabled();
} catch (err) {
  globalThis.__dunbarDebug = false;
}

// ── Message content search bridge ────────────────────────────────────────────────────────────────
// Async (ipcRenderer.invoke, NOT sendSync) because a message scan can be heavy and must never block
// the sql.js IPC channel above. The app's `messages-bridge.ts` picks this up on web
// (Platform.OS === 'web' && !!window.__dunbarMessages) to render the "Messages" results section.
// Main gates it on Full Disk Access and scopes results to the user's own contacts; always resolves
// (never rejects) so the UI can degrade gracefully.
globalThis.__dunbarMessages = {
  search(query, opts) {
    try {
      return ipcRenderer.invoke('messages-search', { query, opts: opts || {} });
    } catch (err) {
      return Promise.resolve({ available: false, hits: [], error: String(err) });
    }
  },
  // Fetch one bounded page of a person's combined Messages + WhatsApp conversation for the friend
  // card's "Conversation" section. `params`: { personId, handle, chatId?, aroundMessageRowId?,
  // aroundMacSeconds?, beforeMacSeconds?, limit? }. Always resolves (never rejects) so the UI can
  // degrade gracefully; main gates it on Full Disk Access and scopes to the user's own contacts.
  getThread(params) {
    try {
      return ipcRenderer.invoke('messages-thread', params || {});
    } catch (err) {
      return Promise.resolve({ available: false, items: [], error: String(err) });
    }
  },
  // Latest-message DIRECTION for a batch of people, so the Today unified inbox can order conversations
  // by real Messages recency (not the phone-imported `lastContactAt`) and flag "they messaged last".
  // `params`: { personIds: string[] }. Always resolves (never rejects); main gates it on Full Disk
  // Access and scopes to the user's own contacts.
  recentDirections(params) {
    try {
      // [perf] stamp send-time so main can log the renderer→main IPC queue latency (Date.now() is the
      // SAME wall clock in the guest and main on one machine). This localizes Inbox-open lag to the IPC
      // hop vs main-side work when the app's `[perf] inbox recentDirections IPC` round-trip is large.
      return ipcRenderer.invoke('messages-recent-directions', { ...(params || {}), sentAt: Date.now() });
    } catch (err) {
      return Promise.resolve({ available: false, directions: [], unmatched: [], error: String(err) });
    }
  },
  // Subscribe to main's PUSH of the latest recentDirections scan — the SAME snapshot the dock badge is
  // computed from. Main emits on boot / focus / resume / its 30s tick, so the Today inbox can update
  // live WITHOUT running its own chat.db poll (the heavy scan happens once, in main, for both). Returns
  // an unsubscribe. Only newer desktop builds expose it; the app falls back to polling `recentDirections`
  // (now cache-served, so cheap) when it's absent.
  onRecentDirections(callback) {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => {
      try {
        callback(payload);
      } catch {
        /* a listener throw must never break the ipc channel */
      }
    };
    try {
      ipcRenderer.on('desktop-recent-directions', handler);
    } catch {
      return () => {};
    }
    return () => {
      try {
        ipcRenderer.removeListener('desktop-recent-directions', handler);
      } catch {
        /* already torn down */
      }
    };
  },
  // Bring a tapped GROUP thread's native app (Messages / WhatsApp) to the foreground — we can't
  // deep-link to a specific group, so this is the reliable "take me there" for a group row. Always
  // resolves so the UI never has to guard.
  openGroup(params) {
    try {
      return ipcRenderer.invoke('messages-open-group', params || {});
    } catch (err) {
      return Promise.resolve({ ok: false, error: String(err) });
    }
  },
  // Reset THIS app's macOS Automation (Apple Events) permission for Messages (via `tccutil reset`), so
  // the next background send re-triggers the native "…wants to control Messages" prompt. The app calls
  // this from the pre-permission primer's "Continue" so a stuck DENY (macOS never re-prompts on its own)
  // is recoverable in-app instead of a dead end. Always resolves (never rejects).
  resetAutomationPermission() {
    try {
      return ipcRenderer.invoke('reset-automation-permission');
    } catch (err) {
      return Promise.resolve({ ok: false, error: String(err) });
    }
  },
};

// ── Unread badge bridge ─────────────────────────────────────────────────────────────────────────
// The app (Today unified inbox) reports its unread-conversation count here; main paints the Dock
// (⌘-Tab) badge via app.setBadgeCount and forwards the count to the host renderer so it can badge the
// "Today" sidebar tab — mirroring Messages / WhatsApp. Fire-and-forget; a badge update must never
// throw into the inbox. The app picks this up via `window.__dunbarBadge` (see desktop-shell.ts).
globalThis.__dunbarBadge = {
  setUnread(count) {
    try {
      const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      ipcRenderer.send('dunbar-unread-count', n);
    } catch (err) {
      console.log('[dunbar] failed to send unread count:', String(err));
    }
  },
};

// ── Messages background-SEND bridge (Info Assistant + single-friend photo/video compose) ───────────
// The app calls this AFTER the human confirms the message at the Preview step, to SEND the composed
// message — and, for the single-friend "Messages" compose, an optional photo/video — through macOS
// Messages with NO compose window and NO paste, a true background send unlike the `sms:` clipboard+open
// hand-off. Async (ipcRenderer.invoke, NOT sendSync) so the AppleScript send (which on its FIRST call
// shows the one-time "Dunbar wants to control Messages" Automation prompt) can never block the sql.js
// IPC channel. The attachment is passed as base64 bytes (`{ base64, filename, mimeType }`) because the
// sandboxed <webview> can't hand main a real file path; main materializes it to a temp file, sends, and
// cleans it up. Main always resolves (never rejects) with { ok:true, via } or { ok:false, code, error,
// needsAutomationPermission? }; the app's `sendDesktopMessage` maps a not-ok result to an honest,
// actionable message. Absent off-desktop so the app-side wrapper degrades to `{ ok:false,
// code:'unsupported' }`.
globalThis.__dunbarMessagesSend = function messagesSend(params) {
  const { handle, body, attachment } = params || {};
  try {
    return ipcRenderer.invoke('messages-send', { handle, body, attachment });
  } catch (err) {
    return Promise.resolve({ ok: false, code: 'failed', error: String(err) });
  }
};

// Capability marker: this desktop build's Messages bridge can carry a file attachment (not just a
// body). The app reads it (alongside the bridge function) to decide whether to OFFER the text-channel
// attach control on desktop web — an OLDER build that only forwarded { handle, body } won't set this,
// so the app keeps the attach control hidden rather than faking a capability that would drop the file.
globalThis.__dunbarMessagesCanAttach = true;

// ── WhatsApp aggressive-prefill auto-SEND bridge (automatic info request) ──────────────────────────
// The WhatsApp sibling of __dunbarMessagesSend, used by the AUTOMATIC "Request updated information"
// flow so a WhatsApp-only friend is asked on WhatsApp, not iMessage. WhatsApp has no send API, so main
// opens `whatsapp://send?phone=…&text=…` (prefilling the composer) and presses Return via System
// Events — which needs macOS ACCESSIBILITY. When that grant is missing main FAILS FAST (returns
// prefilled-only WITHOUT opening WhatsApp) so a background retry never pops WhatsApp with an unsent
// draft; the app HOLDS the request and the startup Accessibility prompt gets the grant. Async (invoke,
// never sendSync) so the open + delay + keystroke can't block the sql.js channel. Always resolves with
// { ok:true, status:'sent' } | { ok:true, status:'prefilled-only', needsAccessibilityPermission } |
// { ok:false, status:'failed', code, error }. Absent off-desktop, so the app-side `sendWhatsappAuto`
// degrades to { ok:false, status:'unsupported' } and its caller holds.
globalThis.__dunbarWhatsappSend = function whatsappSend(params) {
  const { phone, body } = params || {};
  try {
    return ipcRenderer.invoke('whatsapp-send', { phone, body });
  } catch (err) {
    return Promise.resolve({ ok: false, status: 'failed', code: 'failed', error: String(err) });
  }
};

// ── Shared-circle relay fetch bridge ─────────────────────────────────────────────────────────────
// The app's shared-circle relay client (dunbar-app/src/lib/shared-circles/relay-client.ts) makes
// HTTPS calls to the relay (thedunbar.app) to create circles + mint invites. Inside this <webview>
// those go through Chromium's network stack; on a network running a TLS-inspection proxy, Chromium
// rejects the proxy's re-signed cert and every relay call fails at TLS — so nothing ever persists and
// the user sees "Couldn't create the invite". The MAIN process (plain Node) uses the system trust
// store, so its fetch succeeds where the webview's does not (like curl/Node on the same machine).
// The app's `relay-fetch.ts` picks this up on web (Platform.OS === 'web' && !!window.__dunbarRelayFetch)
// and routes relay requests through here; main scopes it to the relay host so it can't be abused as a
// general proxy. Always resolves with a serializable envelope (never rejects); a transport failure
// comes back as status 0 + `error`, which the app maps to its normal best-effort failure.
globalThis.__dunbarRelayFetch = function relayFetch(url, init) {
  try {
    return ipcRenderer.invoke('relay-fetch', { url: String(url), init: init || {} });
  } catch (err) {
    return Promise.resolve({ ok: false, status: 0, statusText: '', body: '', error: String(err) });
  }
};

// ── LinkedIn geo-search bridge ("Friends who live in <place>") ────────────────────────────────────
// The app-view's rail button drives the DESKTOP LinkedIn geo-search + enrichment (Phase 3). Async
// (ipcRenderer.invoke, NOT sendSync) because a search navigates + scrapes and must never block the
// sql.js IPC channel. Main owns the isolated persist:linkedin surface, the scrape, the name-match and
// the `source:'location'` tag write; these are the app-view→main channels that were missing. Both
// always resolve (never reject) so the UI can degrade gracefully — a transport failure comes back as
// { ok:false, error } / { error }. STRICTLY user-initiated: the app calls these behind a button only.
globalThis.__dunbarLinkedinAuthOpen = function linkedinAuthOpen() {
  // Open (and show) the isolated LinkedIn login surface so the user can sign in ONCE; the session then
  // persists across launches. Resolves { ok, authenticated? } or { ok:false, error }.
  try {
    return ipcRenderer.invoke('linkedin-geo-auth-open');
  } catch (err) {
    return Promise.resolve({ ok: false, error: String(err) });
  }
};
globalThis.__dunbarLinkedinGeoSearch = function linkedinGeoSearch(placeName) {
  // Run ONE geo search for `placeName`; resolves the summary
  // { searched, geoUrn, scraped, matched, enriched, skipped, plan, needsAuth } — or { error }.
  try {
    return ipcRenderer.invoke('linkedin-geo-search', { placeName: String(placeName == null ? '' : placeName) });
  } catch (err) {
    return Promise.resolve({ error: String(err) });
  }
};

// ── Forward-geocode bridge (Where place search) ───────────────────────────────────────────────────
// The Where map flies to a typed place ("Calgary") by forward-geocoding the query. In this <webview>
// the app's default browser `fetch` to Nominatim is fragile (no settable User-Agent → throttling, a
// corp TLS-inspection proxy, CORS), so a place with no local pins often failed to resolve and the map
// never moved. Route it through MAIN, which uses Node `https` with a compliant User-Agent + the merged
// system CA set. The app's `forward-geocode.ts` picks this up on the desktop shell (isDesktopShell() &&
// !!window.__dunbarForwardGeocode) and prefers it over `fetch`. Always resolves (never rejects) — a
// failure comes back as null, which the app treats exactly like a failed fetch.
globalThis.__dunbarForwardGeocode = function forwardGeocode(query) {
  try {
    return ipcRenderer.invoke('forward-geocode', String(query == null ? '' : query));
  } catch {
    return Promise.resolve(null);
  }
};

// ── Reverse-geocode bridge (Where rail coords→place name) ─────────────────────────────────────────
// The Where rail turns a focused pin's / viewport's COORDINATE into place names. In this <webview> the
// app's default browser `fetch` to Nominatim's `/reverse` is BLOCKED by CORS: the renderer is a web
// origin and `/reverse` sends no `Access-Control-Allow-Origin` header, so every lookup fails and the
// rail can't resolve a city. Route it through MAIN, which uses Node `https` (not subject to browser
// CORS) with a compliant User-Agent + the merged system CA set. The app's `reverse-geocode.ts` picks
// this up on the desktop shell (isDesktopShell() && !!window.__dunbarReverseGeocode) and prefers it
// over `fetch`, then runs its OWN `parseReverseGeocode` on the raw payload. Always resolves (never
// rejects) — a failure comes back as null, which the app treats exactly like a failed fetch.
globalThis.__dunbarReverseGeocode = function reverseGeocode(coord) {
  const lat = coord && typeof coord === 'object' ? coord.lat : undefined;
  const lng = coord && typeof coord === 'object' ? coord.lng : undefined;
  try {
    return ipcRenderer.invoke('reverse-geocode', { lat, lng });
  } catch {
    return Promise.resolve(null);
  }
};

// ── Request-info capabilities bridge (link vs. text-back) ─────────────────────────────────────────
// The app's "Request updated information" flow branches on whether this Mac can auto-import a TEXTED
// reply (Path 2): that needs Full Disk Access (to read chat.db) AND an available on-device LLM
// provider. Main resolves both; the app's `assistant-capabilities.ts` reads this on the desktop shell
// (isDesktopShell() && !!window.__dunbarCapabilities) to decide whether to offer the text-back option.
// Async (invoke, never sendSync) so a provider availability probe can't block the sql.js channel.
// Always resolves (never rejects) with { fda, llm, textBackEnabled }; a failure degrades to link-only.
globalThis.__dunbarCapabilities = {
  get() {
    try {
      return ipcRenderer.invoke('app-capabilities');
    } catch (err) {
      return Promise.resolve({ fda: false, llm: false, textBackEnabled: false, error: String(err) });
    }
  },
};

// ── Contacts write-back opt-in bridge (first manual edit → "Let Dunbar update my Contacts") ────────
// The FIRST time the user manually edits a write-back field (name/phone/email/mailing address) on the
// desktop, the app-view shows a one-time modal offering to keep the matching Mac Contacts card updated.
// "Enable" calls __dunbarEnableContactsWriteback(), which turns the toggle ON through main's shared
// enable path (contacts-writeback-enable-from-app → the SAME logic as the Settings toggle) and triggers
// the lazy Contacts permission request. __dunbarContactsWritebackState() lets the app gate the modal so
// it never shows when write-back is already on. Both are async (invoke, never sendSync) and always
// resolve (never reject) so the app degrades cleanly. Absent off-desktop, so the modal never shows on
// mobile / standalone web (the app-side wrapper no-ops when the channel is missing).
globalThis.__dunbarEnableContactsWriteback = function enableContactsWriteback() {
  try {
    return ipcRenderer.invoke('contacts-writeback-enable-from-app');
  } catch (err) {
    return Promise.resolve({ enabled: false, error: String(err) });
  }
};
globalThis.__dunbarContactsWritebackState = function contactsWritebackState() {
  try {
    return ipcRenderer.invoke('contacts-writeback-get-state');
  } catch (err) {
    return Promise.resolve({ enabled: false, authStatus: 'error', error: String(err) });
  }
};

// AUTOMATIC write-back: once write-back is enabled + authorized, the app fires this right after it
// saves a name/phone/email/mailing-address edit so the matching Mac Contacts card updates silently
// (no "Sync my edits" click). Main only SCHEDULES a debounced, per-person pass and gates it on
// enabled+authorized — it never prompts for permission — so this is safe to fire unconditionally on
// desktop. Async (invoke, never sendSync) and always resolves (never rejects); absent off-desktop so
// the app-side wrapper no-ops on mobile / standalone web.
globalThis.__dunbarSyncContactsWriteback = function syncContactsWriteback(personId) {
  try {
    return ipcRenderer.invoke('contacts-writeback-run-from-app', personId);
  } catch (err) {
    return Promise.resolve({ scheduled: false, error: String(err) });
  }
};

// ── Desktop Google Calendar OAuth bridge ─────────────────────────────────────────────────────────
// The app's "Connect Google Calendar" onPress uses expo-auth-session, which cannot run inside this
// <webview> (the iOS client's reversed-client-id custom-scheme redirect isn't valid on web, and the
// consent screen is opened via window.open, which our popup-less <webview> drops). On desktop the app
// detects this bridge (`window.__dunbarDesktop?.connectGoogleCalendar`) and calls it INSTEAD of
// promptAsync; main runs the loopback + PKCE Authorization-Code flow in the system browser and resolves
// { ok, accessToken, refreshToken, expiresIn }. The app then runs its SAME existing success path
// (importGoogleCalendar → saveCalendarRefreshToken → …). Async (invoke, never sendSync) so the
// user-scale consent flow can't block the sql.js IPC channel. Always resolves (never rejects): a
// cancel/deny/timeout/error comes back as { ok:false, error }. Absent off-desktop so the app-side
// desktop branch is simply skipped on mobile / standalone web.
globalThis.__dunbarDesktop = {
  connectGoogleCalendar() {
    try {
      return ipcRenderer.invoke('gcal-connect');
    } catch (err) {
      return Promise.resolve({ ok: false, error: String(err) });
    }
  },
};

// ── Immediate guest→host signal (webview ipc-message) ────────────────────────────────────────────
// A synchronous, EVENT-based channel (not polling) so the host renderer can react to a guest event the
// instant it fires. Used by dunbar-app's /person-overlay route (web) to announce that the drawer is
// starting to dismiss (React Navigation `beforeRemove`) BEFORE the underlying tab (Circles) repaints
// inside the still-fronted webview — the host hides the webview immediately (opacity:0) so no Circles
// frame flashes over the Assistant. `ipcRenderer.sendToHost` targets the embedding <webview> host page,
// which listens via `wv.addEventListener('ipc-message', …)` (see mountAppView in renderer.js). The
// polled `window.__dunbarOverlayDismissing` flag remains the fallback if this bridge is ever missing.
globalThis.__dunbarNotifyHost = function notifyHost(message) {
  try {
    ipcRenderer.sendToHost('dunbar-guest', String(message == null ? '' : message));
  } catch {
    /* host bridge unavailable — the polled __dunbarOverlayDismissing flag still covers it */
  }
};

// ── External URL schemes (Text / Call / Email / Maps) ────────────────────────────────────────────
// The app's "Text" action calls react-native-web's Linking.openURL('sms:…'), which dispatches via
// `window.open(...)`. Our host embeds the app in a <webview> WITHOUT `allowpopups`, so Chromium drops
// that window.open before Electron's setWindowOpenHandler can ever see it — the button silently does
// nothing. We run with contextIsolation:false, so this preload's `window` IS the app's window; we
// override window.open to catch OS-handled schemes and forward them to main (→ shell.openExternal),
// which launches the real macOS app (Messages / dialer / Mail / Maps). A capture-phase click handler
// covers any real <a href="sms:…"> anchors too. In-app (loopback / same-origin) navigation is untouched.
const EXTERNAL_SCHEME_RE =
  /^(sms|imessage|whatsapp|tel|facetime|facetime-audio|mailto|maps|geo|x-apple\.systempreferences):/i;

function handOffExternal(rawUrl, via) {
  const url = String(rawUrl || '').trim();
  // Forward, for opening via the OS (→ shell.openExternal), three cases:
  //  1. custom OS schemes (sms:/imessage:/mailto:/…),
  //  2. the narrow Gmail/Outlook WEB-COMPOSE allowlist (http(s), but must reach the OS browser), and
  //  3. any EXTERNAL http(s) link (a link a friend put in a message, a link-preview card) — its host
  //     isn't our loopback app origin, so it's a real web link, not in-app navigation.
  // All three are http(s)/scheme URLs a popup-less <webview> would otherwise DROP (window.open returns
  // null, setWindowOpenHandler never fires) → the click silently no-ops. In-app navigation never uses
  // window.open, and loopback / same-origin http(s) is excluded, so genuine app routing is untouched.
  const appOrigin = (globalThis.location && globalThis.location.origin) || null;
  if (!EXTERNAL_SCHEME_RE.test(url) && !isMailComposeUrl(url) && !isExternalHttpUrl(url, appOrigin)) {
    return false;
  }
  console.log(`[dunbar] external url (${via}) ->`, url);
  try {
    ipcRenderer.send('dunbar-open-external', url);
  } catch (err) {
    console.log('[dunbar] failed to forward external scheme:', String(err));
  }
  return true;
}

const nativeWindowOpen = typeof globalThis.open === 'function' ? globalThis.open.bind(globalThis) : null;
globalThis.open = function dunbarWindowOpen(url, target, features) {
  if (handOffExternal(url, 'window.open')) return null;
  return nativeWindowOpen ? nativeWindowOpen(url, target, features) : null;
};

// Belt-and-suspenders: intercept clicks on real anchors pointing at an external scheme, before the
// app (or the browser) handles them. Capture phase so we win regardless of app-level handlers.
globalThis.addEventListener(
  'click',
  (event) => {
    const anchor = event.target && event.target.closest && event.target.closest('a[href]');
    if (!anchor) return;
    if (handOffExternal(anchor.getAttribute('href'), 'anchor click')) {
      event.preventDefault();
    }
  },
  true,
);

// Spike diagnostics: surface any renderer error to the main terminal (console-message forwards it).
globalThis.addEventListener('error', (e) => {
  console.log('[appview:error]', e.message, e.filename, e.lineno, e.error && e.error.stack);
});
globalThis.addEventListener('unhandledrejection', (e) => {
  console.log('[appview:rejection]', e.reason && (e.reason.stack || e.reason.message || String(e.reason)));
});

// ── Performance diagnostics probe (opt-in: DUNBAR_PROFILE=1) ─────────────────────────────────────
// Both CPU spikes Dunbar has hit lived in THIS renderer, and from the main process they look identical:
// "a renderer is at 100%". From in here Chromium will name the problem — a `longtask` PerformanceObserver
// reports every >50ms main-thread block, and a wrapped requestAnimationFrame catches the self-
// rescheduling loop shape. Reports go to main over `dunbar-diag` and land in the session log.
//
// Installed ONLY when DUNBAR_PROFILE=1 (see lib/diagnostics/config.js). With the flag off nothing is
// wrapped, no observer is created and no timer runs in the guest — the cost is one env read at preload.
try {
  const diagConfig = require('./lib/diagnostics/config').parseDiagnosticsConfig(process.env);
  if (diagConfig.enabled) {
    const { installRendererProbe } = require('./lib/diagnostics/rendererProbe');
    const probe = installRendererProbe({
      send: (payload) => ipcRenderer.send('dunbar-diag', payload),
      scope: globalThis,
      longTaskMsWarn: diagConfig.longTaskMsWarn,
      rafRatePerSecWarn: diagConfig.rafRatePerSecWarn,
      flushIntervalMs: diagConfig.flushIntervalMs,
    });
    console.log(`[profile] app-view probe installed: ${probe.installed.join(', ') || '(nothing supported)'}`);
  }
} catch (err) {
  console.log('[profile] app-view probe unavailable:', String(err));
}
