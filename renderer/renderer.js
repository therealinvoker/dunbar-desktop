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
  } else if (info && info.needsFullDiskAccess) {
    checkbox.checked = false;
    checkbox.disabled = true;
    li.append(badge('needs Full Disk Access', 'warn'));
  } else {
    // File missing (e.g. WhatsApp not installed/synced) → unavailable, not an error.
    checkbox.checked = false;
    checkbox.disabled = true;
    li.append(badge('unavailable', 'warn'));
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

refreshAvailability();
