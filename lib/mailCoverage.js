'use strict';

// MAIL COVERAGE PROBE: computes an HONEST "how much of my mail can Dunbar read locally?" figure for
// the Connections UI, and classifies the failure states from the feasibility playbook.
//
// Metric (per the playbook):
//   * numerator  = messages whose BODY is fully downloaded locally (a `<ROWID>.emlx`, not `.partial`)
//   * denominator = messages Mail KNOWS about in the mineable mailboxes (Envelope Index `messages`),
//                   preferring Gmail "All Mail" per account (the full-history superset).
//   * percent = numerator / denominator.
//
// CAVEAT surfaced to the user: the denominator is what Mail has SYNCED to this Mac — not necessarily
// everything on Gmail's servers (Gmail's IMAP folder-size limit / "Show in IMAP" can hide history).
// So this is "of the mail on this Mac", and the UI says so.
//
// Failure states detected:
//   * 'no-mail-store'  — no `~/Library/Mail/V*` with an Envelope Index → Mail.app unused.
//   * 'unreadable'     — the Envelope Index exists but can't be opened (Full Disk Access off / locked).
//   * 'no-local-store' — Mail knows messages for an account but NO bodies are downloaded (Mail not
//                        run / offline-copy too restrictive).
//   * 'no-all-mail'    — a Gmail account without an "All Mail" mailbox synced (Gmail-side gate:
//                        "Show in IMAP" off for All Mail).
//   * 'mostly-partial' — bodies exist but < half of known mail is fully cached.
//   * 'ok'             — healthy local coverage.
//
// Never throws: a read failure is reported as a state, so the IPC handler can render guidance.

const fs = require('node:fs');

const {
  DEFAULT_MAIL_ROOT,
  findActiveVersionDir,
  accountFolders,
  indexAccountEmlx,
  accountUuidFromUrl,
  decodeMailboxUrl,
  isExcludedMailbox,
  isAllMail,
  isSentMailbox,
} = require('./mailStore');

// A gmail account exposes `[Gmail]` special mailboxes; used to decide whether a missing All Mail is
// a real gate (Gmail) vs. simply not-applicable (a plain IMAP account has no All Mail).
function isGmailUrl(url) {
  return decodeMailboxUrl(url).toLowerCase().includes('[gmail]');
}

/** `?,?,…` placeholders for an IN clause of length n. */
function ph(n) {
  return new Array(n).fill('?').join(',');
}

/** Run a one-row "top address" query; returns the lowercased address or null (never throws). */
function topAddress(db, sql, ids) {
  if (!ids || ids.length === 0) return null;
  try {
    const rows = db.prepare(sql).all(...ids);
    const addr = rows && rows[0] && rows[0].address;
    return addr ? String(addr).trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Best-effort resolve an account's OWN email address from Envelope Index METADATA only (never message
 * bodies): prefer the address it SENDS as (dominant sender across its Sent mailboxes), else the
 * address it RECEIVES at (dominant recipient across its mineable mailboxes). Returns null when neither
 * resolves — the UI then shows a truthful "Gmail account" fallback.
 */
function resolveAccountAddress(db, sentIds, includedIds) {
  const sent = topAddress(
    db,
    `SELECT a.address AS address
     FROM messages m JOIN addresses a ON m.sender = a.ROWID
     WHERE m.mailbox IN (${ph(sentIds.length)}) AND a.address IS NOT NULL
     GROUP BY lower(a.address) ORDER BY COUNT(*) DESC LIMIT 1`,
    sentIds,
  );
  if (sent) return sent;
  return topAddress(
    db,
    `SELECT a.address AS address
     FROM recipients r JOIN messages m ON r.message = m.ROWID JOIN addresses a ON r.address = a.ROWID
     WHERE m.mailbox IN (${ph(includedIds.length)}) AND a.address IS NOT NULL
     GROUP BY lower(a.address) ORDER BY COUNT(*) DESC LIMIT 1`,
    includedIds,
  );
}

// Coverage below this fraction of KNOWN mail (with SOME bodies present) is flagged 'mostly-partial'.
const MOSTLY_PARTIAL_BELOW = 0.5;

// Severity order for rolling per-account states up into one overall state (worst wins).
const STATE_SEVERITY = ['ok', 'mostly-partial', 'no-all-mail', 'no-local-store'];

function worseState(a, b) {
  return STATE_SEVERITY.indexOf(b) > STATE_SEVERITY.indexOf(a) ? b : a;
}

/**
 * Compute local mail coverage. Pure except for the read handles it is given (fs + a sqlite opener),
 * both injectable for tests.
 *
 * @param {object} [o]
 * @param {string} [o.mailRoot]     `~/Library/Mail` override
 * @param {typeof fs} [o.fsImpl]    fs override (tests)
 * @param {(p:string)=>object} [o.openDb]  read handle factory (tests inject a synthetic DB)
 * @returns {object} coverage report (see failure-state list above)
 */
function computeCoverage({ mailRoot = DEFAULT_MAIL_ROOT, fsImpl = fs, openDb } = {}) {
  const base = { available: false, totalKnown: 0, fullyCached: 0, partial: 0, percent: null, accounts: [] };
  const CAVEAT =
    'This counts mail already synced to this Mac by Apple Mail — which can be fewer than everything on Gmail.';

  const active = findActiveVersionDir(mailRoot, fsImpl);
  if (!active) {
    return { ...base, state: 'no-mail-store', caveat: CAVEAT };
  }

  const open = openDb || ((p) => require('dunbar-app/src/sqlite').openReadonly(p));
  let db;
  try {
    db = open(active.envelopeIndexPath);
  } catch (err) {
    return {
      ...base,
      state: 'unreadable',
      error: err && err.message ? err.message : String(err),
      caveat: CAVEAT,
    };
  }

  try {
    const mailboxRows = db.prepare('SELECT ROWID, url, total_count FROM mailboxes').all();

    // mailbox id -> { uuid, url }, plus per-account facts (has All Mail?, is Gmail?, included ids).
    const mailboxById = new Map();
    const acct = new Map(); // uuid -> { hasAllMail, isGmail, includedIds:Set }
    for (const row of mailboxRows) {
      const id = Number(row.ROWID);
      const url = String(row.url || '');
      if (!Number.isFinite(id)) continue;
      const uuid = accountUuidFromUrl(url) || '(none)';
      mailboxById.set(id, { uuid, url });
      if (!acct.has(uuid)) acct.set(uuid, { hasAllMail: false, isGmail: false, includedIds: new Set(), sentIds: new Set() });
      const a = acct.get(uuid);
      if (isGmailUrl(url)) a.isGmail = true;
      if (isAllMail(url)) a.hasAllMail = true;
      if (isSentMailbox(url)) a.sentIds.add(id);
    }
    // Included = non-excluded, preferring All Mail per account (matches the producer's selection).
    for (const [id, mb] of mailboxById) {
      if (isExcludedMailbox(mb.url)) continue;
      const a = acct.get(mb.uuid);
      if (a.hasAllMail && !isAllMail(mb.url)) continue; // All Mail supersedes INBOX/labels
      a.includedIds.add(id);
    }

    // Known message ROWIDs per account (bodies may or may not be downloaded).
    const knownByAccount = new Map(); // uuid -> Set<rowid>
    for (const [uuid, a] of acct) {
      if (a.includedIds.size === 0) continue;
      const ids = [...a.includedIds];
      const rows = db
        .prepare(`SELECT ROWID AS rowid FROM messages WHERE mailbox IN (${ids.map(() => '?').join(',')})`)
        .all(...ids);
      const set = new Set(rows.map((r) => Number(r.rowid)));
      if (set.size) knownByAccount.set(uuid, set);
    }

    // On-disk bodies per account (full vs partial), keyed by the same account UUID.
    const fsByAccount = new Map(); // uuid -> { full:Set, partial:Set }
    for (const folder of accountFolders(active.dir, fsImpl)) {
      const idx = indexAccountEmlx(folder.dir, fsImpl);
      fsByAccount.set(folder.uuid, { full: new Set(idx.full.keys()), partial: idx.partial });
    }

    const accounts = [];
    let totalKnown = 0;
    let totalFull = 0;
    let totalPartial = 0;
    let overall = 'ok';

    // Iterate every account that Mail knows mineable mail for.
    for (const [uuid, known] of knownByAccount) {
      const a = acct.get(uuid) || { hasAllMail: false, isGmail: false };
      const disk = fsByAccount.get(uuid) || { full: new Set(), partial: new Set() };
      let fullyCached = 0;
      let partialKnown = 0;
      for (const id of known) {
        if (disk.full.has(id)) fullyCached += 1;
        else if (disk.partial.has(id)) partialKnown += 1;
      }
      const knownCount = known.size;
      const percent = knownCount > 0 ? fullyCached / knownCount : null;

      let state = 'ok';
      if (fullyCached === 0 && knownCount > 0) state = 'no-local-store';
      else if (a.isGmail && !a.hasAllMail) state = 'no-all-mail';
      else if (percent !== null && percent < MOSTLY_PARTIAL_BELOW) state = 'mostly-partial';

      overall = worseState(overall, state);
      totalKnown += knownCount;
      totalFull += fullyCached;
      totalPartial += partialKnown;

      accounts.push({
        uuid,
        // The account's own email, resolved from METADATA only (Sent-sender, else top recipient). Null
        // when unresolved → the UI shows a truthful "Gmail account" fallback. See resolveAccountAddress.
        address: resolveAccountAddress(db, [...(a.sentIds || [])], [...a.includedIds]),
        isGmail: a.isGmail,
        hasAllMail: a.hasAllMail,
        known: knownCount,
        fullyCached,
        partial: partialKnown,
        percent,
        state,
      });
    }

    if (accounts.length === 0) {
      // A store exists but no mineable mail in any account (e.g. only local Drafts/Outbox).
      return { ...base, available: true, version: active.version, state: 'no-mail-store', caveat: CAVEAT };
    }

    return {
      available: true,
      version: active.version,
      state: overall,
      totalKnown,
      fullyCached: totalFull,
      partial: totalPartial,
      percent: totalKnown > 0 ? totalFull / totalKnown : null,
      accounts,
      caveat: CAVEAT,
    };
  } catch (err) {
    return { ...base, state: 'unreadable', error: err && err.message ? err.message : String(err), caveat: CAVEAT };
  } finally {
    db.close();
  }
}

module.exports = {
  MOSTLY_PARTIAL_BELOW,
  isGmailUrl,
  worseState,
  computeCoverage,
};
