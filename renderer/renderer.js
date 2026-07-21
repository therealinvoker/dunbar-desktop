'use strict';

// Renderer: pure UI. All privileged work happens in main via the `window.dunbar` bridge.

// The four sources the checklist shows. iMessage + WhatsApp are functional in Phase 1; Instagram +
// Facebook are disabled placeholders for the Phase 2 archive importer.
const CATALOG = [
  { id: 'imessage', label: 'iMessage / SMS', phase: 1 },
  { id: 'whatsapp', label: 'WhatsApp', phase: 1 },
  { id: 'instagram', label: 'Instagram', phase: 2 },
  { id: 'facebook', label: 'Facebook', phase: 2 },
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

// id -> availability info from the last checkSources() probe.
let availabilityById = {};

function badge(text, kind) {
  const span = document.createElement('span');
  span.className = `badge${kind ? ' ' + kind : ''}`;
  span.textContent = text;
  return span;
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

    const label = document.createElement('label');
    label.className = 'label';
    label.setAttribute('for', checkbox.id);
    label.textContent = src.label;

    li.append(checkbox, label);

    if (src.phase === 2) {
      // Phase 2: shown but disabled.
      li.classList.add('disabled');
      checkbox.checked = false;
      checkbox.disabled = true;
      li.append(badge('coming in Phase 2 — archive import'));
    } else {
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
    els.sourceList.append(li);
  }
}

function selectedSources() {
  return [...els.sourceList.querySelectorAll('input[type="checkbox"]')]
    .filter((c) => c.checked && !c.disabled)
    .map((c) => c.dataset.sourceId);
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
  const anyReady = Object.values(availabilityById).some((s) => s.available);
  els.sync.disabled = !anyReady;
  if (!anyReady) {
    els.status.textContent = 'No readable sources yet.';
  }
}

function renderCounts(result) {
  els.counts.replaceChildren();
  const labelFor = (id) => (CATALOG.find((s) => s.id === id) || {}).label || id;
  for (const s of result.perSource) {
    const li = document.createElement('li');
    li.textContent = s.available
      ? `${labelFor(s.id)}: ${s.count} 1:1 handles`
      : `${labelFor(s.id)}: unavailable, skipped`;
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
  const enabled = selectedSources();
  if (enabled.length === 0) {
    els.status.textContent = 'Select at least one available source.';
    return;
  }
  els.sync.disabled = true;
  els.status.textContent = 'Reading messages and building CSV…';
  els.handoff.hidden = true;
  try {
    const result = await window.dunbar.syncToPhone({ enabled });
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
