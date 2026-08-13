'use strict';

// Unit tests for lib/mailCandidates.js — the Apple Mail candidate producer. Covers the pure mapping
// (buildCandidate, selectMailboxes) and an end-to-end scan over a SYNTHETIC store (temp dir + a fake
// injected Envelope Index DB). Never reads the user's real ~/Library/Mail.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildCandidate,
  selectMailboxes,
  unixToIsoDate,
  scanCandidates,
} = require('../lib/mailCandidates');

// ── helpers ────────────────────────────────────────────────────────────────────────────────────

function makeEmlx(message) {
  const body = Buffer.from(message, 'utf8');
  const head = Buffer.from(`${body.length}\n`, 'ascii');
  const tail = Buffer.from('\n<?xml version="1.0"?>\n<plist></plist>\n', 'utf8');
  return Buffer.concat([head, body, tail]);
}

function email({ from, to = 'me@myself.com', subject = 's', body = '', headers = [] }) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    'Content-Type: text/plain; charset=utf-8',
    ...headers,
    '',
    body,
  ].join('\r\n');
}

/** A minimal fake of the better-sqlite3 handle the producer/coverage use (only `.prepare().all()`). */
function fakeDb(dataset) {
  return {
    prepare(sql) {
      return {
        all(...args) {
          if (/FROM mailboxes/.test(sql)) {
            return dataset.mailboxes.map((m) => ({ ROWID: m.ROWID, url: m.url, total_count: m.total_count || 0 }));
          }
          if (/FROM messages m JOIN addresses/.test(sql)) {
            const ids = new Set(args.map(Number));
            const addrs = new Set();
            for (const m of dataset.messages) {
              if (ids.has(Number(m.mailbox)) && m.sender != null && dataset.addresses[m.sender]) {
                addrs.add(dataset.addresses[m.sender]);
              }
            }
            return [...addrs].map((address) => ({ address }));
          }
          if (/ORDER BY date_received DESC/.test(sql)) {
            let cutoff = null;
            let idArgs = args;
            if (/date_received >= \?/.test(sql)) {
              cutoff = Number(args[args.length - 1]);
              idArgs = args.slice(0, -1);
            }
            const ids = new Set(idArgs.map(Number));
            return dataset.messages
              .filter((m) => ids.has(Number(m.mailbox)) && (cutoff === null || Number(m.date_received) >= cutoff))
              .sort((a, b) => b.date_received - a.date_received)
              .map((m) => ({ rowid: m.rowid, mailbox: m.mailbox, date_received: m.date_received }));
          }
          if (/ROWID AS rowid FROM messages WHERE mailbox IN/.test(sql)) {
            const ids = new Set(args.map(Number));
            return dataset.messages.filter((m) => ids.has(Number(m.mailbox))).map((m) => ({ rowid: m.rowid }));
          }
          return [];
        },
      };
    },
    close() {},
  };
}

/** Build a synthetic Mail store on disk with the given emlx files. Returns the mail root. */
function makeStore(emlxByRowid) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-mail-'));
  const vdir = path.join(root, 'V10');
  fs.mkdirSync(path.join(vdir, 'MailData'), { recursive: true });
  fs.writeFileSync(path.join(vdir, 'MailData', 'Envelope Index'), 'x');
  const msgs = path.join(vdir, 'ACCT-A', 'All Mail.mbox', 'BOX', 'Data', '0', 'Messages');
  fs.mkdirSync(msgs, { recursive: true });
  for (const [rowid, spec] of Object.entries(emlxByRowid)) {
    const name = spec.partial ? `${rowid}.partial.emlx` : `${rowid}.emlx`;
    fs.writeFileSync(path.join(msgs, name), spec.partial ? 'header-only' : makeEmlx(spec.message));
  }
  return root;
}

// ── selectMailboxes ──────────────────────────────────────────────────────────────────────────────

test('selectMailboxes: prefers All Mail per Gmail account, excludes system mailboxes, tracks Sent', () => {
  const rows = [
    { ROWID: 1, url: 'imap://G/%5BGmail%5D/All%20Mail' },
    { ROWID: 2, url: 'imap://G/INBOX' },
    { ROWID: 3, url: 'imap://G/%5BGmail%5D/Sent%20Mail' },
    { ROWID: 4, url: 'imap://G/%5BGmail%5D/Spam' },
    { ROWID: 5, url: 'imap://P/INBOX' }, // a plain IMAP account (no All Mail)
    { ROWID: 6, url: 'imap://P/Sent' },
  ];
  const { includedRowIds, sentRowIds } = selectMailboxes(rows);
  // Gmail account G → only All Mail (1). INBOX(2) suppressed, Spam(4) excluded, Sent(3) not mined.
  assert.ok(includedRowIds.has(1));
  assert.ok(!includedRowIds.has(2));
  assert.ok(!includedRowIds.has(4));
  // Plain account P → INBOX(5) included (no All Mail to supersede it).
  assert.ok(includedRowIds.has(5));
  // Sent mailboxes tracked for self-address derivation.
  assert.ok(sentRowIds.has(3));
  assert.ok(sentRowIds.has(6));
});

// ── buildCandidate ────────────────────────────────────────────────────────────────────────────────

test('buildCandidate: inbound keyword mail → is_from_me 0, handle = sender', () => {
  const parsed = { from: ['sarah@example.com'], to: ['me@myself.com'], cc: [], text: 'my wife Sarah says hi', bulk: false };
  const c = buildCandidate({
    rowid: 7,
    parsed,
    mailboxUrl: 'imap://G/%5BGmail%5D/All%20Mail',
    dateReceivedUnix: 1_741_000_000,
    selfAddresses: new Set(['me@myself.com']),
  });
  assert.deepStrictEqual(c, {
    id: '7',
    source: 'email',
    text: 'my wife Sarah says hi',
    handle: 'sarah@example.com',
    date: unixToIsoDate(1_741_000_000),
    is_from_me: 0,
  });
});

test('buildCandidate: sent mail (self is sender) → is_from_me 1, handle = the non-self recipient', () => {
  const parsed = { from: ['me@myself.com'], to: ['sam@example.com', 'me@myself.com'], cc: [], text: 'my brother Sam', bulk: false };
  const c = buildCandidate({
    rowid: 8,
    parsed,
    mailboxUrl: 'imap://G/%5BGmail%5D/Sent%20Mail',
    dateReceivedUnix: 1_741_000_000,
    selfAddresses: new Set(['me@myself.com']),
  });
  assert.strictEqual(c.is_from_me, 1);
  assert.strictEqual(c.handle, 'sam@example.com');
});

test('buildCandidate: bulk / no-keyword / outreach / no-handle all → null', () => {
  const self = new Set(['me@myself.com']);
  const base = { from: ['x@y.com'], to: ['me@myself.com'], cc: [] };
  assert.strictEqual(buildCandidate({ rowid: 1, parsed: { ...base, text: 'my wife Sue', bulk: true }, mailboxUrl: 'imap://G/INBOX', dateReceivedUnix: 1, selfAddresses: self }), null);
  assert.strictEqual(buildCandidate({ rowid: 1, parsed: { ...base, text: 'lunch at noon', bulk: false }, mailboxUrl: 'imap://G/INBOX', dateReceivedUnix: 1, selfAddresses: self }), null);
  assert.strictEqual(buildCandidate({ rowid: 1, parsed: { ...base, text: "this is Ryan's assistant Dunbar reaching out", bulk: false }, mailboxUrl: 'imap://G/INBOX', dateReceivedUnix: 1, selfAddresses: self }), null);
  assert.strictEqual(buildCandidate({ rowid: 1, parsed: { from: [], to: [], cc: [], text: 'my mom Joyce', bulk: false }, mailboxUrl: 'imap://G/%5BGmail%5D/Sent%20Mail', dateReceivedUnix: 1, selfAddresses: self }), null);
});

// ── scanCandidates (end-to-end over a synthetic store) ─────────────────────────────────────────────

test('scanCandidates: a missing Mail store returns [] and never throws', () => {
  const missing = path.join(os.tmpdir(), 'dunbar-no-mail-here-xyz');
  let result;
  assert.doesNotThrow(() => { result = scanCandidates({ mailRoot: missing }); });
  assert.deepStrictEqual(result, []);
});

test('scanCandidates: present-but-unopenable Envelope Index THROWS (surfaces revoked FDA)', () => {
  const root = makeStore({});
  assert.throws(
    () => scanCandidates({
      mailRoot: root,
      openDb: () => { const e = new Error('operation not permitted'); e.code = 'EPERM'; throw e; },
    }),
    /Could not open the Mail database/,
  );
});

test('scanCandidates: keyword mail kept, non-keyword dropped, partial skipped', () => {
  const root = makeStore({
    100: { message: email({ from: 'Sarah <sarah@example.com>', subject: 'hi', body: 'my daughter Mia turned 3' }) },
    101: { message: email({ from: 'bob@example.com', subject: 'lunch', body: 'see you at noon' }) },
    102: { partial: true }, // header-only → skipped even though it would match
  });
  const dataset = {
    mailboxes: [{ ROWID: 1, url: 'imap://ACCT-A/%5BGmail%5D/All%20Mail' }, { ROWID: 2, url: 'imap://ACCT-A/%5BGmail%5D/Sent%20Mail' }],
    messages: [
      { rowid: 100, mailbox: 1, date_received: 1_741_000_002, sender: 10 },
      { rowid: 101, mailbox: 1, date_received: 1_741_000_001, sender: 11 },
      { rowid: 102, mailbox: 1, date_received: 1_741_000_003, sender: 12 },
    ],
    addresses: {},
  };

  const out = scanCandidates({ mailRoot: root, openDb: () => fakeDb(dataset), selfAddresses: ['me@myself.com'] });
  assert.strictEqual(out.length, 1, 'only the keyword message with a full body survives');
  assert.strictEqual(out[0].id, '100');
  assert.strictEqual(out[0].source, 'email');
  assert.strictEqual(out[0].handle, 'sarah@example.com');
  assert.strictEqual(out[0].is_from_me, 0);
  assert.match(out[0].text, /my daughter Mia turned 3/);
});
