'use strict';

// Unit tests for lib/mailTouchpoints.js (metadata-only email → touchpoint reader) and
// lib/importedTouchpointId.js (deterministic imported-anchor ids). Pure helpers + one end-to-end
// scanTouchpoints over a SYNTHETIC store with a fake injected Envelope Index. Never reads real mail.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mt = require('../lib/mailTouchpoints');
const {
  importedTouchpointId,
  importedTouchpointCandidateIds,
  selectImportedTouchpointId,
} = require('../lib/importedTouchpointId');

// ── bulk classification (metadata-only) ─────────────────────────────────────────────────────────
test('isBulkRow flags List-Id / List-Unsubscribe / automated from metadata columns', () => {
  assert.strictEqual(mt.isBulkRow({ listIdHash: 12345, unsubscribeType: 0, automated: 0 }), true);
  assert.strictEqual(mt.isBulkRow({ listIdHash: 0, unsubscribeType: 2, automated: 0 }), true);
  assert.strictEqual(mt.isBulkRow({ listIdHash: 0, unsubscribeType: 0, automated: 1 }), true);
  assert.strictEqual(mt.isBulkRow({ listIdHash: 0, unsubscribeType: 0, automated: 0 }), false);
  assert.strictEqual(mt.isBulkRow({}), false);
});

// ── direction + counterparty classification ─────────────────────────────────────────────────────
test('classifyMessage: outbound (self sender) → non-self recipients are the counterparties', () => {
  const self = new Set(['me@x.com']);
  const { events, drop } = mt.classifyMessage(
    { dateMs: 1000, sender: 'me@x.com' },
    ['bob@y.com', 'me@x.com', 'carol@z.com'],
    self,
  );
  assert.strictEqual(drop, null);
  assert.deepStrictEqual(events.map((e) => e.email).sort(), ['bob@y.com', 'carol@z.com']);
  assert.ok(events.every((e) => e.direction === 'out'));
});

test('classifyMessage: inbound → the sender is the counterparty', () => {
  const self = new Set(['me@x.com']);
  const { events, drop } = mt.classifyMessage({ dateMs: 5, sender: 'bob@y.com' }, ['me@x.com'], self);
  assert.strictEqual(drop, null);
  assert.deepStrictEqual(events, [{ email: 'bob@y.com', dateMs: 5, direction: 'in' }]);
});

test('classifyMessage: fan-out beyond the cap is dropped', () => {
  const self = new Set(['me@x.com']);
  const recipients = ['me@x.com'];
  for (let i = 0; i < 12; i += 1) recipients.push(`p${i}@y.com`);
  const { drop } = mt.classifyMessage({ dateMs: 1, sender: 'blast@y.com' }, recipients, self, 10);
  assert.strictEqual(drop, 'fanout');
});

test('classifyMessage: a message with no usable counterparty is dropped', () => {
  const self = new Set(['me@x.com']);
  assert.strictEqual(mt.classifyMessage({ dateMs: 1, sender: 'me@x.com' }, ['me@x.com'], self).drop, 'no-counterparty');
  assert.strictEqual(mt.classifyMessage({ dateMs: 1, sender: 'not-an-email' }, [], self).drop, 'no-counterparty');
});

// ── aggregation + list-only filter ──────────────────────────────────────────────────────────────
test('aggregateEvents: keeps two-way correspondents, drops list-only (never inbound)', () => {
  const events = [
    { email: 'bob@y.com', dateMs: 100, direction: 'in' },
    { email: 'bob@y.com', dateMs: 300, direction: 'out' },
    { email: 'noreply@z.com', dateMs: 200, direction: 'out' }, // only ever a recipient of my mail
  ];
  const { contacts, listOnlyDropped } = mt.aggregateEvents(events);
  assert.strictEqual(listOnlyDropped, 1);
  assert.strictEqual(contacts.length, 1);
  const bob = contacts[0];
  assert.strictEqual(bob.handle, 'bob@y.com');
  assert.strictEqual(bob.handleType, 'email');
  assert.strictEqual(bob.messageCount, 2);
  assert.strictEqual(bob.source, 'email');
  assert.ok(bob.lastContacted instanceof Date);
  assert.strictEqual(bob.lastContacted.getTime(), 300); // latest across both directions
});

// ── deterministic imported-anchor ids ───────────────────────────────────────────────────────────
test('importedTouchpointId is deterministic; candidates + selection avoid hijacking a stranger', () => {
  assert.strictEqual(importedTouchpointId('p1'), 'import_p1');
  assert.deepStrictEqual(importedTouchpointCandidateIds('p1'), ['import_p1', 'import_p1__2', 'import_p1__3', 'import_p1__4']);
  // free → base id.
  assert.strictEqual(selectImportedTouchpointId('p1', new Map()), 'import_p1');
  // base owned by ME → reuse it (idempotent re-run).
  assert.strictEqual(selectImportedTouchpointId('p1', new Map([['import_p1', 'p1']])), 'import_p1');
  // base owned by a STRANGER → fall through to the next free slot.
  assert.strictEqual(selectImportedTouchpointId('p1', new Map([['import_p1', 'other']])), 'import_p1__2');
  // every candidate taken by strangers → null (write nothing).
  const allTaken = new Map(importedTouchpointCandidateIds('p1').map((id) => [id, 'stranger']));
  assert.strictEqual(selectImportedTouchpointId('p1', allTaken), null);
});

// ── preview aggregation math ────────────────────────────────────────────────────────────────────
test('computeTouchpointPreview: only advances count; >30d + top movers + unmatched', () => {
  const day = 86_400_000;
  const contacts = [
    { handle: 'bob@y.com', handleType: 'email', messageCount: 5, lastContacted: new Date(100 * day), source: 'email' },
    { handle: 'bob-alias@y.com', handleType: 'email', messageCount: 2, lastContacted: new Date(150 * day), source: 'email' },
    { handle: 'carol@z.com', handleType: 'email', messageCount: 1, lastContacted: new Date(10 * day), source: 'email' },
    { handle: 'stranger@nope.com', handleType: 'email', messageCount: 9, lastContacted: new Date(999 * day), source: 'email' },
  ];
  const emailToPerson = new Map([
    ['bob@y.com', { personId: 'P1', name: 'Bob', lastContactAtMs: 100 * day }],
    ['bob-alias@y.com', { personId: 'P1', name: 'Bob', lastContactAtMs: 100 * day }],
    ['carol@z.com', { personId: 'P2', name: 'Carol', lastContactAtMs: 50 * day }], // proposed 10d < current → no change
  ]);
  const preview = mt.computeTouchpointPreview({ contacts, emailToPerson });
  // Bob advances (100→150, +50d). Carol does NOT (10d proposed < 50d current). Stranger unmatched.
  assert.strictEqual(preview.totalChanged, 1);
  assert.strictEqual(preview.movedGt30, 1);
  assert.strictEqual(preview.matchedPeople, 2);
  assert.strictEqual(preview.unmatchedAddresses, 1);
  const bob = preview.movers[0];
  assert.strictEqual(bob.personId, 'P1');
  assert.strictEqual(bob.matchedAddress, 'bob-alias@y.com'); // alias carrying the latest date
  assert.strictEqual(bob.messageCount, 7); // summed across aliases
  assert.strictEqual(bob.deltaDays, 50);
});

// ── end-to-end scan over a synthetic store + fake Envelope Index ─────────────────────────────────
function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-mailtp-'));
  const vdir = path.join(root, 'V10', 'MailData');
  fs.mkdirSync(vdir, { recursive: true });
  fs.writeFileSync(path.join(vdir, 'Envelope Index'), 'x');
  return root;
}

function fakeDb(ds) {
  const msgById = new Map(ds.messages.map((m) => [m.rowid, m]));
  return {
    prepare(sql) {
      return {
        all(...args) {
          const ids = new Set(args.map(Number));
          if (/FROM mailboxes/.test(sql)) return ds.mailboxes.map((m) => ({ ROWID: m.ROWID, url: m.url }));
          if (/SELECT DISTINCT a\.address/.test(sql)) {
            const set = new Set();
            for (const m of ds.messages) if (ids.has(m.mailbox) && m.sender) set.add(m.sender);
            return [...set].map((address) => ({ address }));
          }
          if (/GROUP BY lower\(a\.address\)/.test(sql)) {
            const counts = new Map();
            for (const r of ds.recipients) {
              const m = msgById.get(r.msg);
              if (m && ids.has(m.mailbox)) counts.set(r.addr, (counts.get(r.addr) || 0) + 1);
            }
            const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
            return top ? [{ address: top[0] }] : [];
          }
          if (/m\.list_id_hash/.test(sql)) {
            return ds.messages
              .filter((m) => ids.has(m.mailbox))
              .map((m) => ({ rowid: m.rowid, dr: m.dr, sender: m.sender, lih: m.lih || 0, ust: m.ust || 0, ac: m.ac || 0 }));
          }
          if (/FROM recipients/.test(sql)) {
            return ds.recipients
              .filter((r) => { const m = msgById.get(r.msg); return m && ids.has(m.mailbox); })
              .map((r) => ({ msg: r.msg, addr: r.addr }));
          }
          return [];
        },
      };
    },
    close() {},
  };
}

test('scanTouchpoints: applies every safeguard end-to-end (bulk/fanout/list-only/self)', () => {
  const root = makeStore();
  const ALL = 1;
  const SENT = 2;
  const ds = {
    mailboxes: [
      { ROWID: ALL, url: 'imap://ACCT-A/%5BGmail%5D/All%20Mail' },
      { ROWID: SENT, url: 'imap://ACCT-A/%5BGmail%5D/Sent%20Mail' },
      { ROWID: 9, url: 'imap://ACCT-A/%5BGmail%5D/Spam' }, // excluded mailbox → ignored
    ],
    messages: [
      { rowid: 10, mailbox: ALL, dr: 1000, sender: 'bob@y.com' }, // inbound bob → me
      { rowid: 11, mailbox: ALL, dr: 2000, sender: 'me@x.com' }, // outbound me → bob
      { rowid: 12, mailbox: ALL, dr: 1500, sender: 'news@list.com', lih: 42 }, // bulk → dropped
      { rowid: 13, mailbox: ALL, dr: 1600, sender: 'carl@y.com' }, // inbound fan-out → dropped
      { rowid: 14, mailbox: ALL, dr: 1700, sender: 'me@x.com' }, // outbound me → dave only (list-only)
      { rowid: 20, mailbox: SENT, dr: 900, sender: 'me@x.com' }, // seeds self-address derivation
    ],
    recipients: [
      { msg: 10, addr: 'me@x.com' },
      { msg: 11, addr: 'bob@y.com' },
      { msg: 12, addr: 'me@x.com' },
      // fan-out: 12 recipients (> cap 10)
      ...Array.from({ length: 12 }, (_, i) => ({ msg: 13, addr: `p${i}@y.com` })).concat([{ msg: 13, addr: 'me@x.com' }]),
      { msg: 14, addr: 'dave@y.com' },
      { msg: 20, addr: 'someone@y.com' },
    ],
  };

  const { contacts, stats } = mt.scanTouchpoints({
    mailRoot: root,
    selfAddresses: ['me@x.com'],
    openDb: () => fakeDb(ds),
  });

  assert.strictEqual(stats.available, true);
  assert.strictEqual(stats.bulkDropped, 1);
  assert.strictEqual(stats.fanoutDropped, 1);
  assert.strictEqual(stats.listOnlyDropped, 1); // dave (outbound-only)
  assert.strictEqual(contacts.length, 1);
  assert.strictEqual(contacts[0].handle, 'bob@y.com');
  assert.strictEqual(contacts[0].messageCount, 2);
  assert.strictEqual(contacts[0].lastContacted.getTime(), 2000 * 1000); // date_received is unix seconds → ms
});

test('scanTouchpoints: no Mail store → empty, never throws', () => {
  const { contacts, stats } = mt.scanTouchpoints({ mailRoot: path.join(os.tmpdir(), 'dunbar-nope-xyz') });
  assert.deepStrictEqual(contacts, []);
  assert.strictEqual(stats.available, false);
});
