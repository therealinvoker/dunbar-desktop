'use strict';

// Shared, PURE-JS helpers for locating and enumerating the local Apple Mail store — reused by the
// mail candidate producer (lib/mailCandidates) and the coverage probe (lib/mailCoverage).
//
// Layout (macOS):
//   ~/Library/Mail/V<n>/                      version folder; <n> drifts by macOS (V8/V10/V11…)
//     MailData/Envelope Index                 SQLite metadata DB (all accounts)
//     <ACCOUNT-UUID>/<Mailbox>.mbox/…/Data/…/Messages/<ROWID>.emlx
//
// KEY FACT (verified on a real store): an `.emlx` filename stem == the message's `messages.ROWID`
// in `Envelope Index`, so the DB drives selection (date/mailbox metadata) and the filesystem map
// resolves ROWID → on-disk body path. `.partial.emlx` = header-only (body not downloaded).

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const DEFAULT_MAIL_ROOT = path.join(os.homedir(), 'Library', 'Mail');

// Mailbox path segments that carry NO relationship signal (or would duplicate All Mail) — excluded
// from both mining and the coverage denominator. Matched case-insensitively on the decoded last
// segment (and for the `[Superhuman]` meta-mailboxes, on any segment).
const EXCLUDED_MAILBOX_SEGMENTS = new Set([
  'spam', 'junk', 'trash', 'bin', 'deleted messages', 'deleted items',
  'drafts', 'outbox', 'sendlater', 'starred', 'important', 'chats',
  'is snoozed', 'muted', 'ru', 'notes',
]);

/** Decode the `%5B`/`%5D`/`%20` etc. url-encoding Mail uses in Envelope Index mailbox URLs. */
function decodeMailboxUrl(url) {
  try {
    return decodeURIComponent(String(url || ''));
  } catch {
    return String(url || '');
  }
}

/** The account UUID embedded in a mailbox URL like `imap://<UUID>/[Gmail]/All Mail` (or local://…). */
function accountUuidFromUrl(url) {
  const m = decodeMailboxUrl(url).match(/^[a-z]+:\/\/([^/]+)\//i);
  return m ? m[1] : '';
}

/** The trailing mailbox segment, decoded and lowercased, e.g. `all mail`, `sent mail`, `inbox`. */
function mailboxLeaf(url) {
  const decoded = decodeMailboxUrl(url).replace(/\/+$/, '');
  const seg = decoded.split('/').pop() || '';
  return seg.toLowerCase();
}

/** True when a mailbox URL should be EXCLUDED from mining/coverage (system/no-signal mailboxes). */
function isExcludedMailbox(url) {
  const decoded = decodeMailboxUrl(url).toLowerCase();
  if (decoded.includes('[superhuman]')) return true; // Superhuman meta-mailboxes (snoozed/muted/ru)
  return EXCLUDED_MAILBOX_SEGMENTS.has(mailboxLeaf(url));
}

/** True when this mailbox is Gmail's "All Mail" (the full-history superset for an account). */
function isAllMail(url) {
  return mailboxLeaf(url) === 'all mail';
}

/** True when this mailbox is a "Sent" mailbox (used to derive the account's own address + is_from_me). */
function isSentMailbox(url) {
  const leaf = mailboxLeaf(url);
  return leaf === 'sent mail' || leaf === 'sent messages' || leaf === 'sent items' || leaf === 'sent';
}

/** True for a `V<digits>` folder name. */
function isVersionDirName(name) {
  return /^V\d+$/.test(name);
}

/**
 * Find the ACTIVE Mail version directory: the highest-numbered `V<n>` under `mailRoot` that actually
 * contains a `MailData/Envelope Index`. Returns { dir, version, envelopeIndexPath } or null when the
 * user doesn't use Mail.app (no `~/Library/Mail`, no `V*`, or no Envelope Index).
 */
function findActiveVersionDir(mailRoot = DEFAULT_MAIL_ROOT, fsImpl = fs) {
  let entries;
  try {
    entries = fsImpl.readdirSync(mailRoot, { withFileTypes: true });
  } catch {
    return null; // no ~/Library/Mail → Mail.app unused. Soft.
  }
  const candidates = entries
    .filter((e) => e.isDirectory() && isVersionDirName(e.name))
    .map((e) => ({ name: e.name, version: Number(e.name.slice(1)) }))
    .sort((a, b) => b.version - a.version);

  for (const c of candidates) {
    const dir = path.join(mailRoot, c.name);
    const envelopeIndexPath = path.join(dir, 'MailData', 'Envelope Index');
    try {
      if (fsImpl.existsSync(envelopeIndexPath)) {
        return { dir, version: c.version, envelopeIndexPath };
      }
    } catch {
      /* keep scanning */
    }
  }
  return null;
}

/** The per-account UUID folders inside a version dir (excludes `MailData`). */
function accountFolders(versionDir, fsImpl = fs) {
  let entries;
  try {
    entries = fsImpl.readdirSync(versionDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && e.name !== 'MailData')
    .map((e) => ({ uuid: e.name, dir: path.join(versionDir, e.name) }));
}

/**
 * Walk one account folder and index every `.emlx` under it by ROWID (filename stem). Distinguishes
 * fully-downloaded bodies (`<rowid>.emlx`) from header-only `<rowid>.partial.emlx`. I/O-light: only
 * readdir traversal, never opens the files.
 *
 * @returns {{ full: Map<number,string>, partial: Set<number> }}
 */
function indexAccountEmlx(accountDir, fsImpl = fs) {
  const full = new Map();
  const partial = new Set();
  const stack = [accountDir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fsImpl.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(p);
      } else if (e.name.endsWith('.partial.emlx')) {
        const id = Number(e.name.slice(0, -'.partial.emlx'.length));
        if (Number.isFinite(id)) partial.add(id);
      } else if (e.name.endsWith('.emlx')) {
        const id = Number(e.name.slice(0, -'.emlx'.length));
        if (Number.isFinite(id)) full.set(id, p);
      }
    }
  }
  return { full, partial };
}

module.exports = {
  DEFAULT_MAIL_ROOT,
  EXCLUDED_MAILBOX_SEGMENTS,
  decodeMailboxUrl,
  accountUuidFromUrl,
  mailboxLeaf,
  isExcludedMailbox,
  isAllMail,
  isSentMailbox,
  isVersionDirName,
  findActiveVersionDir,
  accountFolders,
  indexAccountEmlx,
};
