'use strict';

// Unit tests for lib/vcardSweep.js — the PURE proposal builder for shared contact cards (matcher +
// parser + change-diff glue). Nothing is applied; it returns token-less confirm-then-apply proposals.
// The impure scanVcardAttachments is not exercised here (it needs the native driver + chat.db).

const test = require('node:test');
const assert = require('node:assert');

const { buildVcardProposals, buildVcardPhotoFills, keepChangedFields } = require('../lib/vcardSweep');

// A renderable JPEG magic-byte prefix so the parser's sniffer classifies the embedded avatar.
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString(
  'base64',
);

/** A friend row in the `listContactsForSearch`-shaped roster buildVcardProposals expects. */
function person(over = {}) {
  return {
    personId: 'p1',
    name: 'Jane Doe',
    values: ['+1 415 555 0100'],
    current: { email: 'old@doe.com', phone: '+14155550100', mailingAddress: '1 Old Rd, Reno, NV 89501', birthday: null },
    ...over,
  };
}

function vcard(lines) {
  return ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD'].join('\r\n');
}

test('buildVcardProposals: matched sender → proposal with only CHANGED, validated fields', () => {
  const cards = [
    {
      handle: '4155550100',
      timestampMs: 1_000,
      vcard: vcard([
        'FN:Jane Doe',
        'EMAIL;type=pref:jane.new@doe.com', // changed
        'ADR;type=HOME:;;412 Main St Apt 3;Springfield;IL;62704;USA', // changed
        'BDAY:1990-03-14', // new (was null)
      ]),
    },
  ];

  const proposals = buildVcardProposals({ cards, people: [person()] });

  assert.strictEqual(proposals.length, 1);
  assert.strictEqual(proposals[0].personId, 'p1');
  assert.ok(!('token' in proposals[0])); // unsolicited card → no request token
  assert.deepStrictEqual(proposals[0].fields.sort(), ['birthday', 'email', 'mailing_address']);
  assert.strictEqual(proposals[0].answers.email, 'jane.new@doe.com');
  assert.match(proposals[0].answers.mailing_address, /412 Main St/);
  assert.deepStrictEqual(proposals[0].answers.birthday, { month: 3, day: 14, year: 1990 });
  assert.match(proposals[0].reply.text, /contact card/i);
});

test('buildVcardPhotoFills: a matched sender whose card has a renderable photo → { personId, photo }', () => {
  const cards = [
    { handle: '4155550100', timestampMs: 1_000, vcard: vcard(['FN:Jane Doe', `PHOTO;ENCODING=b;TYPE=JPEG:${JPEG_B64}`]) },
  ];

  const fills = buildVcardPhotoFills({ cards, people: [person()] });

  assert.strictEqual(fills.length, 1);
  assert.strictEqual(fills[0].personId, 'p1');
  assert.strictEqual(fills[0].photo, `data:image/jpeg;base64,${JPEG_B64}`);
});

test('buildVcardPhotoFills: newest card wins, and a photoless / unknown-sender card yields nothing', () => {
  const cards = [
    { handle: '4155550100', timestampMs: 1_000, vcard: vcard(['FN:Jane Doe']) }, // no photo
    { handle: '4155550100', timestampMs: 2_000, vcard: vcard(['FN:Jane Doe', `PHOTO;ENCODING=b;TYPE=JPEG:${JPEG_B64}`]) },
    { handle: '9999999999', timestampMs: 3_000, vcard: vcard(['FN:Stranger', `PHOTO;ENCODING=b;TYPE=JPEG:${JPEG_B64}`]) }, // not a friend
  ];

  const fills = buildVcardPhotoFills({ cards, people: [person()] });

  assert.strictEqual(fills.length, 1, 'only the matched friend, once');
  assert.strictEqual(fills[0].photo, `data:image/jpeg;base64,${JPEG_B64}`);
});

test('buildVcardProposals: fields matching stored values are dropped (only-changed)', () => {
  const cards = [
    {
      handle: '4155550100',
      timestampMs: 1_000,
      vcard: vcard([
        'EMAIL:old@doe.com', // SAME as stored → dropped
        'TEL:+1 (415) 555-0100', // SAME number, different formatting → dropped
        'ADR:;;99 New Ave;Reno;NV;89502;', // changed → kept
      ]),
    },
  ];

  const proposals = buildVcardProposals({ cards, people: [person()] });

  assert.strictEqual(proposals.length, 1);
  assert.deepStrictEqual(proposals[0].fields, ['mailing_address']);
});

test('buildVcardProposals: a card that changes nothing yields no proposal', () => {
  const cards = [
    { handle: '4155550100', timestampMs: 1_000, vcard: vcard(['EMAIL:old@doe.com', 'TEL:+14155550100']) },
  ];

  const proposals = buildVcardProposals({ cards, people: [person()] });

  assert.deepStrictEqual(proposals, []);
});

test('buildVcardProposals: an unmatched sender is skipped (no strangers)', () => {
  const cards = [
    { handle: '9995550000', timestampMs: 1_000, vcard: vcard(['EMAIL:someone@else.com']) },
  ];

  const proposals = buildVcardProposals({ cards, people: [person()] });

  assert.deepStrictEqual(proposals, []);
});

test('buildVcardProposals: a malformed / non-vCard attachment yields nothing', () => {
  const cards = [
    { handle: '4155550100', timestampMs: 1_000, vcard: 'this is not a vcard at all' },
  ];

  const proposals = buildVcardProposals({ cards, people: [person()] });

  assert.deepStrictEqual(proposals, []);
});

test('buildVcardProposals: a malformed value is dropped by the shared validators', () => {
  const cards = [
    {
      handle: '4155550100',
      timestampMs: 1_000,
      // A garbage EMAIL fails validateModelEmail; a valid changed ADR still comes through.
      vcard: vcard(['EMAIL:not-an-email', 'ADR:;;5 Fixed St;Reno;NV;89503;']),
    },
  ];

  const proposals = buildVcardProposals({ cards, people: [person()] });

  assert.strictEqual(proposals.length, 1);
  assert.deepStrictEqual(proposals[0].fields, ['mailing_address']);
  assert.ok(!('email' in proposals[0].answers));
});

test('buildVcardProposals: matches a friend by a SECONDARY contact-point handle (email)', () => {
  const cards = [
    { handle: 'jane.alt@doe.com', timestampMs: 1_000, vcard: vcard(['TEL:+1 212 555 7777']) },
  ];
  const roster = [person({ values: ['+1 415 555 0100', 'jane.alt@doe.com'] })];

  const proposals = buildVcardProposals({ cards, people: roster });

  assert.strictEqual(proposals.length, 1);
  assert.deepStrictEqual(proposals[0].fields, ['phone']);
  assert.strictEqual(proposals[0].answers.phone, '+12125557777');
});

test('keepChangedFields: birthday only changes when month/day differ or a new year is added', () => {
  const stored = { birthday: { month: 3, day: 14 } };

  const sameNoYear = keepChangedFields({ birthday: { month: 3, day: 14 } }, stored);
  const addYear = keepChangedFields({ birthday: { month: 3, day: 14, year: 1990 } }, stored);
  const diffDay = keepChangedFields({ birthday: { month: 3, day: 15 } }, stored);

  assert.deepStrictEqual(sameNoYear.fields, []);
  assert.deepStrictEqual(addYear.fields, ['birthday']);
  assert.deepStrictEqual(diffDay.fields, ['birthday']);
});
