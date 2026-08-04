'use strict';

// Unit tests for lib/vcard.js — the pure, dependency-free vCard parser. Covers vCard 3.0 + 4.0,
// multi-value TEL/EMAIL/ADR preference selection, structured ADR formatting, birthday shapes, line
// folding, and non-vCard input.

const test = require('node:test');
const assert = require('node:assert');

const {
  extractVcardFields,
  extractVcardPhoto,
  sniffImageMime,
  formatAdr,
  parseVcard,
  parseVcardBirthday,
  unfoldLines,
} = require('../lib/vcard');

// Minimal magic-byte prefixes (padded to >= 12 bytes) so the sniffer can classify a decoded avatar.
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const HEIC_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]); // ftypheic
const B64 = (buf) => buf.toString('base64');

const VCARD_3 = [
  'BEGIN:VCARD',
  'VERSION:3.0',
  'N:Doe;Jane;;;',
  'FN:Jane Doe',
  'TEL;type=HOME:+1 415 555 0100',
  'TEL;type=CELL;type=pref:+1 415 555 0199',
  'EMAIL;type=WORK:jane@work.com',
  'EMAIL;type=HOME;type=pref:jane@doe.com',
  'ADR;type=HOME;type=pref:;;412 Main St Apt 3;Springfield;IL;62704;USA',
  'BDAY:1990-03-14',
  'END:VCARD',
  '',
].join('\r\n');

test('extractVcardFields: vCard 3.0 picks PREF values and formats the address', () => {
  const fields = extractVcardFields(VCARD_3);

  assert.strictEqual(fields.name, 'Jane Doe');
  assert.strictEqual(fields.email, 'jane@doe.com'); // PREF beats the WORK email
  assert.strictEqual(fields.phone, '+1 415 555 0199'); // PREF cell beats the home number
  assert.strictEqual(fields.mailing_address, '412 Main St Apt 3, Springfield, IL 62704, USA');
  assert.deepStrictEqual(fields.birthday, { month: 3, day: 14, year: 1990 });
});

test('extractVcardFields: vCard 4.0 (tel: scheme, PREF=1, --MMDD birthday, N fallback name)', () => {
  const vcard4 = [
    'BEGIN:VCARD',
    'VERSION:4.0',
    'N:Ng;Alex;;;',
    'TEL;TYPE=cell;PREF=1:tel:+14155550142',
    'EMAIL:alex@ng.example',
    'ADR;TYPE=home:;;9 Elm Ave;Portland;OR;97201;',
    'BDAY:--0314',
    'END:VCARD',
  ].join('\n');

  const fields = extractVcardFields(vcard4);

  assert.strictEqual(fields.name, 'Alex Ng'); // from N (Given Family)
  assert.strictEqual(fields.phone, '+14155550142'); // tel: scheme stripped
  assert.strictEqual(fields.email, 'alex@ng.example');
  assert.strictEqual(fields.mailing_address, '9 Elm Ave, Portland, OR 97201');
  assert.deepStrictEqual(fields.birthday, { month: 3, day: 14 }); // no year
});

test('extractVcardFields: falls back to the first value when nothing is PREF/typed', () => {
  const vcard = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'FN:No Types',
    'TEL:+1 212 555 0001',
    'TEL:+1 212 555 0002',
    'END:VCARD',
  ].join('\n');

  const fields = extractVcardFields(vcard);

  assert.strictEqual(fields.phone, '+1 212 555 0001');
  assert.strictEqual(fields.email, '');
  assert.strictEqual(fields.mailing_address, '');
  assert.strictEqual(fields.birthday, null);
});

test('extractVcardFields: non-vCard / empty text yields null', () => {
  assert.strictEqual(extractVcardFields('just a normal message'), null);
  assert.strictEqual(extractVcardFields(''), null);
});

// ── PHOTO (Capability B) ──────────────────────────────────────────────────────────────────────────

test('sniffImageMime: classifies renderable images by magic bytes and rejects HEIC/garbage', () => {
  assert.strictEqual(sniffImageMime(JPEG_BYTES), 'image/jpeg');
  assert.strictEqual(sniffImageMime(PNG_BYTES), 'image/png');
  assert.strictEqual(sniffImageMime(Buffer.from('GIF89a-----xx')), 'image/gif');
  assert.strictEqual(sniffImageMime(Buffer.from('RIFF____WEBPxx')), 'image/webp');
  assert.strictEqual(sniffImageMime(HEIC_BYTES), ''); // HEIC → not renderable
  assert.strictEqual(sniffImageMime(Buffer.from('nope')), '');
});

test('extractVcardPhoto: vCard 3.0 embedded base64 → canonical data:image/jpeg URI', () => {
  const props = parseVcard(
    ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Pic Person', `PHOTO;ENCODING=b;TYPE=JPEG:${B64(JPEG_BYTES)}`, 'END:VCARD'].join(
      '\n',
    ),
  );

  const photo = extractVcardPhoto(props);

  assert.strictEqual(photo, `data:image/jpeg;base64,${B64(JPEG_BYTES)}`);
});

test('extractVcardPhoto: vCard 4.0 inline data URI is normalized via a real byte sniff (not the declared mime)', () => {
  // Declares png but the bytes are jpeg — we trust the sniff, so it comes back image/jpeg.
  const props = parseVcard(
    ['BEGIN:VCARD', 'VERSION:4.0', 'FN:Data URI', `PHOTO:data:image/png;base64,${B64(JPEG_BYTES)}`, 'END:VCARD'].join(
      '\n',
    ),
  );

  const photo = extractVcardPhoto(props);

  assert.strictEqual(photo, `data:image/jpeg;base64,${B64(JPEG_BYTES)}`);
});

test('extractVcardPhoto: skips HEIC, remote URLs, and oversized embeds (renderable-only, size-capped)', () => {
  const heic = parseVcard(['BEGIN:VCARD', `PHOTO;ENCODING=b;TYPE=HEIC:${B64(HEIC_BYTES)}`, 'END:VCARD'].join('\n'));
  const remote = parseVcard(
    ['BEGIN:VCARD', 'PHOTO;MEDIATYPE=image/jpeg:https://example.com/me.jpg', 'END:VCARD'].join('\n'),
  );
  const huge = parseVcard(
    ['BEGIN:VCARD', `PHOTO;ENCODING=b;TYPE=JPEG:${B64(Buffer.concat([JPEG_BYTES, Buffer.alloc(600 * 1024)]))}`, 'END:VCARD'].join(
      '\n',
    ),
  );

  assert.strictEqual(extractVcardPhoto(heic), '', 'HEIC is skipped (not renderable)');
  assert.strictEqual(extractVcardPhoto(remote), '', 'remote URL is skipped (never fetched)');
  assert.strictEqual(extractVcardPhoto(huge), '', 'oversized embed is skipped (size cap)');
});

test('extractVcardFields: includes a parsed photo, and "" when the card has none', () => {
  const withPhoto = extractVcardFields(
    ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Has Photo', `PHOTO;ENCODING=b;TYPE=PNG:${B64(PNG_BYTES)}`, 'END:VCARD'].join('\n'),
  );
  const withoutPhoto = extractVcardFields(['BEGIN:VCARD', 'VERSION:3.0', 'FN:No Photo', 'END:VCARD'].join('\n'));

  assert.strictEqual(withPhoto.photo, `data:image/png;base64,${B64(PNG_BYTES)}`);
  assert.strictEqual(withoutPhoto.photo, '');
});

test('unfoldLines: rejoins RFC-6350 folded continuation lines', () => {
  const folded = 'ADR:;;123 Really Long Street Name \r\n That Wrapped;City;ST;00000;';
  const lines = unfoldLines(folded);

  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /123 Really Long Street Name That Wrapped/);
});

test('formatAdr: drops empty components and keeps an unstructured value as-is', () => {
  const structured = formatAdr(';;100 A St;Reno;NV;89501;');
  const unstructured = formatAdr('PO Box 5, Somewhere');

  assert.strictEqual(structured, '100 A St, Reno, NV 89501');
  assert.strictEqual(unstructured, 'PO Box 5, Somewhere');
});

test('parseVcardBirthday: handles YYYYMMDD, implausible years, and slashed dates', () => {
  assert.deepStrictEqual(parseVcardBirthday('19851101'), { month: 11, day: 1, year: 1985 });
  // Year 0000 (vCard "no year" sentinel) is dropped, month/day kept.
  assert.deepStrictEqual(parseVcardBirthday('00001225'), { month: 12, day: 25 });
  assert.deepStrictEqual(parseVcardBirthday('3/14/1990'), { month: 3, day: 14, year: 1990 });
  assert.strictEqual(parseVcardBirthday('nonsense'), null);
});
