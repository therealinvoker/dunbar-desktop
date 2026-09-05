'use strict';

// Tests for lib/outboundTarget.js — resolving WHICH handle + service an outbound Messages send should
// use, from the friend's live chat.db history. The real DB read is INJECTED (`queryImpl`) so these run
// under plain `node --test` without opening chat.db or loading the Electron-ABI better-sqlite3 binary.
//
// The scenario under test is the Daniel Dubois bug: two numbers, the STORED PRIMARY (+1 437…) whose
// only "history" is the failed outbound bounce, and the real thread on the SECONDARY (+1 647…) over
// iMessage. The resolver must pick the secondary, and must never nominate the dead primary.

const test = require('node:test');
const assert = require('node:assert');

const outboundTarget = require('../lib/outboundTarget');

test('isLikelyHandle: accepts phones + emails, rejects contacts-id / junk', () => {
  assert.strictEqual(outboundTarget.isLikelyHandle('+14379973912'), true);
  assert.strictEqual(outboundTarget.isLikelyHandle('(647) 781-7251'), true);
  assert.strictEqual(outboundTarget.isLikelyHandle('friend@example.com'), true);
  // A `contacts-id` contact_points value appdb unions into `values` — must be dropped.
  assert.strictEqual(outboundTarget.isLikelyHandle('1B126704-7D56-4CB8-86AE-000000000000:ABPerson'), false);
  assert.strictEqual(outboundTarget.isLikelyHandle('123'), false); // too few digits
  assert.strictEqual(outboundTarget.isLikelyHandle('   '), false);
  assert.strictEqual(outboundTarget.isLikelyHandle(null), false);
});

test('buildTargetQuery: inlines only handle-shaped literals, escaping quotes', () => {
  const sql = outboundTarget.buildTargetQuery(["+14379973912", "o'brien@example.com"]);
  assert.match(sql, /h\.id IN \('\+14379973912', 'o''brien@example\.com'\)/);
  // Excludes failed outbounds from "good" history so a bounce can't nominate its own handle.
  assert.match(sql, /is_from_me = 0 OR m\.is_sent = 1/);
  assert.match(sql, /m\.error = 0 OR m\.error IS NULL/);
  assert.match(sql, /GROUP BY h\.id, m\.service/);
});

test('normalizeService: only iMessage is blue; SMS/RCS/MMS/unknown → text (sms)', () => {
  assert.strictEqual(outboundTarget.normalizeService('iMessage'), 'imessage');
  assert.strictEqual(outboundTarget.normalizeService('SMS'), 'sms');
  // RCS is a GREEN text service (the Harry bug): it must NOT resolve to iMessage.
  assert.strictEqual(outboundTarget.normalizeService('RCS'), 'sms');
  assert.strictEqual(outboundTarget.normalizeService('MMS'), 'sms');
  // Empty/unknown routes as text too — never queue an undeliverable blue bubble on a guess.
  assert.strictEqual(outboundTarget.normalizeService(''), 'sms');
  assert.strictEqual(outboundTarget.normalizeService(undefined), 'sms');
});

test('pickBestTarget: a live RCS thread resolves to text (sms), not iMessage', () => {
  // Harry: newest good message is RCS (green). Must route as text or the send bounces "Not Delivered".
  const best = outboundTarget.pickBestTarget([
    { handle: '+16043753474', service: 'RCS', last_good: 900000000 },
    { handle: '+16043753474', service: 'iMessage', last_good: 500000000 },
  ]);
  assert.deepStrictEqual(best, { handle: '+16043753474', service: 'sms' });
});

test('pickBestTarget: newest good message wins; skips rows with no good history', () => {
  const best = outboundTarget.pickBestTarget([
    { handle: '+14379973912', service: 'iMessage', last_good: null }, // primary: only the bounce → excluded by SQL
    { handle: '+16477817251', service: 'iMessage', last_good: 700000000 }, // real thread
    { handle: '+16477817251', service: 'SMS', last_good: 400000000 },
  ]);
  assert.deepStrictEqual(best, { handle: '+16477817251', service: 'imessage' });
});

test('pickBestTarget: an SMS-only number resolves to service "sms"', () => {
  const best = outboundTarget.pickBestTarget([
    { handle: '+15551230000', service: 'SMS', last_good: 900000000 },
  ]);
  assert.deepStrictEqual(best, { handle: '+15551230000', service: 'sms' });
});

test('pickBestTarget: no usable rows → null', () => {
  assert.strictEqual(outboundTarget.pickBestTarget([]), null);
  assert.strictEqual(outboundTarget.pickBestTarget([{ handle: '', last_good: 1 }]), null);
  assert.strictEqual(outboundTarget.pickBestTarget([{ handle: '+1555', last_good: NaN }]), null);
});

test('resolveOutboundTarget: Daniel scenario — picks the reachable secondary over the primary', () => {
  const seen = {};
  // chat.db as it looked at bug time: the primary had ONLY a failed outbound (so the query yields no
  // "good" row for it), while the secondary carries the live delivered iMessage thread.
  const queryImpl = (sql) => {
    seen.sql = sql;
    return [
      { handle: '+16477817251', service: 'iMessage', last_good: 715000000 },
      // (the primary +14379973912 produces no good row — its only message is is_from_me=1,is_sent=0)
    ];
  };

  const target = outboundTarget.resolveOutboundTarget({
    handles: ['+14379973912', 'danielmdubois@hotmail.com', '+16477817251', 'garbage:ABPerson'],
    queryImpl,
  });

  assert.deepStrictEqual(target, { handle: '+16477817251', service: 'imessage' });
  // The non-handle contact_points value was filtered out before the query.
  assert.ok(!seen.sql.includes('ABPerson'), 'junk value must not reach the SQL');
  assert.match(seen.sql, /'\+14379973912'/);
  assert.match(seen.sql, /'\+16477817251'/);
});

test('resolveOutboundTarget: no handle-shaped candidates → null (no query attempted)', () => {
  let called = false;
  const target = outboundTarget.resolveOutboundTarget({
    handles: ['garbage:ABPerson', '', null],
    queryImpl: () => {
      called = true;
      return [];
    },
  });
  assert.strictEqual(target, null);
  assert.strictEqual(called, false);
});

test('resolveOutboundTarget: a query/read failure resolves to null (caller keeps its handle)', () => {
  const target = outboundTarget.resolveOutboundTarget({
    handles: ['+14379973912'],
    queryImpl: () => {
      throw new Error('no Full Disk Access');
    },
  });
  assert.strictEqual(target, null);
});

test('resolveOutboundTarget: dedupes candidates before building the query', () => {
  const seen = {};
  outboundTarget.resolveOutboundTarget({
    handles: ['+14379973912', '+14379973912', ' +14379973912 '.trim()],
    queryImpl: (sql) => {
      seen.sql = sql;
      return [];
    },
  });
  const occurrences = (seen.sql.match(/\+14379973912/g) || []).length;
  assert.strictEqual(occurrences, 1);
});
