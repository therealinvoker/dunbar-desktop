'use strict';

// Unit tests for the iMessage candidate producer's pure pieces: the attributedBody typedstream
// decode, the family/birthday keyword filter, Apple-epoch conversion, and row→candidate mapping.
// These exercise the decode path against SYNTHETIC blobs/rows — the real chat.db is never touched
// (per the WS-B constraint). The DB-opening `scanCandidates` is covered separately for the
// missing-DB soft-fail; its SQL/iterate path needs the real driver + a fixture and is validated by
// the WhatsApp producer's synthetic-DB test (same driver, same iterate contract).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  decodeAttributedBody,
  getText,
  matchesKeywords,
  appleDateToIso,
  rowToCandidate,
  buildScanQuery,
  scanCandidates,
} = require('../lib/chatdbCandidates');

// Build a minimal streamtyped-style blob: "...NSString" + framing '+' + length prefix + UTF-8 body.
// `multiByte` exercises the 0x81 (u16 LE) length prefix; otherwise a single-byte length is used.
function attributedBody(text, { multiByte = false } = {}) {
  const marker = Buffer.from('streamtyped...NSString', 'latin1');
  const framing = Buffer.from([0x84, 0x84, 0x2b]); // a couple of bytes then the '+' (0x2b) frame
  const body = Buffer.from(text, 'utf8');
  let lenPart;
  if (multiByte) {
    const l = Buffer.alloc(2);
    l.writeUInt16LE(body.length, 0);
    lenPart = Buffer.concat([Buffer.from([0x81]), l]);
  } else {
    lenPart = Buffer.from([body.length]); // caller keeps body < 129 bytes for the 1-byte path
  }
  return Buffer.concat([marker, framing, lenPart, body]);
}

test('decodeAttributedBody: decodes a single-byte length-prefixed NSString body', () => {
  const blob = attributedBody('my son Jake turns 5');

  const decoded = decodeAttributedBody(blob);

  assert.strictEqual(decoded, 'my son Jake turns 5');
});

test('decodeAttributedBody: decodes a 0x81 multi-byte (u16 LE) length prefix', () => {
  const long = `Happy birthday to my daughter ${'x'.repeat(200)}`;
  const blob = attributedBody(long, { multiByte: true });

  const decoded = decodeAttributedBody(blob);

  assert.strictEqual(decoded, long);
});

test('decodeAttributedBody: no NSString/NSMutableString marker → null', () => {
  const decoded = decodeAttributedBody(Buffer.from('just some bytes with no marker', 'latin1'));

  assert.strictEqual(decoded, null);
});

test('decodeAttributedBody: empty / non-buffer input → null (never throws)', () => {
  assert.strictEqual(decodeAttributedBody(null), null);
  assert.strictEqual(decodeAttributedBody(undefined), null);
  assert.strictEqual(decodeAttributedBody(Buffer.alloc(0)), null);
});

test('decodeAttributedBody: malformed/truncated blob fails SOFT (returns null, no throw)', () => {
  // Marker present but the length prefix runs off the end of the buffer.
  const truncated = Buffer.from('NSString', 'latin1');

  let result;
  assert.doesNotThrow(() => {
    result = decodeAttributedBody(truncated);
  });
  assert.strictEqual(result, null);
});

test('getText: prefers a non-empty text column, else decodes the blob', () => {
  const fromText = getText('  hello world  ', attributedBody('ignored'));
  const fromBlob = getText('', attributedBody('my wife Sarah'));
  const emptyBoth = getText('   ', null);

  assert.strictEqual(fromText, 'hello world');
  assert.strictEqual(fromBlob, 'my wife Sarah');
  assert.strictEqual(emptyBoth, null);
});

test('matchesKeywords: matches family/birthday cues in both directions, rejects unrelated text', () => {
  assert.strictEqual(matchesKeywords('Happy birthday!!'), true);
  assert.strictEqual(matchesKeywords('my wife is amazing'), true);
  assert.strictEqual(matchesKeywords('she turns 30 tomorrow'), true);
  assert.strictEqual(matchesKeywords('born in Toronto'), true);
  assert.strictEqual(matchesKeywords('our anniversary is soon'), true);

  assert.strictEqual(matchesKeywords('lunch tomorrow?'), false);
  assert.strictEqual(matchesKeywords('reborn as a cyclist'), false); // \bborn\b word boundary
  assert.strictEqual(matchesKeywords(''), false);
});

test('appleDateToIso: converts seconds and nanoseconds since 2001, null for empty', () => {
  const secs = 631_152_000; // 2021-01-01 in seconds-since-2001

  assert.strictEqual(appleDateToIso(secs), '2021-01-01');
  assert.strictEqual(appleDateToIso(secs * 1_000_000_000), '2021-01-01'); // ns variant
  assert.strictEqual(appleDateToIso(0), null);
  assert.strictEqual(appleDateToIso(null), null);
});

test('rowToCandidate: text column + keyword → source-tagged imessage candidate', () => {
  const row = {
    rowid: 42,
    text: 'my wife Sarah says hi',
    attributedBody: null,
    date: 631_152_000_000_000_000, // ns
    is_from_me: 0,
    handle: '+15551234567',
  };

  const candidate = rowToCandidate(row);

  assert.deepStrictEqual(candidate, {
    id: '42',
    source: 'imessage',
    text: 'my wife Sarah says hi',
    handle: '+15551234567',
    date: '2021-01-01',
    is_from_me: 0,
  });
});

test('rowToCandidate: empty text falls back to attributedBody decode', () => {
  const row = {
    rowid: 7,
    text: '',
    attributedBody: attributedBody('my son Jake turns 6 next week'),
    date: 631_152_000,
    is_from_me: 1,
    handle: null, // is_from_me messages have no counterparty handle in the simple join
  };

  const candidate = rowToCandidate(row);

  assert.strictEqual(candidate.text, 'my son Jake turns 6 next week');
  assert.strictEqual(candidate.source, 'imessage');
  assert.strictEqual(candidate.is_from_me, 1);
  assert.strictEqual(candidate.handle, 'me/unknown');
});

test('rowToCandidate: decodable text without a family/birthday keyword → null', () => {
  const row = {
    rowid: 9,
    text: 'see you at the office at 3',
    attributedBody: null,
    date: 631_152_000,
    is_from_me: 0,
    handle: '+15550009999',
  };

  const candidate = rowToCandidate(row);

  assert.strictEqual(candidate, null);
});

test('rowToCandidate: drops a tapback via associated_message_type (add + remove reaction codes)', () => {
  // The decoded body even carries a family keyword ("husband") from the quoted original — proof the
  // reaction must be excluded by TYPE, before any keyword match.
  const base = {
    text: 'Loved “my husband Luke says hi”',
    attributedBody: null,
    date: 631_152_000,
    is_from_me: 0,
    handle: '+15551234567',
  };

  const added = rowToCandidate({ ...base, rowid: 300, associated_message_type: 2000 });
  const custom = rowToCandidate({ ...base, rowid: 301, associated_message_type: 2006 });
  const removed = rowToCandidate({ ...base, rowid: 302, associated_message_type: 3000 });

  assert.strictEqual(added, null);
  assert.strictEqual(custom, null);
  assert.strictEqual(removed, null);
});

test('rowToCandidate: drops a tapback via the "Reacted … to \\"…\\"" text fallback (type absent)', () => {
  // No associated_message_type on the row (decode-only path); the text prefix must catch it.
  const reacted = rowToCandidate({
    rowid: 310,
    text: 'Reacted ❤️ to “my husband Luke: Hi you guys!!”',
    attributedBody: null,
    date: 631_152_000,
    is_from_me: 0,
    handle: '+15551234567',
  });
  const loved = rowToCandidate({
    rowid: 311,
    text: 'Loved “my wife Sarah is the best”',
    attributedBody: null,
    date: 631_152_000,
    is_from_me: 0,
    handle: '+15551234567',
  });

  assert.strictEqual(reacted, null);
  assert.strictEqual(loved, null);
});

test('rowToCandidate: does NOT drop a legit message that merely starts with a reaction word', () => {
  // "Liked the restaurant…" has no quoted segment right after the verb → not a tapback. It also
  // needs a family/birthday keyword to survive, so pair it with one.
  const genuine = rowToCandidate({
    rowid: 320,
    text: 'Liked the restaurant we went to for my wife Paola’s birthday',
    attributedBody: null,
    date: 631_152_000,
    is_from_me: 0,
    handle: '+15551234567',
    associated_message_type: 0,
  });

  assert.ok(genuine, 'a real message starting with "Liked" is kept');
  assert.strictEqual(genuine.text, 'Liked the restaurant we went to for my wife Paola’s birthday');
});

test('rowToCandidate: drops Dunbar\'s own outreach message but keeps a real "my wife" message', () => {
  // Dunbar's request-info template carries family/birthday keywords ("birthday", "mailing address")
  // so it clears matchesKeywords — the outreach filter is what must drop it (a false positive).
  const outreach = {
    rowid: 100,
    text:
      "Hi Ryan, this is Ryan Holmes's assistant Dunbar. Ryan Holmes asked me to reach out so I can "
      + 'help them keep in better touch with you. They were hoping to get your mailing address, '
      + 'birthday, email address, and phone number. If you\'d be so kind, you can enter it here: '
      + 'https://dunbar.example/x',
    attributedBody: null,
    date: 631_152_000,
    is_from_me: 1,
    handle: '+15551234567',
  };
  const genuine = {
    rowid: 101,
    text: 'my wife Paola is coming to dinner',
    attributedBody: null,
    date: 631_152_000,
    is_from_me: 0,
    handle: '+15551234567',
  };

  const droppedOutreach = rowToCandidate(outreach);
  const keptGenuine = rowToCandidate(genuine);

  assert.strictEqual(droppedOutreach, null);
  assert.strictEqual(keptGenuine.text, 'my wife Paola is coming to dinner');
});

test('buildScanQuery: always excludes reactions; adds the date cutoff only when bounded', () => {
  const bounded = buildScanQuery(100000);
  const unbounded = buildScanQuery(null);

  assert.match(bounded, /FROM message m/);
  assert.match(bounded, /LEFT JOIN handle h/);
  assert.match(bounded, />= 100000/);
  assert.match(bounded, /ORDER BY m\.date DESC/);
  // The tapback exclusion is present in BOTH forms; only the date cutoff is conditional.
  assert.match(bounded, /COALESCE\(m\.associated_message_type, 0\) = 0/);
  assert.match(unbounded, /WHERE COALESCE\(m\.associated_message_type, 0\) = 0/);
  assert.match(unbounded, /SELECT[\s\S]*m\.associated_message_type\s+AS associated_message_type/);
  assert.doesNotMatch(unbounded, />= /); // no date cutoff when unbounded
});

test('scanCandidates: a missing chat.db returns an empty list (never throws)', () => {
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-chatdb-')), 'nope.db');

  let result;
  assert.doesNotThrow(() => {
    result = scanCandidates({ chatDb: missing });
  });
  assert.deepStrictEqual(result, []);
});
