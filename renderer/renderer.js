'use strict';

// Renderer: pure UI. All privileged work happens in main via the `window.dunbar` bridge.

// The four sources the checklist shows. iMessage + WhatsApp read a local DB (Phase 1); Instagram +
// Facebook are `archive` sources — the user picks a Meta "Download Your Information" ZIP/folder
// (Phase 2). Archive rows carry short guided steps for the "Request my data" flow.
const CATALOG = [
  { id: 'imessage', label: 'iMessage / SMS', kind: 'db' },
  { id: 'whatsapp', label: 'WhatsApp', kind: 'db' },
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
      'Request my data → Facebook Accounts Center → Download your information. ' +
      'Pick Messages, set format to JSON (not HTML) and date range to All time, then request.',
  },
];

const els = {
  sourceList: document.getElementById('source-list'),
  importMac: document.getElementById('import-mac'),
  mirrorPhone: document.getElementById('mirror-phone'),
  status: document.getElementById('status'),
  mirrorStatus: document.getElementById('mirror-status'),
  counts: document.getElementById('counts'),
  handoff: document.getElementById('handoff'),
  qr: document.getElementById('qr'),
  noLan: document.getElementById('no-lan'),
  deeplink: document.getElementById('deeplink'),
  syncDevices: document.getElementById('sync-devices'),
  syncDevicesStatus: document.getElementById('sync-devices-status'),
  mirrorHandoff: document.getElementById('mirror-handoff'),
  mirrorQr: document.getElementById('mirror-qr'),
  mirrorNoLan: document.getElementById('mirror-no-lan'),
  mirrorDeeplink: document.getElementById('mirror-deeplink'),
  fulldbLink: document.getElementById('fulldb-link'),
  fulldbSync: document.getElementById('fulldb-sync'),
  fulldbStatus: document.getElementById('fulldb-status'),
  suppressionsSync: document.getElementById('suppressions-sync'),
  fdaIndicator: document.getElementById('fda-indicator'),
  fdaGrant: document.getElementById('fda-grant'),
  fdaNote: document.getElementById('fda-note'),
};

// The embedded app <webview>, shared across the shell so the full-DB sync can reload it after a
// hydrate (assigned by initShell once the guest is dom-ready).
let appWebview = null;
let appWebviewReady = false;
function reloadAppView() {
  if (appWebview && appWebviewReady) appWebview.reload();
}

// id -> availability info from the last checkSources() probe (DB sources only).
let availabilityById = {};
// App-wide Full Disk Access state. FDA is a single macOS (TCC) permission for this process, NOT
// per-source, and it's decided in main by probing DEFINITIVELY TCC-gated paths (Safari / Messages /
// the TCC store) — never an app source DB. That matters because WhatsApp's group container reads
// WITHOUT FDA, so "any source readable ⇒ granted" false-positives. We never render contradictory
// per-source "grant FDA" buttons; one section-level control governs the whole group.
let fdaGranted = false;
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

  // Readable-app but this source is unreadable → it simply has no usable DB on this Mac (empty or
  // absent chat.db / WhatsApp not synced). This is the case the old code mislabeled as "needs FDA".
  checkbox.checked = false;
  checkbox.disabled = true;
  const msg = src.id === 'imessage' ? 'No Messages database found' : 'Not installed or synced';
  li.append(badge(msg, 'warn'));
}

/**
 * The user clicked "Grant Full Disk Access…" on a local-DB row. Re-probe readability in main; if
 * it's an FDA gate, main opens the FDA pane ONCE for this click. Update the row + guidance to match
 * the fresh state. Never opens the pane on its own — only this explicit click can.
 */
async function onRequestSource(id) {
  const label = (CATALOG.find((s) => s.id === id) || {}).label || id;
  els.status.textContent = `Checking ${label} access…`;
  try {
    const info = await window.dunbar.requestSource(id);
    availabilityById[id] = info;
    if (info.reason === 'granted') {
      els.status.textContent = `${label} is ready.`;
    } else if (info.reason === 'not-installed') {
      els.status.textContent = `${label} isn't installed or synced on this Mac.`;
    } else {
      // fda-missing. In dev (npm start) FDA is attributed to the RESPONSIBLE PARENT process — the
      // terminal that launched the app, not a "Dunbar Desktop" entry (which only exists once packaged).
      els.status.textContent = info.openedFda
        ? 'Opened Full Disk Access — enable the app you launched Dunbar from (your terminal in development, or “Dunbar” once installed), then relaunch.'
        : 'Open Privacy & Security → Full Disk Access and enable the app you launched Dunbar from (your terminal in development, or “Dunbar” once installed), then relaunch.';
    }
    await refreshFda();
    renderFdaSection();
    renderSources();
    setActionsEnabled();
  } catch (err) {
    els.status.textContent = `Couldn't check access: ${err && err.message ? err.message : err}`;
  }
}

/**
 * Enable the "Import to Dunbar" action once at least one source is readable / an archive is picked.
 * "Mirror to my phone" is NOT gated on sources — it serves the live app database (Phase 2 full-DB
 * sync), which always exists — so it stays enabled.
 */
function setActionsEnabled() {
  const anyReady =
    Object.values(availabilityById).some((s) => s.available) ||
    Object.keys(pickedArchives).length > 0;
  els.importMac.disabled = !anyReady;
  return anyReady;
}

function renderArchiveRow(li, checkbox, src) {
  li.classList.add('archive');
  const picked = pickedArchives[src.id];
  checkbox.disabled = !picked; // can't include until a valid archive is parsed
  checkbox.checked = Boolean(picked);
  // A parsed archive only lands in `pickedArchives` when count > 0 (empty archives are rejected in
  // onPickArchive), so a picked archive is always a success → green 'ok' badge (sage token). Nothing
  // picked yet stays neutral. Errors surface in the status line / the separate HTML-warn badge below.
  li.append(
    picked
      ? badge(`${picked.count} people from archive`, 'ok')
      : badge('no archive yet'),
  );
  // Meta's DEFAULT export is HTML; it imports but is parsed best-effort. Nudge toward JSON.
  if (picked && picked.format === 'html') {
    li.append(badge('HTML export — JSON is more reliable', 'warn'));
  }

  const actions = document.createElement('div');
  actions.className = 'source-actions';
  actions.append(
    button('I have the ZIP', 'secondary', () => onPickArchive(src.id)),
    button('Request my data', 'ghost', () => window.dunbar.openExportUrl(src.id)),
  );

  const steps = document.createElement('p');
  steps.className = 'steps';
  steps.textContent = src.steps;

  // Archive rows stack the header row above the actions + guided steps.
  const wrap = document.createElement('div');
  wrap.className = 'archive-body';
  wrap.append(actions, steps);
  li.append(wrap);
}

function renderSources() {
  els.sourceList.replaceChildren();
  for (const src of CATALOG) {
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

    li.append(checkbox, label);

    if (src.kind === 'archive') renderArchiveRow(li, checkbox, src);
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

async function refreshAvailability() {
  try {
    const sources = await window.dunbar.checkSources();
    availabilityById = Object.fromEntries(sources.map((s) => [s.id, s]));
  } catch {
    availabilityById = {};
  }
  await refreshFda();
  renderFdaSection();
  renderSources();
  const anyReady = setActionsEnabled();
  if (!anyReady) {
    els.status.textContent = 'No readable sources yet — connect a source or pick an archive.';
  }
}

function renderCounts(result) {
  els.counts.replaceChildren();
  const labelFor = (id) => (CATALOG.find((s) => s.id === id) || {}).label || id;
  for (const s of result.perSource) {
    const li = document.createElement('li');
    if (s.fromArchive) {
      const note = s.format === 'html' ? ' (HTML export — JSON is more reliable)' : '';
      li.textContent = `${labelFor(s.id)}: ${s.count} people from archive${note}`;
    } else if (s.available) {
      li.textContent = `${labelFor(s.id)}: ${s.count} 1:1 handles`;
    } else {
      li.textContent = `${labelFor(s.id)}: unavailable, skipped`;
    }
    els.counts.append(li);
  }
  const total = document.createElement('li');
  total.textContent = `→ ${result.people} people (${result.rows} rows).`;
  els.counts.append(total);
}

function renderHandoff(result) {
  els.handoff.hidden = false;
  if (result.deepLink && result.qrDataUrl) {
    els.qr.src = result.qrDataUrl;
    els.qr.hidden = false;
    els.noLan.hidden = true;
    els.deeplink.textContent = result.deepLink;
  } else {
    // No LAN address: CSV still written, but nothing to scan.
    els.qr.hidden = true;
    els.noLan.hidden = false;
    els.deeplink.textContent = '';
  }
}

// PRIMARY desktop action: read the selected Mac sources and import them straight into THIS app's DB.
// The host reads + merges via the helper (import-from-mac) and hands the CSV text to the embedded app
// (guest __dunbarImportCsv → importCsvText), then reloads the app view so Circles/Today reflect it.
// No QR, no phone — the desktop reads the Mac directly.
async function onImportFromMac() {
  const enabled = selectedDbSources();
  const archives = selectedArchives();
  if (enabled.length === 0 && archives.length === 0) {
    els.status.textContent = 'Select at least one source or pick an archive.';
    return;
  }
  if (!appWebview || !appWebviewReady) {
    els.status.textContent = 'The app view is still loading — try again in a moment.';
    return;
  }
  els.importMac.disabled = true;
  els.status.textContent = 'Reading this Mac and importing into Dunbar…';
  try {
    const result = await window.dunbar.importFromMac({ enabled, archives });
    renderCounts(result);
    // Hand the merged CSV to the embedded app to run the exact same import pipeline the phone uses,
    // then await its {added, updated}. The guest bridge returns the promise; executeJavaScript resolves
    // with its value.
    const csvLiteral = JSON.stringify(result.csv);
    const imported = await appWebview.executeJavaScript(
      `window.__dunbarImportCsv ? window.__dunbarImportCsv(${csvLiteral}) : null`,
    );
    if (imported && (imported.added || imported.updated)) {
      els.status.textContent = `Imported ✓ — ${imported.added} added, ${imported.updated} updated. Refreshing…`;
      reloadAppView();
    } else if (imported) {
      els.status.textContent = 'Imported ✓ — no new people (already up to date).';
    } else {
      els.status.textContent = 'Read this Mac, but the app view import bridge wasn’t ready.';
    }
  } catch (err) {
    els.status.textContent = `Import failed: ${err && err.message ? err.message : err}`;
  } finally {
    els.importMac.disabled = false;
  }
}

// Which outbound flow owns the single shared LAN server + the 'handoff-done' push right now, so we can
// route the completion message to the correct status line ('sync' = Sync devices, 'mirror' = the
// destructive Advanced replace). Only one outbound server runs at a time (see main.js).
let activeOutbound = null;

// Render the destructive replace flow's OWN QR (kept separate from the Sync devices QR above).
function renderMirrorHandoff(result) {
  els.mirrorHandoff.hidden = false;
  if (result.deepLink && result.qrDataUrl) {
    els.mirrorQr.src = result.qrDataUrl;
    els.mirrorQr.hidden = false;
    els.mirrorNoLan.hidden = true;
    els.mirrorDeeplink.textContent = result.deepLink;
  } else {
    els.mirrorQr.hidden = true;
    els.mirrorNoLan.hidden = false;
    els.mirrorDeeplink.textContent = '';
  }
}

// PRIMARY device-to-device action: "Sync devices" (non-destructive union). Serve THIS Mac's DB as the
// JSON snapshot (mode=syncdevices) and show a QR; the phone scans it and its /import screen pulls the
// snapshot, UNIONS it with the phone's DB (dedupe, keep-deleted-hidden, ask only on circle conflicts),
// and applies the result. Afterward the phone holds the combined data; the user copies it back to this
// Mac with "Copy combined data to this Mac" below (a plain full-DB pull, since the phone is now a
// superset). Nothing is deleted or duplicated on either side.
async function onSyncDevices() {
  els.syncDevices.disabled = true;
  els.syncDevicesStatus.textContent = 'Preparing this Mac’s data and building the phone code…';
  els.handoff.hidden = true;
  try {
    const result = await window.dunbar.syncDevicesServe();
    activeOutbound = 'sync';
    renderHandoff(result);
    els.syncDevicesStatus.textContent = result.deepLink
      ? 'Ready — scan the QR with your iPhone Camera. Your phone combines both, then brings this Mac to match automatically.'
      : 'Prepared the data, but no Wi-Fi/LAN address was found — connect to Wi-Fi and try again.';
  } catch (err) {
    els.syncDevicesStatus.textContent = `Sync failed: ${err && err.message ? err.message : err}`;
  } finally {
    els.syncDevices.disabled = false;
  }
}

// ADVANCED (outbound, destructive): mirror THIS Mac's WHOLE Dunbar database to the phone (Phase 2
// full-DB sync). We start a single-use LAN server serving the desktop's dunbar.db and show a QR; the
// phone scans it and its /import screen pulls the DB via mode=fulldb — replacing the phone's data with
// this Mac's. Not tied to source selection (it's the live app DB, not a fresh source read).
async function onMirrorToPhone() {
  // DESTRUCTIVE: mirroring REPLACES the phone's entire database (contacts, circles, notes,
  // touchpoints). Gate it behind an explicit confirmation so it's never a one-click accident, clearly
  // separated from the routine, additive "Import to Dunbar" / delta flow. (For ongoing imports the
  // user should use a regular source import, which only ADDS/ENRICHES people on the phone.)
  const ok = window.confirm(
    'Replace ALL data on your phone with this Mac’s database?\n\n' +
      'This ERASES the contacts, circles, notes, and touchpoints on your phone and replaces them with ' +
      'this Mac’s. There’s no undo. Use this only to set up a fresh phone.\n\n' +
      'To just add people from a source, cancel and use “Import to Dunbar” instead.',
  );
  if (!ok) {
    els.mirrorStatus.textContent = 'Cancelled — your phone’s data was left untouched.';
    return;
  }
  els.mirrorPhone.disabled = true;
  els.mirrorStatus.textContent = 'Preparing this Mac’s database and building the phone code…';
  els.mirrorHandoff.hidden = true;
  try {
    const result = await window.dunbar.mirrorFullDbToPhone();
    activeOutbound = 'mirror';
    renderMirrorHandoff(result);
    els.mirrorStatus.textContent = result.deepLink
      ? 'Ready — scan the QR with your iPhone Camera. Your phone will mirror this Mac’s database.'
      : 'Prepared the database, but no Wi-Fi/LAN address was found — connect to Wi-Fi and try again.';
  } catch (err) {
    els.mirrorStatus.textContent = `Mirror failed: ${err && err.message ? err.message : err}`;
  } finally {
    els.mirrorPhone.disabled = false;
  }
}

// The single-use server tears down after the phone fetches (or times out); reflect that on whichever
// outbound flow started it.
window.dunbar.onHandoffDone(({ reason }) => {
  const isMirror = activeOutbound === 'mirror';
  const statusEl = isMirror ? els.mirrorStatus : els.syncDevicesStatus;
  if (reason === 'converged') {
    // Sync devices closed loop: `onSyncDevicesConverged` already set the success status + reloaded.
    // Nothing to do here (this only fires for the sync flow, never the mirror).
  } else if (reason === 'fetched') {
    statusEl.textContent = isMirror
      ? 'Sent ✓ — mirrored on your phone.'
      : 'Combined on your phone ✓.';
  } else {
    statusEl.textContent = 'Phone code timed out — tap the button again to make a new one.';
  }
  activeOutbound = null;
});

els.importMac.addEventListener('click', onImportFromMac);
els.syncDevices.addEventListener('click', onSyncDevices);
els.mirrorPhone.addEventListener('click', onMirrorToPhone);

// Single app-wide "Grant Full Disk Access…" control for the local-import section. FDA is one
// process-level macOS permission, so we open the pane via any FDA-gated source; the window-focus
// re-probe flips the whole section to the green granted indicator once access is returned.
els.fdaGrant.addEventListener('click', () => onRequestSource('imessage'));

// Sync devices — DESKTOP AS THE PULLER (phone shows the link; this Mac initiates). NON-destructive:
// Node pulls the phone's JSON snapshot, the app-view unions it with this Mac's DB (SAME merge engine +
// CircleConflictResolver as the phone) and applies it, then we ask the phone to converge by pulling the
// now-merged snapshot back — so BOTH devices end at the union from one paste. The destructive full-DB
// replace lives only in the Advanced disclosure below; this routine path never overwrites anything.
async function onSyncDevicesPull() {
  const link = (els.fulldbLink.value || '').trim();
  if (!link) {
    els.fulldbStatus.textContent = 'Paste the dunbar:// link from your phone first.';
    return;
  }
  if (!appWebview || !appWebviewReady) {
    els.fulldbStatus.textContent = 'The app view is still loading — try again in a moment.';
    return;
  }
  els.fulldbSync.disabled = true;
  els.fulldbStatus.textContent = 'Reading your phone and combining…';
  try {
    // 1) Node pulls the phone's snapshot (the webview can't CORS-fetch the phone).
    const { snapshotJson, peer } = await window.dunbar.syncDevicesPull({ link });
    // 2) Hand it to the app-view bridge, which merges + shows the CircleConflictResolver in-app and
    //    applies the union to appdb. executeJavaScript resolves with the returned promise's value, so
    //    this awaits until the user has resolved any conflicts.
    const jsonLiteral = JSON.stringify(snapshotJson);
    const stats = await appWebview.executeJavaScript(
      `window.__dunbarSyncDevices ? window.__dunbarSyncDevices(${jsonLiteral}) : null`,
    );
    if (!stats) {
      els.fulldbStatus.textContent = 'Pulled your phone, but the app view sync bridge wasn’t ready. Try again.';
      return;
    }
    // 3) Return hop: serve this Mac's merged snapshot and ask the phone to pull it so it converges too.
    els.fulldbStatus.textContent = 'Combined on this Mac ✓ — bringing your phone to match…';
    const converge = await window.dunbar.syncDevicesConvergePeer(peer);
    els.fulldbStatus.textContent = converge && converge.ok
      ? `Both devices combined ✓ — ${stats.peopleMerged} people here. Reloading…`
      : `Combined on this Mac ✓ (${stats.peopleMerged} people). Couldn’t reach your phone to finish — open Sync devices there and paste this Mac’s link. Reloading…`;
    reloadAppView();
  } catch (err) {
    els.fulldbStatus.textContent = `Combine failed: ${err && err.message ? err.message : err}`;
  } finally {
    els.fulldbSync.disabled = false;
  }
}
els.fulldbSync.addEventListener('click', onSyncDevicesPull);

// CLOSED LOOP (scan direction): the Mac showed the QR, the phone merged, then called this Mac's
// /sync-converge; main pulled the phone's union and hydrated appdb. Reflect it + reload the app view so
// both devices now show the combined data — no manual "copy back" step needed.
window.dunbar.onSyncDevicesConverged((data) => {
  if (data && data.error) {
    els.syncDevicesStatus.textContent =
      'Combined on your phone ✓, but bringing it back to this Mac failed — paste your phone’s link below to finish.';
    return;
  }
  const counts = (data && data.counts) || {};
  els.syncDevicesStatus.textContent = `Both devices combined ✓ — ${counts.people ?? ''} people here. Reloading…`;
  reloadAppView();
});

// Re-check readability when the user returns to the window (e.g. after granting FDA in Settings and
// relaunching, or just tabbing back). This ONLY re-probes + updates the UI/guidance — it never opens
// the FDA pane, so returning to the app can't trigger a settings-jump loop.
window.addEventListener('focus', () => {
  refreshAvailability();
});

refreshAvailability();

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

  navtabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      // A left-nav click always returns to the app view: dismiss the Connections screen if it's open
      // (so it can't stay layered on top / block interaction), then navigate the app to the tab. The
      // guest's open-request counter is unchanged, so pollGuestState won't immediately reopen it.
      closeConnect();
      navigateApp(tab.dataset.route);
    });
  });

  // Daily-nudge deep link: main sends the route (e.g. `/(tabs)/today?focusPerson=<id>`) when a
  // notification is clicked. Dismiss any overlay and drive the app view to it, exactly like a tab.
  window.dunbar.onNavigateAppView((route) => {
    closeConnect();
    navigateApp(route);
  });

  // Highlight the active tab from the webview's current route (group-stripped, e.g. "/circles").
  function highlightActive(path) {
    if (typeof path !== 'string') return;
    navtabs.forEach((tab) => {
      const name = tab.dataset.name;
      const active = path === `/${name}` || path.endsWith(`/${name}`);
      tab.classList.toggle('active', active);
    });
  }

  // Guest→host: the last Connect-Sync open-request counter we've acted on. The app (guest) bumps
  // `window.__dunbarConnectSyncRequests` from Settings ▸ Connect sources; when it climbs past this we
  // open the overlay. Reset to 0 on each (re)load so a fresh guest window (counter back at 0) still
  // triggers — see the dom-ready handler.
  let lastConnectReq = 0;

  // Single guest poll: read the current route (for top-bar highlight) AND the Connect-Sync open
  // request in one round-trip. Opening Connect & Sync now lives ONLY here (Settings-driven) and in
  // no top-bar button.
  function pollGuestState() {
    if (!appWebview || !appWebviewReady) return;
    appWebview
      .executeJavaScript(
        '({ path: (window.__dunbarPathname || (location && location.pathname) || ""),' +
          ' connectReq: (window.__dunbarConnectSyncRequests || 0) })',
      )
      .then((state) => {
        if (!state) return;
        highlightActive(state.path);
        if (typeof state.connectReq === 'number' && state.connectReq > lastConnectReq) {
          lastConnectReq = state.connectReq;
          openConnect();
        }
      })
      .catch(() => {});
  }

  // ── Connections screen ──────────────────────────────────────────────────────────
  // The desktop connect SCREEN (full-window over the app view): import from THIS Mac
  // (Messages/WhatsApp/Instagram/Facebook + Full Disk Access), outbound "Mirror to my phone", and
  // inbound full-DB pull. It is opened only from the app's Settings ▸ Connect sources via the
  // guest→host counter above — there is no top-bar button. Dismissible via the close button or Escape.
  const overlay = document.getElementById('connect-overlay');
  function openConnect() {
    overlay.hidden = false;
    refreshAvailability(); // re-probe source readability each time the overlay opens
  }
  function closeConnect() {
    overlay.hidden = true;
  }
  // Host-side hook so the DUNBAR_OVERLAY QA screenshot path (main.js) can open the overlay now that
  // there's no button to click. Not part of the normal UX — Settings ▸ Connect sources is the entry.
  window.__dunbarOpenConnect = openConnect;
  document.getElementById('close-connect').addEventListener('click', closeConnect);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !overlay.hidden) closeConnect();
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
      // A fresh/reloaded guest window starts its request counter at 0; reset our watermark so the
      // next Settings tap (counter → 1) is seen as new even after a full-DB-sync reload.
      lastConnectReq = 0;
      pollGuestState();
    });
    wv.addEventListener('did-fail-load', (e) => {
      if (loading) loading.textContent = `App view failed to load (${e.errorCode}). Is the build present?`;
    });
    const frame = document.getElementById('app-frame') || viewApp;
    frame.appendChild(wv);
  }
  mountAppView();

  // Poll the guest for its route (top-bar highlight) and any Connect & Sync open request from Settings.
  setInterval(pollGuestState, 700);
})();
