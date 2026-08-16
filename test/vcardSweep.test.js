'use strict';

// Unit tests for lib/vcardSweep.js — the PURE proposal builder for shared contact cards (matcher +
// parser + change-diff glue). Nothing is applied; it returns token-less confirm-then-apply proposals.
// The impure scanVcardAttachments is not exercised here (it needs the native driver + chat.db).

const test = require('node:test');
const assert = require('node:assert');

const {
  buildVcardProposals,
  buildVcardPhotoFills,
  resolveCardSubject,
  keepChangedFields,
} = require('../lib/vcardSweep');
const { extractVcardIdentity } = require('../lib/vcard');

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
      // A garbage EMAIL fails validateModelEmail; a valid changed ADR still comes through. The FN is
      // what attributes the card to Jane (see the identity tests below) — every real shared card
      // carries one, and without any identity evidence a card is now dropped rather than pinned on
      // whoever sent it.
      vcard: vcard(['FN:Jane Doe', 'EMAIL:not-an-email', 'ADR:;;5 Fixed St;Reno;NV;89503;']),
    },
  ];

  const proposals = buildVcardProposals({ cards, people: [person()] });

  assert.strictEqual(proposals.length, 1);
  assert.deepStrictEqual(proposals[0].fields, ['mailing_address']);
  assert.ok(!('email' in proposals[0].answers));
});

test('buildVcardProposals: matches a friend by a SECONDARY contact-point handle (email)', () => {
  // Jane texts from her alternate address and shares her own card announcing a new number.
  const cards = [
    { handle: 'jane.alt@doe.com', timestampMs: 1_000, vcard: vcard(['FN:Jane Doe', 'TEL:+1 212 555 7777']) },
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

// --- WHOSE card is it? ----------------------------------------------------------------------------
// The reported bug: Ryan Reid shared his BROTHER Ethan's contact card, and the sweep proposed writing
// Ethan's email and phone number onto Ryan's record — "Ryan Reid shared their email and phone number".
// A shared card says nothing about whose details it holds, so the subject is now identified on its own
// evidence, and a card that identifies nobody is dropped rather than pinned on the sender.

/** Ryan, the conversation partner who forwards his brother's card. */
function ryan(over = {}) {
  return person({
    personId: 'ryan',
    name: 'Ryan Reid',
    values: ['+16045551111', 'ryan@reid.com'],
    current: { email: 'ryan@reid.com', phone: '+16045551111', mailingAddress: '', birthday: null },
    ...over,
  });
}

/** Ethan's real card, exactly as shared: a different person who happens to share Ryan's surname. */
const ETHAN_CARD = vcard([
  'FN:Ethan Reid',
  'EMAIL;type=INTERNET;type=pref:ethanangus09@gmail.com',
  'TEL;type=CELL;type=VOICE;type=pref:+16043071535',
]);

test('a THIRD-PARTY card never updates the friend who shared it', () => {
  const cards = [{ handle: '+16045551111', timestampMs: 1_000, vcard: ETHAN_CARD }];

  const proposals = buildVcardProposals({ cards, people: [ryan()] });

  assert.deepStrictEqual(proposals, [], "Ethan's details are not Ryan's to receive");
});

test("a third party's PHOTO never becomes the sharer's avatar", () => {
  const cards = [
    {
      handle: '+16045551111',
      timestampMs: 1_000,
      vcard: vcard(['FN:Ethan Reid', 'TEL:+16043071535', `PHOTO;ENCODING=b;TYPE=JPEG:${JPEG_B64}`]),
    },
  ];

  // Worse than a bad suggestion: photo fills auto-apply with no review step.
  assert.deepStrictEqual(buildVcardPhotoFills({ cards, people: [ryan()] }), []);
});

test('a SHARED SURNAME is not an identity — "Ethan Reid" is not "Ryan Reid"', () => {
  // The discriminator has to look past the family name; brothers defeat any loose name match.
  const subject = resolveCardSubject(extractVcardIdentity(ETHAN_CARD), new Map(), [ryan()]);
  assert.strictEqual(subject, null);
});

test('a SELF-SHARE still updates the sharer — recognized by a contact point', () => {
  // Ryan shares his own card: the number Dunbar already reaches him on is on it, alongside a new email.
  const cards = [
    {
      handle: '+16045551111',
      timestampMs: 1_000,
      vcard: vcard(['FN:Ryan Reid', 'TEL:+16045551111', 'EMAIL:ryan.new@reid.com']),
    },
  ];

  const proposals = buildVcardProposals({ cards, people: [ryan()] });

  assert.strictEqual(proposals.length, 1);
  assert.strictEqual(proposals[0].personId, 'ryan');
  assert.deepStrictEqual(proposals[0].fields, ['email']);
  assert.strictEqual(proposals[0].answers.email, 'ryan.new@reid.com');
});

test('a self-share is recognized by an OLD contact point while every new one changes', () => {
  // The case best-picking one value would lose: a new mobile listed first, the known number beside it.
  const cards = [
    {
      handle: '+16045551111',
      timestampMs: 1_000,
      vcard: vcard(['FN:Ryan Reid', 'TEL;type=CELL;type=pref:+16049998888', 'TEL;type=HOME:+16045551111']),
    },
  ];

  const proposals = buildVcardProposals({ cards, people: [ryan()] });

  assert.strictEqual(proposals.length, 1, 'the old number proves it is his card; the new one is the update');
  assert.strictEqual(proposals[0].personId, 'ryan');
  assert.deepStrictEqual(proposals[0].fields, ['phone']);
});

test('a self-share with ALL-NEW contact points is recognized by name', () => {
  // Nothing on the card is known yet — exactly the update worth having — so the name has to carry it.
  const cards = [
    {
      handle: '+16045551111',
      timestampMs: 1_000,
      vcard: vcard(['FN:Ryan Reid', 'EMAIL:ryan.moved@reid.com']),
    },
  ];

  const proposals = buildVcardProposals({ cards, people: [ryan()] });

  assert.strictEqual(proposals.length, 1);
  assert.strictEqual(proposals[0].personId, 'ryan');
  assert.deepStrictEqual(proposals[0].fields, ['email']);
});

test("a third-party card lands on the RIGHT friend when Dunbar already knows them", () => {
  // Ethan is himself a friend, reachable on the number his card lists: the update is his, not Ryan's.
  const ethan = person({
    personId: 'ethan',
    name: 'Ethan Reid',
    values: ['+16043071535'],
    current: { email: '', phone: '+16043071535', mailingAddress: '', birthday: null },
  });
  const cards = [{ handle: '+16045551111', timestampMs: 1_000, vcard: ETHAN_CARD }];

  const proposals = buildVcardProposals({ cards, people: [ryan(), ethan] });

  assert.strictEqual(proposals.length, 1);
  assert.strictEqual(proposals[0].personId, 'ethan', 'attributed to the card\'s subject');
  assert.deepStrictEqual(proposals[0].fields, ['email']);
  assert.strictEqual(proposals[0].answers.email, 'ethanangus09@gmail.com');
});

test('an AMBIGUOUS name identifies nobody', () => {
  // Two friends of the same name and a card matching both: a coin flip is not attribution.
  const cards = [
    { handle: '+16045551111', timestampMs: 1_000, vcard: vcard(['FN:Chris Taylor', 'EMAIL:chris@new.com']) },
  ];
  const roster = [
    ryan(),
    person({ personId: 'c1', name: 'Chris Taylor', values: ['+16041110000'], current: {} }),
    person({ personId: 'c2', name: 'Chris Taylor', values: ['+16042220000'], current: {} }),
  ];

  assert.deepStrictEqual(buildVcardProposals({ cards, people: roster }), []);
});

test('a card with NO identity evidence at all is dropped, not pinned on the sender', () => {
  const cards = [{ handle: '+16045551111', timestampMs: 1_000, vcard: vcard(['EMAIL:someone@example.com']) }];

  assert.deepStrictEqual(buildVcardProposals({ cards, people: [ryan()] }), []);
});

test('identity matching ignores case, spacing and punctuation in a name', () => {
  const index = new Map();
  const roster = [person({ personId: 'p9', name: "Mary-Jane O'Hara", values: [] })];
  const subject = resolveCardSubject(extractVcardIdentity(vcard(['FN:mary jane ohara'])), index, roster);
  assert.deepStrictEqual(subject, { personId: 'p9', via: 'name' });
});

test('a contact point outranks a name when the two disagree', () => {
  // The card is titled with a nickname but carries Ethan's real number: trust the number.
  const ethan = person({ personId: 'ethan', name: 'Ethan Reid', values: ['+16043071535'], current: {} });
  const roster = [ryan(), person({ personId: 'nick', name: 'E Reid', values: ['+16047770000'], current: {} }), ethan];
  const subject = resolveCardSubject(
    extractVcardIdentity(vcard(['FN:E Reid', 'TEL:+16043071535'])),
    require('../lib/selfUpdatePoll').buildHandleIndex(roster),
    roster,
  );
  assert.deepStrictEqual(subject, { personId: 'ethan', via: 'handle' });
});

test('a card from a STRANGER is still ignored even when it identifies a friend', () => {
  // Sender gating is unchanged: we only look at cards from people Dunbar knows.
  const cards = [{ handle: '+15550000000', timestampMs: 1_000, vcard: vcard(['FN:Ryan Reid', 'EMAIL:x@reid.com']) }];

  assert.deepStrictEqual(buildVcardProposals({ cards, people: [ryan()] }), []);
});

test('a third-party proposal carries WHO shared it, so the row can name them', () => {
  const ethan = person({
    personId: 'ethan',
    name: 'Ethan Reid',
    values: ['+16043071535'],
    current: { email: '', phone: '+16043071535', mailingAddress: '', birthday: null },
  });
  const cards = [{ handle: '+16045551111', timestampMs: 1_000, vcard: ETHAN_CARD }];

  const [proposal] = buildVcardProposals({ cards, people: [ryan(), ethan] });

  assert.strictEqual(proposal.personId, 'ethan', 'the write still targets the subject');
  assert.deepStrictEqual(proposal.sharedBy, { personId: 'ryan', name: 'Ryan Reid' });
  assert.strictEqual(proposal.reply.text, 'Ryan Reid shared a contact card for Ethan Reid');
});

test('a self-share carries no sharer, so its copy stays as it was', () => {
  const cards = [
    {
      handle: '+16045551111',
      timestampMs: 1_000,
      vcard: vcard(['FN:Ryan Reid', 'TEL:+16045551111', 'EMAIL:ryan.new@reid.com']),
    },
  ];

  const [proposal] = buildVcardProposals({ cards, people: [ryan()] });

  assert.ok(!('sharedBy' in proposal), 'nothing to disambiguate when you share your own card');
  assert.strictEqual(proposal.reply.text, 'Shared a contact card for Ryan Reid');
});

test('the newest card still wins once the sharer rides along with it', () => {
  const ethan = person({
    personId: 'ethan',
    name: 'Ethan Reid',
    values: ['+16043071535'],
    current: { email: '', phone: '+16043071535', mailingAddress: '', birthday: null },
  });
  const older = vcard(['FN:Ethan Reid', 'TEL:+16043071535', 'EMAIL:old@gmail.com']);
  const newer = vcard(['FN:Ethan Reid', 'TEL:+16043071535', 'EMAIL:new@gmail.com']);
  const cards = [
    { handle: '+16045551111', timestampMs: 1_000, vcard: older },
    { handle: '+16045551111', timestampMs: 2_000, vcard: newer },
  ];

  const [proposal] = buildVcardProposals({ cards, people: [ryan(), ethan] });

  assert.strictEqual(proposal.answers.email, 'new@gmail.com');
  assert.deepStrictEqual(proposal.sharedBy, { personId: 'ryan', name: 'Ryan Reid' });
});
