'use strict';

// Thin integration layer over the dunbar-helper package. This is where the desktop app REUSES the
// helper's tested logic — it does NOT reimplement any of it. Every source read, contact merge, CSV
// write, and the LAN handoff comes straight from `dunbar-app/src/*` (installed via
// `file:../dunbar-helper`). Keeping this in one small, Electron-free module means the reuse wiring
// is unit-testable with node:test against the helper's own fixtures (see test/helper.test.js).

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { IMessageSource } = require('dunbar-app/src/sources/imessage');
const { WhatsAppSource } = require('dunbar-app/src/sources/whatsapp');
const { mergeContacts } = require('dunbar-app/src/pipeline');
const { ContactResolver } = require('dunbar-app/src/contacts');
const { writeCsv } = require('dunbar-app/src/csvWriter');
const {
  createHandoffServer,
  detectLanIPv4,
  generateToken,
  buildDeepLink,
} = require('dunbar-app/src/serve');

const DEFAULT_LOOKBACK_YEARS = 5;

// Ordered list of every source the UI shows. `enabled` sources are read now (Phase 1); `phase2`
// sources are rendered disabled in the UI (Instagram/Facebook archive import lands in Phase 2).
const SOURCE_CATALOG = [
  { id: 'imessage', label: 'iMessage / SMS', phase: 1 },
  { id: 'whatsapp', label: 'WhatsApp', phase: 1 },
  { id: 'instagram', label: 'Instagram', phase: 2 },
  { id: 'facebook', label: 'Facebook', phase: 2 },
];

// Factories for the Phase-1 (local-DB) sources only. `opts` lets tests point at fixture DBs.
const SOURCE_FACTORIES = {
  imessage: (opts = {}) => new IMessageSource(opts.chatDb),
  whatsapp: (opts = {}) => new WhatsAppSource(opts.whatsappDb),
};

/** The lookback cutoff Date (default 5 years), matching the CLI's window. */
function sinceDate(years = DEFAULT_LOOKBACK_YEARS) {
  return new Date(Date.now() - years * 365.25 * 24 * 60 * 60 * 1000);
}

function makeSource(id, opts = {}) {
  const factory = SOURCE_FACTORIES[id];
  return factory ? factory(opts) : null;
}

/**
 * Probe each Phase-1 source's availability WITHOUT reading any messages. Reuses each source's own
 * `isAvailable()` (read-only probe query). `exists` (does the DB file exist) lets the UI tell apart
 * "needs Full Disk Access" (file present but unreadable) from "not installed / not synced" (WhatsApp
 * DB absent). Never throws.
 *
 * @returns {Array<{ id, label, available, exists, dbPath, needsFullDiskAccess }>}
 */
function checkSources(opts = {}) {
  return Object.keys(SOURCE_FACTORIES).map((id) => {
    const label = (SOURCE_CATALOG.find((s) => s.id === id) || {}).label || id;
    const source = makeSource(id, opts);
    let available = false;
    try {
      available = source.isAvailable();
    } catch {
      available = false;
    }
    let exists = false;
    try {
      exists = fs.existsSync(source.dbPath);
    } catch {
      exists = false;
    }
    // A DB that exists but can't be read is the classic Full Disk Access symptom.
    return { id, label, available, exists, dbPath: source.dbPath, needsFullDiskAccess: exists && !available };
  });
}

/**
 * Run the full Phase-1 pipeline: read the enabled+available sources, merge by person, write the CSV
 * to a temp path, and start the single-use LAN handoff server. Returns everything the UI needs to
 * render the QR / deep link plus the live server handle and its `done` promise.
 *
 * All heavy lifting is the helper's: fetchContacts → mergeContacts → writeCsv → createHandoffServer.
 * The deep-link + serve contract is byte-for-byte the helper's (dunbar://import?host&port&token →
 * GET /messages.csv?token=…), so the phone's existing scanner works unchanged.
 *
 * @param {object} [o]
 * @param {string[]} [o.enabled]   Source ids to read (default both Phase-1 sources).
 * @param {number} [o.years]       Lookback window in years (default 5).
 * @param {object} [o.opts]        Per-source DB path overrides ({ chatDb, whatsappDb }) for fixtures.
 * @param {ContactResolver} [o.resolver]  Injected resolver (tests pass a fixture-backed one).
 * @param {string} [o.csvPath]     Output CSV path override (default a temp file).
 * @param {number} [o.timeoutMs]   Handoff idle timeout override.
 */
async function runSync({
  enabled = ['imessage', 'whatsapp'],
  years = DEFAULT_LOOKBACK_YEARS,
  opts = {},
  resolver,
  csvPath,
  timeoutMs,
} = {}) {
  const since = sinceDate(years);
  // `null` → auto-discover the AddressBook (also FDA-gated, but degrades to raw handles). Tests
  // inject an explicit resolver so name-merge is deterministic without touching the real Contacts.
  const contactResolver = resolver !== undefined ? resolver : new ContactResolver(null);

  const perSource = [];
  const allContacts = [];
  for (const id of enabled) {
    const source = makeSource(id, opts);
    if (!source) {
      perSource.push({ id, available: false, count: 0 });
      continue;
    }
    let available = false;
    try {
      available = source.isAvailable();
    } catch {
      available = false;
    }
    if (!available) {
      perSource.push({ id, available: false, count: 0 });
      continue;
    }
    const contacts = source.fetchContacts(since);
    allContacts.push(...contacts);
    perSource.push({ id, available: true, count: contacts.length });
  }

  const people = mergeContacts(allContacts, contactResolver);
  const outPath = csvPath || path.join(os.tmpdir(), `dunbar-messages-${Date.now()}.csv`);
  const rows = writeCsv(people, outPath);

  const host = detectLanIPv4();
  const token = generateToken();
  const handoff = createHandoffServer({
    csvPath: outPath,
    token,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  const port = await handoff.start('0.0.0.0', 0);
  const deepLink = host ? buildDeepLink({ host, port, token }) : null;

  return {
    csvPath: outPath,
    rows,
    people: people.length,
    perSource,
    host,
    port,
    token,
    deepLink,
    server: handoff.server,
    done: handoff.done,
  };
}

module.exports = {
  DEFAULT_LOOKBACK_YEARS,
  SOURCE_CATALOG,
  SOURCE_FACTORIES,
  sinceDate,
  makeSource,
  checkSources,
  runSync,
};
