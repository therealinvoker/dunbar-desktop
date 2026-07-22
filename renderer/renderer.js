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
      'Pick Messages, format JSON, then request. It arrives by email in a few hours — come back and pick the ZIP.',
  },
  {
    id: 'facebook',
    label: 'Facebook',
    kind: 'archive',
    steps:
      'Request my data → Facebook Accounts Center → Download your information. ' +
      'Pick Messages, format JSON, then request. It arrives by email in a few hours — come back and pick the ZIP.',
  },
];

const els = {
  sourceList: document.getElementById('source-list'),
  sync: document.getElementById('sync'),
  status: document.getElementById('status'),
  counts: document.getElementById('counts'),
  handoff: document.getElementById('handoff'),
  qr: document.getElementById('qr'),
  noLan: document.getElementById('no-lan'),
  deeplink: document.getElementById('deeplink'),
  fdaPanel: document.getElementById('fda-panel'),
  openFda: document.getElementById('open-fda'),
};

// id -> availability info from the last checkSources() probe (DB sources only).
let availabilityById = {};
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

function renderDbRow(li, checkbox, src) {
  const info = availabilityById[src.id];
  if (info && info.available) {
    checkbox.checked = true;
    li.append(badge('ready', 'ok'));
    return;
  }

  checkbox.checked = false;
  checkbox.disabled = true; // can't toggle until access is granted; the button below is the affordance

  // WhatsApp file simply absent → the native app isn't installed/synced. This is DISTINCT from an
  // FDA gate: opening settings wouldn't help, so we show its own message and no "Grant" button.
  const notInstalled =
    src.id === 'whatsapp' && info && !info.available && !info.exists && !info.needsFullDiskAccess;
  if (notInstalled) {
    li.append(badge('not installed or synced', 'warn'));
    return;
  }

  // FDA gate (DB present but unreadable, or iMessage). Offer a click that jumps to the FDA pane.
  li.append(badge('needs Full Disk Access', 'warn'));
  li.append(button('Grant Full Disk Access…', 'secondary', () => onRequestSource(src.id)));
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
      els.fdaPanel.hidden = true;
      els.status.textContent = `${label} is ready.`;
    } else if (info.reason === 'not-installed') {
      els.status.textContent = `${label} isn't installed or synced on this Mac.`;
    } else {
      // fda-missing
      els.fdaPanel.hidden = false;
      els.status.textContent = info.openedFda
        ? 'Opened Full Disk Access — add & enable Dunbar Desktop (or your terminal), then relaunch this app.'
        : 'Open Privacy & Security → Full Disk Access, enable Dunbar Desktop, then relaunch.';
    }
    renderSources();
    const anyReady =
      Object.values(availabilityById).some((s) => s.available) ||
      Object.keys(pickedArchives).length > 0;
    els.sync.disabled = !anyReady;
  } catch (err) {
    els.status.textContent = `Couldn't check access: ${err && err.message ? err.message : err}`;
  }
}

function renderArchiveRow(li, checkbox, src) {
  li.classList.add('archive');
  const picked = pickedArchives[src.id];
  checkbox.disabled = !picked; // can't include until a valid archive is parsed
  checkbox.checked = Boolean(picked);
  li.append(badge(picked ? `${picked.count} people from archive` : 'no archive yet'));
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
    els.sync.disabled = false;
  } catch (err) {
    els.status.textContent = `Couldn't read that archive: ${err && err.message ? err.message : err}`;
  }
}

async function refreshAvailability() {
  try {
    const sources = await window.dunbar.checkSources();
    availabilityById = Object.fromEntries(sources.map((s) => [s.id, s]));
    const needsFda = sources.some((s) => s.needsFullDiskAccess);
    els.fdaPanel.hidden = !needsFda;
  } catch {
    availabilityById = {};
  }
  renderSources();
  const anyReady =
    Object.values(availabilityById).some((s) => s.available) ||
    Object.keys(pickedArchives).length > 0;
  els.sync.disabled = !anyReady;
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
  total.textContent = `→ ${result.people} people written to CSV (${result.rows} rows).`;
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

async function onSync() {
  const enabled = selectedDbSources();
  const archives = selectedArchives();
  if (enabled.length === 0 && archives.length === 0) {
    els.status.textContent = 'Select at least one source or pick an archive.';
    return;
  }
  els.sync.disabled = true;
  els.status.textContent = 'Reading sources and building CSV…';
  els.handoff.hidden = true;
  try {
    const result = await window.dunbar.syncToPhone({ enabled, archives });
    renderCounts(result);
    renderHandoff(result);
    els.status.textContent = result.deepLink
      ? 'Ready — scan the QR on your phone.'
      : 'CSV ready, but no Wi-Fi/LAN address was found.';
  } catch (err) {
    els.status.textContent = `Sync failed: ${err && err.message ? err.message : err}`;
  } finally {
    els.sync.disabled = false;
  }
}

// The single-use server tears down after the phone fetches (or times out); reflect that.
window.dunbar.onHandoffDone(({ reason }) => {
  if (reason === 'fetched') {
    els.status.textContent = 'Sent ✓ — imported on your phone.';
  } else {
    els.status.textContent = 'Handoff timed out. Click “Sync to phone” to try again.';
  }
});

els.sync.addEventListener('click', onSync);
els.openFda.addEventListener('click', () => window.dunbar.openFullDiskAccess());

// Re-check readability when the user returns to the window (e.g. after granting FDA in Settings and
// relaunching, or just tabbing back). This ONLY re-probes + updates the UI/guidance — it never opens
// the FDA pane, so returning to the app can't trigger a settings-jump loop.
window.addEventListener('focus', () => {
  refreshAvailability();
});

refreshAvailability();

// ── Unified shell: tab switching + the embedded app <webview> ────────────────────
// The window hosts two panes — the real Dunbar app (Expo Web) and this Connect & Sync helper —
// switched by the top nav, so it reads as one cohesive product.
(function initShell() {
  const tabApp = document.getElementById('tab-app');
  const tabConnect = document.getElementById('tab-connect');
  const viewApp = document.getElementById('view-app');
  const viewConnect = document.getElementById('view-connect');

  function activate(which) {
    const isApp = which === 'app';
    tabApp.classList.toggle('active', isApp);
    tabConnect.classList.toggle('active', !isApp);
    tabApp.setAttribute('aria-selected', String(isApp));
    tabConnect.setAttribute('aria-selected', String(!isApp));
    viewApp.hidden = !isApp;
    viewConnect.hidden = isApp;
    // The helper re-probes source readability whenever it becomes visible.
    if (!isApp) refreshAvailability();
  }
  tabApp.addEventListener('click', () => activate('app'));
  tabConnect.addEventListener('click', () => activate('connect'));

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
    wv.addEventListener('dom-ready', () => loading && loading.remove());
    wv.addEventListener('did-fail-load', (e) => {
      if (loading) loading.textContent = `App view failed to load (${e.errorCode}). Is the build present?`;
    });
    viewApp.appendChild(wv);
  }
  mountAppView();
})();
