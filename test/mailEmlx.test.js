'use strict';

// Unit tests for lib/mailEmlx.js — the pure-JS `.emlx` reader + MIME text extractor. All fixtures
// are SYNTHETIC (built in-test); we never read the user's real Mail store.

const test = require('node:test');
const assert = require('node:assert');

const {
  stripEmlxEnvelope,
  decodeQuotedPrintable,
  decodeBody,
  htmlToText,
  parseAddresses,
  decodeEncodedWords,
  parseEmlx,
} = require('../lib/mailEmlx');

/** Wrap a raw RFC-822 message string in the `.emlx` envelope (byte-count line + trailer plist). */
function makeEmlx(message, { trailer = true } = {}) {
  const body = Buffer.from(message, 'utf8');
  const head = Buffer.from(`${body.length}\n`, 'ascii');
  const tail = trailer
    ? Buffer.from('\n<?xml version="1.0"?>\n<plist><dict></dict></plist>\n', 'utf8')
    : Buffer.alloc(0);
  return Buffer.concat([head, body, tail]);
}

test('stripEmlxEnvelope: uses the byte-count prefix and drops the trailer plist', () => {
  const msg = 'Subject: hi\r\n\r\nbody text';
  const emlx = makeEmlx(msg);
  const stripped = stripEmlxEnvelope(emlx).toString('utf8');
  assert.strictEqual(stripped, msg);
  assert.ok(!stripped.includes('plist'));
});

test('stripEmlxEnvelope: falls back to cutting the trailer when the byte count is missing', () => {
  const raw = Buffer.from('Subject: x\r\n\r\nhello\n<?xml version="1.0"?>\n<plist></plist>', 'utf8');
  const stripped = stripEmlxEnvelope(raw).toString('utf8');
  assert.ok(stripped.startsWith('Subject: x'));
  assert.ok(!stripped.includes('plist'));
});

test('decodeQuotedPrintable: decodes =XX and soft line breaks', () => {
  assert.strictEqual(decodeQuotedPrintable('caf=C3=A9').toString('utf8'), 'café');
  assert.strictEqual(decodeQuotedPrintable('a=\r\nb').toString('utf8'), 'ab');
});

test('decodeBody: base64 + quoted-printable + plain all yield readable text', () => {
  const b64 = Buffer.from('my wife Sarah', 'utf8').toString('base64');
  assert.strictEqual(decodeBody(Buffer.from(b64), 'base64', 'utf-8'), 'my wife Sarah');
  assert.strictEqual(decodeBody(Buffer.from('my son=20Leo'), 'quoted-printable', 'utf-8'), 'my son Leo');
  assert.strictEqual(decodeBody(Buffer.from('plain body'), '7bit', 'utf-8'), 'plain body');
});

test('htmlToText: strips tags/scripts and decodes entities, keeping the words', () => {
  const html = '<style>x{}</style><p>my daughter&#39;s birthday is <b>March&nbsp;3</b></p><script>1</script>';
  const text = htmlToText(html);
  assert.match(text, /my daughter's birthday is March 3/);
  assert.ok(!/</.test(text));
});

test('parseAddresses: pulls bare addresses out of a From/To header, lowercased + deduped', () => {
  assert.deepStrictEqual(parseAddresses('"Sarah" <Sarah@Example.com>, sarah@example.com'), ['sarah@example.com']);
  assert.deepStrictEqual(parseAddresses('a@b.com, c@d.org'), ['a@b.com', 'c@d.org']);
  assert.deepStrictEqual(parseAddresses(''), []);
});

test('decodeEncodedWords: decodes RFC 2047 B and Q encoded-words in a subject', () => {
  const b = `=?utf-8?B?${Buffer.from('caf\u00e9', 'utf8').toString('base64')}?=`;
  assert.strictEqual(decodeEncodedWords(b), 'café');
  assert.strictEqual(decodeEncodedWords('=?utf-8?Q?my_son?='), 'my son');
});

test('parseEmlx: single-part text/plain → addresses, subject, and body text', () => {
  const msg = [
    'From: Sarah <sarah@example.com>',
    'To: me@myself.com',
    'Subject: hello',
    'Date: Mon, 03 Mar 2025 10:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'my wife loves it',
  ].join('\r\n');
  const parsed = parseEmlx(makeEmlx(msg));
  assert.deepStrictEqual(parsed.from, ['sarah@example.com']);
  assert.deepStrictEqual(parsed.to, ['me@myself.com']);
  assert.strictEqual(parsed.subject, 'hello');
  assert.match(parsed.text, /hello/);
  assert.match(parsed.text, /my wife loves it/);
  assert.strictEqual(parsed.bulk, false);
});

test('parseEmlx: multipart/alternative prefers the text/plain part over HTML', () => {
  const boundary = 'BOUND123';
  const msg = [
    'From: a@b.com',
    'Subject: s',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'plain: my brother Sam',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>html: my brother Sam</p>',
    `--${boundary}--`,
  ].join('\r\n');
  const parsed = parseEmlx(makeEmlx(msg));
  assert.match(parsed.text, /plain: my brother Sam/);
  assert.ok(!/html:/.test(parsed.text), 'HTML alternative is not used when text/plain exists');
});

test('parseEmlx: base64 quoted-printable body decodes; bulk header is detected', () => {
  const b64 = Buffer.from('my mom Joyce turns 60', 'utf8').toString('base64');
  const msg = [
    'From: news@list.com',
    'Subject: promo',
    'List-Unsubscribe: <mailto:unsub@list.com>',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64,
  ].join('\r\n');
  const parsed = parseEmlx(makeEmlx(msg));
  assert.match(parsed.text, /my mom Joyce turns 60/);
  assert.strictEqual(parsed.bulk, true, 'List-Unsubscribe marks the message as bulk');
});

test('parseEmlx: never throws on garbage input', () => {
  assert.doesNotThrow(() => parseEmlx(Buffer.from([0x00, 0x01, 0x02, 0xff])));
  assert.deepStrictEqual(parseEmlx(Buffer.alloc(0)).text, '');
});
