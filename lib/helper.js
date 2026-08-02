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
const { CalendarSource } = require('dunbar-app/src/sources/calendar');
const { IMAPSource, PROVIDER_PRESETS } = require('dunbar-app/src/sources/imap');
const { parseMetaArchive } = require('dunbar-app/src/sources/metaArchive');
const { mergeContacts } = require('dunbar-app/src/pipeline');
const {
  ContactResolver,
  listAddressBookPeople,
  addressbookDbPaths,
} = require('dunbar-app/src/contacts');
const { writeCsv, csvField } = require('dunbar-app/src/csvWriter');
const callHistory = require('./callHistory');
const {
  createHandoffServer,
  detectLanIPv4,
  generateToken,
  buildDeepLink,
} = require('dunbar-app/src/serve');
const { queryDb } = require('dunbar-app/src/sqlite');

const DEFAULT_LOOKBACK_YEARS = 5;

// Ordered list of every source the UI shows. Phase-1 sources read a local DB now; Phase-2 sources
// (Instagram/Facebook) are `archive` sources — the user picks a Meta "Download Your Information"
// ZIP/folder and we parse it name-keyed (no live DB / API).
const SOURCE_CATALOG = [
  { id: 'imessage', label: 'iMessage / SMS', phase: 1, kind: 'db' },
  { id: 'whatsapp', label: 'WhatsApp', phase: 1, kind: 'db' },
  // Phone calls read the Mac's Call History store read-only (Full-Disk-Access-gated, like the message
  // DBs). Unlike the message/archive sources it does NOT flow through mergeContacts — calls only
  // enrich/anchor EXISTING people (touchpoints), never create a person. So it is NOT a SOURCE_FACTORY;
  // availability comes from checkCallHistorySource and the import runs via lib/callHistory + appdb.
  { id: 'callhistory', label: 'Phone calls', phase: 1, kind: 'callhistory' },
  // Calendar reads the local macOS Calendar store read-only, exactly like the other local-DB
  // sources (Full-Disk-Access-gated). It behaves like a `db` source in the UI + pipeline.
  { id: 'calendar', label: 'Calendar', phase: 1, kind: 'db' },
  { id: 'instagram', label: 'Instagram', phase: 2, kind: 'archive' },
  { id: 'facebook', label: 'Facebook', phase: 2, kind: 'archive' },
  // Email is IMAP (headers-only) and needs credentials, so it isn't a local-DB probe — the UI
  // renders a "Connect" affordance and imports via the dedicated email path (buildEmailCsv).
  { id: 'email', label: 'Email', phase: 1, kind: 'email' },
];

// Factories for the local-DB sources only. `opts` lets tests point at fixture DBs. Email is NOT
// here — it has no local DB to probe and needs credentials (see buildEmailCsv).
const SOURCE_FACTORIES = {
  imessage: (opts = {}) => new IMessageSource(opts.chatDb),
  whatsapp: (opts = {}) => new WhatsAppSource(opts.whatsappDb),
  calendar: (opts = {}) => new CalendarSource(opts.calendarDb),
};

// The two archive platforms and the current Accounts Center "Download Your Information" deep links
// used by the "Request my data" button. These open in the user's default browser; they may redirect
// to the unified accountscenter.com sign-in.
const META_PLATFORMS = ['instagram', 'facebook'];
const META_DYI_URLS = {
  instagram: 'https://accountscenter.instagram.com/info_and_permissions/dyi/',
  facebook: 'https://accountscenter.facebook.com/info_and_permissions/dyi/',
};

/**
 * Parse a picked Meta DYI archive (.zip or unzipped folder) into merge-ready SourceContacts +
 * the detected `format`, straight from the helper's `parseMetaArchive`. Name-keyed; folds into the
 * same merge as the DB sources. Never throws — a bad/empty pick yields an empty list the caller can
 * surface. `format` is 'html' for Meta's default export (parsed best-effort) so the UI can warn.
 *
 * @returns {Promise<{ contacts: object[], format: 'json' | 'html' }>}
 */
async function parseArchive(platform, archivePath) {
  if (!META_PLATFORMS.includes(platform)) return { contacts: [], format: 'json' };
  try {
    return await parseMetaArchive(archivePath, platform);
  } catch {
    return { contacts: [], format: 'json' };
  }
}

/** The lookback cutoff Date (default 5 years), matching the CLI's window. */
function sinceDate(years = DEFAULT_LOOKBACK_YEARS) {
  return new Date(Date.now() - years * 365.25 * 24 * 60 * 60 * 1000);
}

function makeSource(id, opts = {}) {
  const factory = SOURCE_FACTORIES[id];
  return factory ? factory(opts) : null;
}

/**
 * True when `err` is a native addon LOAD failure (better-sqlite3 built for the wrong ABI, e.g. a
 * plain-Node build loaded under Electron, or vice-versa) rather than a data/permission error.
 *
 * This is the failure that silently masquerades as "No Messages database found": `isAvailable()`
 * catches the dlopen throw and returns `false`, so a perfectly present, readable chat.db looks
 * absent. We detect it so the UI can tell the user to REBUILD the driver instead of hunting a
 * non-existent Full Disk Access / missing-DB problem.
 */
function isNativeModuleError(err) {
  const msg = err && err.message ? err.message : String(err || '');
  const code = err && err.code ? String(err.code) : '';
  return (
    code === 'ERR_DLOPEN_FAILED' ||
    /NODE_MODULE_VERSION/i.test(msg) ||
    /was compiled against a different Node\.js version/i.test(msg) ||
    /dlopen/i.test(msg)
  );
}

/**
 * Probe each Phase-1 source's availability WITHOUT reading any messages. Reuses each source's own
 * `isAvailable()` (read-only probe query). `exists` (does the DB file exist) lets the UI tell apart
 * "needs Full Disk Access" (file present but unreadable) from "not installed / not synced" (WhatsApp
 * DB absent). Never throws.
 *
 * When a source's DB exists but `isAvailable()` returns false, we run a minimal `SELECT 1` probe to
 * capture the REAL underlying error. If that error is a native-driver LOAD failure (wrong-ABI
 * better-sqlite3 — the exact bug that makes a healthy chat.db report "No Messages database found"),
 * we surface it as `driverError` and do NOT flag `needsFullDiskAccess`, so the UI points the user at
 * the real fix (rebuild the driver) instead of a phantom permissions problem.
 *
 * @returns {Array<{ id, label, available, exists, dbPath, needsFullDiskAccess, driverError }>}
 */
function checkSources(opts = {}) {
  const dbSources = Object.keys(SOURCE_FACTORIES).map((id) => {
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

    // File present but unreadable: distinguish a broken native driver (real, actionable environment
    // error) from the classic Full Disk Access symptom. `SELECT 1` opens the DB and forces the
    // better-sqlite3 addon to load, so an ABI mismatch throws here where `isAvailable()` swallowed it.
    let driverError = null;
    if (exists && !available) {
      try {
        queryDb(source.dbPath, 'SELECT 1');
      } catch (err) {
        if (isNativeModuleError(err)) {
          driverError = err && err.message ? err.message : String(err);
        }
      }
    }

    // A DB that exists but can't be read is the classic Full Disk Access symptom — UNLESS the real
    // cause is a broken native driver, which is neither a permissions nor a missing-DB problem.
    return {
      id,
      label,
      available,
      exists,
      dbPath: source.dbPath,
      needsFullDiskAccess: exists && !available && !driverError,
      driverError,
    };
  });

  return [...dbSources, checkContactsSource(opts), checkCallHistorySource(opts)];
}

// The ordered ids of every local source the UI locks behind Full Disk Access (the DB sources plus
// Contacts + Call History). Kept next to the factories so lockedSources() and checkSources() stay in
// lockstep. 'callhistory' isn't a SOURCE_FACTORY (it never flows through mergeContacts), so it's listed
// explicitly alongside 'contacts'.
const FDA_GATED_SOURCE_IDS = [...Object.keys(SOURCE_FACTORIES), 'contacts', 'callhistory'];

/**
 * The pre-Full-Disk-Access availability snapshot: every local source reported as locked
 * (`needsFullDiskAccess: true`) WITHOUT touching a single byte of another app's data.
 *
 * This is the crux of collapsing the macOS permission flow to a SINGLE grant. `checkSources()`
 * probes the real DBs — Messages' chat.db, WhatsApp's/Calendar's Group Container, and the
 * AddressBook — and touching those app-data paths is exactly what fires macOS Sequoia's
 * `kTCCServiceSystemPolicyAppData` prompt ("Dunbar would like to access data from other apps").
 * Full Disk Access is a superset that suppresses that prompt, so the caller (main.js) probes FDA
 * first via definitively-gated paths (Safari / Messages / the TCC store — never an app container)
 * and, until FDA is granted, returns THIS snapshot so no source probe ever reaches another app's
 * data. Once FDA is granted the same reads succeed silently under the single grant.
 *
 * @returns {Array<{ id, label, available, exists, dbPath, needsFullDiskAccess, driverError }>}
 */
function lockedSources() {
  return FDA_GATED_SOURCE_IDS.map((id) => ({
    id,
    // Contacts has no SOURCE_CATALOG row (checkContactsSource hardcodes 'Contacts'), so mirror that.
    label: id === 'contacts' ? 'Contacts' : (SOURCE_CATALOG.find((s) => s.id === id) || {}).label || id,
    available: false,
    // We deliberately do NOT stat the file — `exists` is unknown pre-grant and the UI only needs
    // the locked state. dbPath is omitted so no filesystem path leaks before the user opts in.
    exists: false,
    dbPath: null,
    needsFullDiskAccess: true,
    driverError: null,
  }));
}

/**
 * Probe the local macOS Contacts (AddressBook) availability WITHOUT reading any cards — the Contacts
 * equivalent of a DB source's `checkSources` row. Reading AddressBook is Full-Disk-Access-gated (same
 * TCC permission as Messages), so we open each candidate `.abcddb` read-only with a trivial `SELECT 1`:
 *
 *   - at least one DB opens → `available: true` (the UI shows the same green "Ready" pill as Messages).
 *   - a DB exists on disk but none open → the classic FDA gate → `needsFullDiskAccess: true`.
 *   - the failure is a wrong-ABI better-sqlite3 load → surface `driverError` (rebuild), not an FDA hint.
 *
 * `opts.addressbookDbPaths` overrides discovery with explicit paths (tests pass a fixture); omitted →
 * auto-discover the real AddressBook via the helper's `addressbookDbPaths()`. Never throws.
 *
 * @returns {{ id, label, available, exists, needsFullDiskAccess, driverError }}
 */
function checkContactsSource(opts = {}) {
  let paths;
  try {
    paths =
      opts.addressbookDbPaths !== undefined ? opts.addressbookDbPaths : addressbookDbPaths();
  } catch {
    paths = [];
  }
  paths = Array.isArray(paths) ? paths : [];

  const exists = paths.some((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  // Open each candidate read-only: the trivial SELECT forces better-sqlite3 to open the file, so an
  // FDA gate (SQLITE_CANTOPEN) reads as "exists but unreadable" and a wrong-ABI addon throws a
  // recognisable native-module error. One readable DB is enough to call Contacts available.
  let available = false;
  let driverError = null;
  for (const p of paths) {
    try {
      queryDb(p, 'SELECT 1');
      available = true;
      driverError = null;
      break;
    } catch (err) {
      if (isNativeModuleError(err)) {
        driverError = err && err.message ? err.message : String(err);
      }
    }
  }

  return {
    id: 'contacts',
    label: 'Contacts',
    available,
    exists,
    needsFullDiskAccess: exists && !available && !driverError,
    driverError,
  };
}

/**
 * Probe the Mac's Call History availability WITHOUT reading any calls — the Phone-calls equivalent of a
 * DB source's checkSources row. Reading Call History is Full-Disk-Access-gated (same TCC permission as
 * Messages), so lib/callHistory.probeAvailability opens the store read-only with a trivial SELECT:
 *
 *   - it opens → `available: true` (the UI shows the same green "Ready" pill as Messages).
 *   - the file exists but won't open → the classic FDA gate → `needsFullDiskAccess: true`.
 *   - a wrong-ABI better-sqlite3 load → surface `driverError` (rebuild), not an FDA hint.
 *
 * `opts.callHistoryDb` overrides the path (tests point at a fixture). Never throws.
 *
 * @returns {{ id, label, available, exists, dbPath, needsFullDiskAccess, driverError }}
 */
function checkCallHistorySource(opts = {}) {
  const { available, exists, dbPath, driverError } = callHistory.probeAvailability(
    opts.callHistoryDb !== undefined ? { callHistoryDb: opts.callHistoryDb } : {},
  );
  return {
    id: 'callhistory',
    label: 'Phone calls',
    available,
    exists,
    dbPath,
    needsFullDiskAccess: exists && !available && !driverError,
    driverError,
  };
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
 * @param {string[]} [o.enabled]   DB source ids to read (default both Phase-1 sources).
 * @param {Array<{platform:string,path:string}>} [o.archives]  Meta DYI archives to fold in (Phase 2).
 * @param {number} [o.years]       Lookback window in years (default 5).
 * @param {object} [o.opts]        Per-source DB path overrides ({ chatDb, whatsappDb }) for fixtures.
 * @param {ContactResolver} [o.resolver]  Injected resolver (tests pass a fixture-backed one).
 * @param {string} [o.csvPath]     Output CSV path override (default a temp file).
 * @param {number} [o.timeoutMs]   Handoff idle timeout override.
 */
async function runSync({
  enabled = ['imessage', 'whatsapp'],
  archives = [],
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

  // Meta DYI archives (Instagram/Facebook) are name-keyed files, parsed separately then folded into
  // the SAME merge so all four sources land in one CSV / one QR.
  for (const { platform, path: archivePath } of archives) {
    const { contacts, format } = await parseArchive(platform, archivePath);
    allContacts.push(...contacts);
    perSource.push({
      id: platform,
      available: true,
      count: contacts.length,
      fromArchive: true,
      format,
    });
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

// The contacts CSV is a lean subset of the full handoff schema: name/phone/email plus the `source`
// tag, a stable `contact_id`, and the optional `photo` thumbnail. We deliberately OMIT
// message_count / last_contacted_at so the app treats an imported contact as a person with NO
// conversation signal (rather than inventing a fake epoch date) — the same semantics as the phone's
// Contacts connector. The app's importer maps by header name, so a header that carries only these
// columns is honoured verbatim; `contact_id` (the macOS Contacts ZUNIQUEID) lets a re-import match
// the SAME person even after the user corrected a phone/email inside Dunbar. Columns are
// append-only: `contact_id` is added at the END so an older importer that doesn't know it simply
// ignores the extra column. `mailing_address` is appended LAST (after contact_id) for the same
// reason: the app's spreadsheet importer already maps it into a person's `mailingAddress`
// (fill-empty / no-clobber, respecting a manually-edited address), matching the phone's Contacts
// importer that already imports each card's postal address — so a desktop-imported friend gets a
// geocodable home for the Where "Friends here" roster.
const CONTACTS_CSV_HEADER = [
  'name',
  'phone',
  'email',
  'source',
  'photo',
  'contact_id',
  'mailing_address',
];

/**
 * Build the CSV text for the local macOS Contacts (AddressBook), tagged `source=contacts`, reusing
 * the helper's `listAddressBookPeople` (same AddressBook read + photo-thumbnail pipeline the merge
 * resolver uses) and the helper's `csvField` quoting (byte-compatible with `writeCsv`). Returned as
 * text (not a temp file) so the desktop can hand it straight to the embedded app's `__dunbarImportCsv`
 * bridge — the SAME import path as the Mac→app handoff — with no extra file I/O.
 *
 * @param {object} [o]
 * @param {string[]} [o.dbPaths] Explicit AddressBook DB paths (tests pass a fixture); omitted →
 *   auto-discover the real AddressBook.
 * @returns {{ csv: string, count: number }} the CSV text and the number of contact rows written.
 */
function buildContactsCsv({ dbPaths } = {}) {
  const people = listAddressBookPeople(dbPaths === undefined ? null : dbPaths);
  let csv = CONTACTS_CSV_HEADER.map(csvField).join(',') + '\r\n';
  for (const p of people) {
    csv +=
      [p.name, p.phone, p.email, 'contacts', p.photo || '', p.contactId || '', p.mailingAddress || '']
        .map(csvField)
        .join(',') + '\r\n';
  }
  return { csv, count: people.length };
}

/**
 * Read a user's Email account over IMAP (headers only, on-device) and return merge-ready CSV text,
 * tagged `source=email`, using the SAME helper pipeline (IMAPSource → mergeContacts → writeCsv) as
 * every other source. The app-specific password lives only for this call — it is passed in, used to
 * connect, and never persisted or logged.
 *
 * Returned as CSV text (via a short-lived temp file, then unlinked) so the desktop hands it straight
 * to the embedded app's `__dunbarImportCsv` bridge — the SAME import path as the Mac→app handoff.
 *
 * @param {object} creds { host, port, secure, user, password, mailboxes?, years? }
 * @returns {Promise<{ csv: string, count: number, people: number, rows: number }>}
 */
async function buildEmailCsv(creds = {}) {
  const source = new IMAPSource(creds);
  const contacts = await source.fetchContacts(sinceDate(creds.years));
  // Resolve names/photos against the local AddressBook (auto-discovered; degrades to raw handles),
  // matching runSync's behaviour for the DB sources.
  const people = mergeContacts(contacts, new ContactResolver(null));
  const outPath = path.join(os.tmpdir(), `dunbar-email-${Date.now()}.csv`);
  const rows = writeCsv(people, outPath);
  let csv = '';
  try {
    csv = fs.readFileSync(outPath, 'utf8');
  } finally {
    try {
      fs.unlinkSync(outPath);
    } catch {
      // temp file cleanup is best-effort
    }
  }
  return { csv, count: contacts.length, people: people.length, rows };
}

module.exports = {
  DEFAULT_LOOKBACK_YEARS,
  SOURCE_CATALOG,
  SOURCE_FACTORIES,
  META_PLATFORMS,
  META_DYI_URLS,
  CONTACTS_CSV_HEADER,
  PROVIDER_PRESETS,
  sinceDate,
  makeSource,
  checkSources,
  checkContactsSource,
  checkCallHistorySource,
  lockedSources,
  isNativeModuleError,
  parseArchive,
  buildContactsCsv,
  buildEmailCsv,
  runSync,
};
