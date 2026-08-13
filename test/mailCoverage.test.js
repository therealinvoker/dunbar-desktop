'use strict';

// Unit tests for lib/mailCoverage.js — the local-mail coverage metric + failure-state classifier.
// Uses a SYNTHETIC store (temp dir) + a fake injected Envelope Index DB. Never reads real mail.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { computeCoverage } = require('../lib/mailCoverage');

/** Fake better-sqlite3 handle answering the two coverage queries (mailboxes + known-rowids). */
function fakeDb(dataset) {
  return {
    prepare(sql) {
      return {
        all(...args) {
          if (/FROM mailboxes/.test(sql)) {
            return dataset.mailboxes.map((m) => ({ ROWID: m.ROWID, url: m.url, total_count: m.total_count || 0 }));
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

/** Synthetic store: account folder `uuid` with the given full + partial `.emlx` ROWIDs on disk. */
function makeStore(uuid, { full = [], partial = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-mail-'));
  const vdir = path.join(root, 'V10');
  fs.mkdirSync(path.join(vdir, 'MailData'), { recursive: true });
  fs.writeFileSync(path.join(vdir, 'MailData', 'Envelope Index'), 'x');
  const msgs = path.join(vdir, uuid, 'All Mail.mbox', 'BOX', 'Data', '0', 'Messages');
  fs.mkdirSync(msgs, { recursive: true });
  for (const id of full) fs.writeFileSync(path.join(msgs, `${id}.emlx`), 'body');
  for (const id of partial) fs.writeFileSync(path.join(msgs, `${id}.partial.emlx`), 'hdr');
  return root;
}

/**
 * Fake handle that ALSO answers the metadata address-resolution queries (sender in Sent mailboxes,
 * else top recipient) used to surface each account's own email. `sender`/`recipient` are the addresses
 * returned for those two query shapes.
 */
function fakeDbWithAddresses(dataset, { sender = null, recipient = null } = {}) {
  return {
    prepare(sql) {
      return {
        all(...args) {
          if (/FROM mailboxes/.test(sql)) {
            return dataset.mailboxes.map((m) => ({ ROWID: m.ROWID, url: m.url, total_count: m.total_count || 0 }));
          }
          if (/ROWID AS rowid FROM messages WHERE mailbox IN/.test(sql)) {
            const ids = new Set(args.map(Number));
            return dataset.messages.filter((m) => ids.has(Number(m.mailbox))).map((m) => ({ rowid: m.rowid }));
          }
          if (/JOIN addresses a ON m\.sender = a\.ROWID/.test(sql)) {
            return sender ? [{ address: sender }] : [];
          }
          if (/JOIN addresses a ON r\.address = a\.ROWID/.test(sql)) {
            return recipient ? [{ address: recipient }] : [];
          }
          return [];
        },
      };
    },
    close() {},
  };
}

test('account address resolves from the Sent sender (preferred over recipient)', () => {
  const root = makeStore('ACCT-A', { full: [100] });
  const dataset = {
    mailboxes: [
      { ROWID: 1, url: 'imap://ACCT-A/%5BGmail%5D/All%20Mail', total_count: 1 },
      { ROWID: 2, url: 'imap://ACCT-A/%5BGmail%5D/Sent%20Mail' },
    ],
    messages: [{ rowid: 100, mailbox: 1 }],
  };
  const r = computeCoverage({
    mailRoot: root,
    openDb: () => fakeDbWithAddresses(dataset, { sender: 'Me@Example.com', recipient: 'them@example.com' }),
  });
  assert.strictEqual(r.accounts.length, 1);
  assert.strictEqual(r.accounts[0].address, 'me@example.com', 'sent-sender wins and is lowercased');
});

test('account address falls back to the dominant recipient when no Sent sender', () => {
  const root = makeStore('ACCT-A', { full: [100] });
  const dataset = {
    mailboxes: [{ ROWID: 1, url: 'imap://ACCT-A/%5BGmail%5D/All%20Mail', total_count: 1 }],
    messages: [{ rowid: 100, mailbox: 1 }],
  };
  const r = computeCoverage({
    mailRoot: root,
    openDb: () => fakeDbWithAddresses(dataset, { sender: null, recipient: 'owner@example.com' }),
  });
  assert.strictEqual(r.accounts[0].address, 'owner@example.com');
});

test('account address is null (truthful fallback) when neither resolves', () => {
  const root = makeStore('ACCT-A', { full: [100] });
  const dataset = {
    mailboxes: [{ ROWID: 1, url: 'imap://ACCT-A/%5BGmail%5D/All%20Mail', total_count: 1 }],
    messages: [{ rowid: 100, mailbox: 1 }],
  };
  const r = computeCoverage({ mailRoot: root, openDb: () => fakeDbWithAddresses(dataset, {}) });
  assert.strictEqual(r.accounts[0].address, null);
});

test('no ~/Library/Mail → state no-mail-store', () => {
  const r = computeCoverage({ mailRoot: path.join(os.tmpdir(), 'dunbar-none-xyz') });
  assert.strictEqual(r.available, false);
  assert.strictEqual(r.state, 'no-mail-store');
});

test('Envelope Index present but unopenable → state unreadable (never throws)', () => {
  const root = makeStore('ACCT-A', { full: [] });
  const r = computeCoverage({ mailRoot: root, openDb: () => { throw new Error('EPERM'); } });
  assert.strictEqual(r.state, 'unreadable');
  assert.strictEqual(r.available, false);
});

test('healthy coverage → state ok with an honest percent', () => {
  const root = makeStore('ACCT-A', { full: [100, 101, 102] });
  const dataset = {
    mailboxes: [{ ROWID: 1, url: 'imap://ACCT-A/%5BGmail%5D/All%20Mail', total_count: 3 }],
    messages: [
      { rowid: 100, mailbox: 1 }, { rowid: 101, mailbox: 1 }, { rowid: 102, mailbox: 1 },
    ],
  };
  const r = computeCoverage({ mailRoot: root, openDb: () => fakeDb(dataset) });
  assert.strictEqual(r.available, true);
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(r.totalKnown, 3);
  assert.strictEqual(r.fullyCached, 3);
  assert.strictEqual(r.percent, 1);
});

test('less than half of known mail cached → state mostly-partial', () => {
  const root = makeStore('ACCT-A', { full: [100], partial: [101, 102, 103] });
  const dataset = {
    mailboxes: [{ ROWID: 1, url: 'imap://ACCT-A/%5BGmail%5D/All%20Mail', total_count: 4 }],
    messages: [
      { rowid: 100, mailbox: 1 }, { rowid: 101, mailbox: 1 }, { rowid: 102, mailbox: 1 }, { rowid: 103, mailbox: 1 },
    ],
  };
  const r = computeCoverage({ mailRoot: root, openDb: () => fakeDb(dataset) });
  assert.strictEqual(r.state, 'mostly-partial');
  assert.strictEqual(r.fullyCached, 1);
  assert.strictEqual(r.partial, 3);
});

test('Gmail account with NO All Mail synced → state no-all-mail', () => {
  // isGmail (has a [Gmail] mailbox) but no All Mail; INBOX is mined instead and has a full body.
  const root = makeStore('ACCT-A', { full: [100] });
  const dataset = {
    mailboxes: [
      { ROWID: 1, url: 'imap://ACCT-A/INBOX' },
      { ROWID: 2, url: 'imap://ACCT-A/%5BGmail%5D/Sent%20Mail' },
    ],
    messages: [{ rowid: 100, mailbox: 1 }],
  };
  const r = computeCoverage({ mailRoot: root, openDb: () => fakeDb(dataset) });
  assert.strictEqual(r.state, 'no-all-mail');
});

test('Mail knows messages but no bodies downloaded → state no-local-store', () => {
  const root = makeStore('ACCT-A', { full: [], partial: [] });
  const dataset = {
    mailboxes: [{ ROWID: 1, url: 'imap://ACCT-A/%5BGmail%5D/All%20Mail' }],
    messages: [{ rowid: 100, mailbox: 1 }, { rowid: 101, mailbox: 1 }],
  };
  const r = computeCoverage({ mailRoot: root, openDb: () => fakeDb(dataset) });
  assert.strictEqual(r.state, 'no-local-store');
  assert.strictEqual(r.fullyCached, 0);
});
