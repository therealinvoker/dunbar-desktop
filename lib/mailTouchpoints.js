'use strict';

// APPLE MAIL TOUCHPOINT reader — derives per-correspondent "last contacted" + message frequency from
// the local `~/Library/Mail` store using ENVELOPE-INDEX METADATA ONLY (never message bodies, never
// `.emlx` files). This is the frequency/last-contacted sibling of the body-miner (lib/mailCandidates):
//
//   * Coverage is ~100% of KNOWN mail (every message Mail knows has sender + date in the Envelope
//     Index, including header-only `.partial.emlx` ones) — vs ~71% for body-mining, which needs the
//     downloaded body. So touchpoints see far more of the user's real correspondence.
//   * Emits the SAME `SourceContact { handle, handleType:'email', messageCount, lastContacted, source }`
//     shape as the header-only IMAP source (dunbar-helper/src/sources/imap.js), so it folds into the
//     exact same identity-match/merge path — it is a LOCAL, no-network, full-history replacement for it.
//
// SAFEGUARDS (all metadata-only; see each helper) — because writing these advances last-contacted /
// rhythm for many people at once, we are deliberately conservative:
//   1. Bulk-mail exclusion — drop List-Id / List-Unsubscribe / automated messages. These are read from
//      the Envelope Index columns `list_id_hash`, `unsubscribe_type`, `automated_conversation` — NO
//      header parse, NO body needed. (The raw `Precedence: bulk` / `Auto-Submitted` headers live only
//      in the `.emlx`; we intentionally do NOT open bodies, and rely on these metadata proxies, which
//      cover the dominant newsletter/automation cases. FALLBACK: a store/schema without these columns
//      simply keeps the messages — we never read a body to recover the header.)
//   2. 1:1 human correspondence — skip fan-outs (a message addressed to more than MAX_RECIPIENTS
//      people is an announcement/distro, not a personal exchange).
//   3. List-only / no-reply exclusion — keep an address only if it EVER sent mail TO the user (appears
//      as an inbound sender at least once); an address that only ever appears as a recipient of the
//      user's outbound mail (or as a no-reply) contributes no touchpoint.
//   4. (In the preview/apply layer) MATCH-ONLY: only existing Dunbar people are ever touched; a new
//      address never mints a person.
//
// SOFT-FAIL: no store → { contacts:[], … } (never throws). Present-but-unopenable Envelope Index
// (FDA revoked / locked) → throws, so the caller surfaces a real error rather than a silent zero.

const {
  DEFAULT_MAIL_ROOT,
  findActiveVersionDir,
  accountUuidFromUrl,
  isExcludedMailbox,
  isAllMail,
  isSentMailbox,
} = require('./mailStore');

const DAY_MS = 86_400_000;

// Fan-out cap for "1:1 human correspondence". A message addressed to more than this many people is
// treated as an announcement/distribution list, not a personal exchange, and contributes no
// touchpoint. 10 is deliberately small: it comfortably keeps genuine small group threads (a family
// chain, a handful of close friends, a tiny work thread) while excluding team-wide/announcement
// blasts and newsletters that slip past the bulk-header check.
const MAX_RECIPIENTS = 10;

/** Lowercase+trim an address for matching/storage; '' when unusable. */
function normEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

/** Syntactically usable email (local@domain.tld) — mirrors imap.js's looksLikeEmail. */
function looksLikeEmail(addr) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr);
}

/** Unix seconds (Envelope Index `date_received`) → ms epoch, or null when unparseable/non-positive. */
function unixSecToMs(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1000);
}

/**
 * Metadata-only bulk/automated classification for one message row. True → drop (newsletter, list,
 * automated). Uses ONLY Envelope Index columns, never the body:
 *   - list_id_hash: a non-zero hash means the message carried a `List-Id` (mailing list),
 *   - unsubscribe_type: non-zero means a `List-Unsubscribe` header was present,
 *   - automated_conversation: 1 means Mail flagged it as automated.
 */
function isBulkRow(row) {
  if (!row) return false;
  const listId = Number(row.listIdHash);
  if (Number.isFinite(listId) && listId !== 0) return true;
  const unsub = Number(row.unsubscribeType);
  if (Number.isFinite(unsub) && unsub !== 0) return true;
  return Number(row.automated) === 1;
}

/**
 * Classify ONE (non-bulk) message into touchpoint events. Direction is decided by the SENDER: a
 * message whose sender is one of the user's own addresses is OUTBOUND (counterparties = the non-self
 * recipients); otherwise INBOUND (counterparty = the sender). Applies the fan-out cap.
 *
 * @param {{ dateMs:number, sender:string }} msg
 * @param {string[]} recipients  all To/Cc addresses on the message
 * @param {Set<string>} selfSet  the user's own (normalized) addresses
 * @param {number} maxRecipients
 * @returns {{ events: Array<{email:string, dateMs:number, direction:'in'|'out'}>, drop: null|'fanout'|'no-counterparty' }}
 */
function classifyMessage(msg, recipients, selfSet, maxRecipients = MAX_RECIPIENTS) {
  const sender = normEmail(msg && msg.sender);
  const recips = (recipients || []).map(normEmail).filter(looksLikeEmail);
  const outbound = Boolean(sender && selfSet.has(sender));

  // Fan-out: the total number of distinct recipients the message went to. Both directions use the
  // recipient breadth as the "was this a personal message?" signal.
  const distinctRecips = new Set(recips);
  if (distinctRecips.size > maxRecipients) return { events: [], drop: 'fanout' };

  if (outbound) {
    const counterparties = [...distinctRecips].filter((r) => !selfSet.has(r));
    if (counterparties.length === 0) return { events: [], drop: 'no-counterparty' };
    return { events: counterparties.map((email) => ({ email, dateMs: msg.dateMs, direction: 'out' })), drop: null };
  }

  // Inbound: the counterparty is the sender (when it's a real, non-self address).
  if (!looksLikeEmail(sender) || selfSet.has(sender)) return { events: [], drop: 'no-counterparty' };
  return { events: [{ email: sender, dateMs: msg.dateMs, direction: 'in' }], drop: null };
}

/**
 * Fold classified events into per-correspondent aggregates and apply the list-only/no-reply filter.
 * An address is KEPT only if it appears as an inbound sender at least once (it wrote to the user).
 *
 * @param {Array<{email:string, dateMs:number, direction:'in'|'out'}>} events
 * @returns {{ contacts: Array, listOnlyDropped: number }}  contacts are SourceContact objects.
 */
function aggregateEvents(events) {
  const byEmail = new Map(); // email -> { count, lastMs, inbound }
  for (const ev of events || []) {
    if (!ev || !looksLikeEmail(ev.email)) continue;
    const acc = byEmail.get(ev.email) || { count: 0, lastMs: null, inbound: 0 };
    acc.count += 1;
    if (ev.dateMs != null && (acc.lastMs === null || ev.dateMs > acc.lastMs)) acc.lastMs = ev.dateMs;
    if (ev.direction === 'in') acc.inbound += 1;
    byEmail.set(ev.email, acc);
  }

  const contacts = [];
  let listOnlyDropped = 0;
  for (const [email, acc] of byEmail) {
    // list-only / no-reply: never heard FROM this address → not a two-way human relationship.
    if (acc.inbound === 0) { listOnlyDropped += 1; continue; }
    // A correspondent with no parseable date carries no usable lastContacted (the pipeline needs a
    // Date); in practice every Envelope Index row has date_received, so this only guards bad rows.
    if (acc.lastMs === null) continue;
    contacts.push({
      handle: email,
      handleType: 'email',
      messageCount: acc.count,
      lastContacted: new Date(acc.lastMs),
      source: 'email',
    });
  }
  contacts.sort((a, b) => b.messageCount - a.messageCount);
  return { contacts, listOnlyDropped };
}

/** `?,?,…` placeholders for an IN clause of length n. */
function placeholders(n) {
  return new Array(n).fill('?').join(',');
}

/**
 * Choose which mailbox ROWIDs to read (per account: All Mail if present — the Gmail superset — else
 * every non-excluded mailbox) and which are Sent (used to derive the user's own addresses). Tracks
 * per-account included ids so we can resolve each account's own address (dominant recipient).
 */
function selectMailboxes(mailboxRows) {
  const urlById = new Map();
  const byAccount = new Map(); // uuid -> [{ id, url }]
  const sentRowIds = new Set();

  for (const row of mailboxRows || []) {
    const id = Number(row.ROWID);
    const url = String(row.url || '');
    if (!Number.isFinite(id)) continue;
    urlById.set(id, url);
    if (isSentMailbox(url)) sentRowIds.add(id);
    if (isExcludedMailbox(url)) continue;
    const uuid = accountUuidFromUrl(url) || '(none)';
    if (!byAccount.has(uuid)) byAccount.set(uuid, []);
    byAccount.get(uuid).push({ id, url });
  }

  const includedRowIds = new Set();
  const includedByAccount = new Map(); // uuid -> number[]
  for (const [uuid, boxes] of byAccount) {
    const allMail = boxes.filter((b) => isAllMail(b.url));
    const chosen = allMail.length ? allMail : boxes;
    const ids = chosen.map((b) => b.id);
    includedByAccount.set(uuid, ids);
    for (const id of ids) includedRowIds.add(id);
  }
  return { includedRowIds, includedByAccount, sentRowIds, urlById };
}

/**
 * Derive the user's OWN addresses (to decide direction + exclude self as a counterparty), from
 * METADATA ONLY: any passed-in owner-identity handles, plus the DISTINCT senders in Sent mailboxes,
 * plus the dominant recipient of each account's mail (the address that account receives at). Best
 * effort — a query hiccup just yields whatever was gathered so far.
 */
function deriveSelfAddresses(db, { sentRowIds, includedByAccount, extra = [] }) {
  const self = new Set((extra || []).map(normEmail).filter(Boolean));

  const sentIds = [...(sentRowIds || [])];
  if (sentIds.length) {
    try {
      const rows = db
        .prepare(
          `SELECT DISTINCT a.address AS address
           FROM messages m JOIN addresses a ON m.sender = a.ROWID
           WHERE m.mailbox IN (${placeholders(sentIds.length)}) AND a.address IS NOT NULL`,
        )
        .all(...sentIds);
      for (const r of rows) { const e = normEmail(r.address); if (e) self.add(e); }
    } catch { /* best-effort */ }
  }

  for (const ids of (includedByAccount ? includedByAccount.values() : [])) {
    if (!ids || ids.length === 0) continue;
    try {
      const rows = db
        .prepare(
          `SELECT a.address AS address, COUNT(*) c
           FROM recipients r JOIN messages m ON r.message = m.ROWID JOIN addresses a ON r.address = a.ROWID
           WHERE m.mailbox IN (${placeholders(ids.length)}) AND a.address IS NOT NULL
           GROUP BY lower(a.address) ORDER BY c DESC LIMIT 1`,
        )
        .all(...ids);
      const top = rows && rows[0] && normEmail(rows[0].address);
      if (top) self.add(top);
    } catch { /* best-effort */ }
  }
  return self;
}

/**
 * Read the local Apple Mail store (metadata only) and return per-correspondent SourceContacts plus
 * exclusion stats. See the file header for the soft-fail contract + safeguards.
 *
 * @param {object} [o]
 * @param {string} [o.mailRoot]           `~/Library/Mail` override (tests point at a synthetic store)
 * @param {Date|null} [o.since]           lower bound on date_received (default null → all known mail)
 * @param {number} [o.maxRecipients]      fan-out cap (default MAX_RECIPIENTS)
 * @param {string[]} [o.selfAddresses]    owner-identity handles to seed the self set
 * @param {typeof import('node:fs')} [o.fsImpl]
 * @param {(p:string)=>object} [o.openDb] read-handle factory (tests inject a synthetic DB)
 * @returns {{ contacts:Array, stats:object }}
 */
function scanTouchpoints({
  mailRoot = DEFAULT_MAIL_ROOT,
  since = null,
  maxRecipients = MAX_RECIPIENTS,
  selfAddresses = [],
  fsImpl = require('node:fs'),
  openDb,
} = {}) {
  const empty = {
    contacts: [],
    stats: {
      available: false, messagesScanned: 0, bulkDropped: 0, fanoutDropped: 0,
      listOnlyDropped: 0, selfAddressCount: 0, counterparties: 0,
    },
  };

  const active = findActiveVersionDir(mailRoot, fsImpl);
  if (!active) return empty; // Mail.app unused — soft, never throws.

  const open = openDb || ((p) => require('dunbar-app/src/sqlite').openReadonly(p));
  let db;
  try {
    db = open(active.envelopeIndexPath);
  } catch (err) {
    throw new Error(`Could not open the Mail database (Envelope Index): ${err && err.message ? err.message : String(err)}`);
  }

  try {
    const mailboxRows = db.prepare('SELECT ROWID, url FROM mailboxes').all();
    const { includedRowIds, includedByAccount, sentRowIds } = selectMailboxes(mailboxRows);
    if (includedRowIds.size === 0) return { ...empty, stats: { ...empty.stats, available: true } };

    const selfSet = deriveSelfAddresses(db, { sentRowIds, includedByAccount, extra: selfAddresses });
    const includedIds = [...includedRowIds];
    const cutoff = since instanceof Date ? Math.floor(since.getTime() / 1000) : null;
    const dateClause = cutoff === null ? '' : ' AND m.date_received >= ?';

    // One pass over message metadata (sender address + bulk columns), and one pass over recipients.
    const msgSql =
      `SELECT m.ROWID AS rowid, m.date_received AS dr, sa.address AS sender,
              m.list_id_hash AS lih, m.unsubscribe_type AS ust, m.automated_conversation AS ac
       FROM messages m LEFT JOIN addresses sa ON m.sender = sa.ROWID
       WHERE m.mailbox IN (${placeholders(includedIds.length)})${dateClause}`;
    const msgArgs = cutoff === null ? includedIds : [...includedIds, cutoff];
    const msgRows = db.prepare(msgSql).all(...msgArgs);

    const recSql =
      `SELECT r.message AS msg, a.address AS addr
       FROM recipients r JOIN messages m ON r.message = m.ROWID JOIN addresses a ON r.address = a.ROWID
       WHERE m.mailbox IN (${placeholders(includedIds.length)})${dateClause}`;
    const recRows = db.prepare(recSql).all(...msgArgs);

    const recipientsByMsg = new Map();
    for (const r of recRows) {
      const id = Number(r.msg);
      if (!recipientsByMsg.has(id)) recipientsByMsg.set(id, []);
      if (r.addr) recipientsByMsg.get(id).push(r.addr);
    }

    let bulkDropped = 0;
    let fanoutDropped = 0;
    let messagesScanned = 0;
    const events = [];
    for (const row of msgRows) {
      messagesScanned += 1;
      if (isBulkRow({ listIdHash: row.lih, unsubscribeType: row.ust, automated: row.ac })) {
        bulkDropped += 1;
        continue;
      }
      const dateMs = unixSecToMs(row.dr);
      if (dateMs === null) continue;
      const { events: evs, drop } = classifyMessage(
        { dateMs, sender: row.sender },
        recipientsByMsg.get(Number(row.rowid)) || [],
        selfSet,
        maxRecipients,
      );
      if (drop === 'fanout') { fanoutDropped += 1; continue; }
      for (const ev of evs) events.push(ev);
    }

    const { contacts, listOnlyDropped } = aggregateEvents(events);
    return {
      contacts,
      stats: {
        available: true,
        messagesScanned,
        bulkDropped,
        fanoutDropped,
        listOnlyDropped,
        selfAddressCount: selfSet.size,
        selfAddresses: [...selfSet],
        counterparties: contacts.length,
      },
    };
  } finally {
    db.close();
  }
}

// ── preview / apply grouping (pure) ────────────────────────────────────────────────────────────────

/**
 * Group SourceContacts onto existing Dunbar people via an email→person index (MATCH-ONLY: an address
 * with no matching person is counted as unmatched, never creates anyone). One person may match several
 * addresses (aliases) → their proposed date is the LATEST across matches, messageCount the sum, and
 * matchedAddress the address carrying that latest date.
 *
 * @param {Array} contacts  SourceContact[]
 * @param {Map<string,{personId:string,name:string,lastContactAtMs:number|null}>} emailToPerson
 * @returns {{ groups: Map<string,object>, unmatchedAddresses:number, unmatchedMessages:number }}
 */
function groupByPerson(contacts, emailToPerson) {
  const groups = new Map(); // personId -> { personId, name, lastContactAtMs, proposedMs, messageCount, matchedAddress }
  let unmatchedAddresses = 0;
  let unmatchedMessages = 0;
  for (const c of contacts || []) {
    const email = normEmail(c.handle);
    const person = emailToPerson.get(email);
    if (!person) { unmatchedAddresses += 1; unmatchedMessages += Number(c.messageCount) || 0; continue; }
    const proposedMs = c.lastContacted instanceof Date ? c.lastContacted.getTime() : Number(c.lastContacted);
    if (!Number.isFinite(proposedMs)) continue;
    const g = groups.get(person.personId) || {
      personId: person.personId,
      name: person.name,
      lastContactAtMs: person.lastContactAtMs != null ? Number(person.lastContactAtMs) : null,
      proposedMs: null,
      messageCount: 0,
      matchedAddress: '',
    };
    g.messageCount += Number(c.messageCount) || 0;
    if (g.proposedMs === null || proposedMs > g.proposedMs) { g.proposedMs = proposedMs; g.matchedAddress = email; }
    groups.set(person.personId, g);
  }
  return { groups, unmatchedAddresses, unmatchedMessages };
}

/**
 * Compute the DRY-RUN preview (no writes): how many matched people would have their last-contacted
 * ADVANCED (proposed newer than current, or a person with no current anchor), how many by more than
 * `moveThresholdDays`, and the top movers. `topN` bounds the returned mover list.
 */
function computeTouchpointPreview({ contacts, emailToPerson, moveThresholdDays = 30, topN = 50 } = {}) {
  const { groups, unmatchedAddresses, unmatchedMessages } = groupByPerson(contacts, emailToPerson);
  const movers = [];
  for (const g of groups.values()) {
    if (g.proposedMs === null) continue;
    const current = g.lastContactAtMs;
    // Only an ADVANCE counts as a change (we never regress an anchor). No current anchor = a change.
    if (current !== null && g.proposedMs <= current) continue;
    const deltaDays = current === null ? null : Math.round((g.proposedMs - current) / DAY_MS);
    movers.push({
      personId: g.personId,
      name: g.name,
      matchedAddress: g.matchedAddress,
      messageCount: g.messageCount,
      currentLastContactedAt: current,
      proposedLastContactedAt: g.proposedMs,
      deltaDays,
    });
  }
  // A null delta (person had no anchor) is treated as the largest possible move for ordering + >N.
  const sortKey = (m) => (m.deltaDays === null ? Number.POSITIVE_INFINITY : m.deltaDays);
  movers.sort((a, b) => sortKey(b) - sortKey(a));
  const movedGt30 = movers.filter((m) => sortKey(m) > moveThresholdDays).length;
  return {
    totalChanged: movers.length,
    movedGt30,
    matchedPeople: groups.size,
    unmatchedAddresses,
    unmatchedMessages,
    movers: movers.slice(0, topN),
  };
}

module.exports = {
  MAX_RECIPIENTS,
  DAY_MS,
  normEmail,
  looksLikeEmail,
  unixSecToMs,
  isBulkRow,
  classifyMessage,
  aggregateEvents,
  selectMailboxes,
  deriveSelfAddresses,
  scanTouchpoints,
  groupByPerson,
  computeTouchpointPreview,
};
