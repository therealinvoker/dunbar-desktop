'use strict';

// Unit tests for the calendar birthday miner (lib/calendarBirthdays).
//
// The title corpus below is REAL — every string in `REAL_TITLES` was read out of the user's own
// `touchpoints` table — because the whole value of this module is that it refuses most of them. The
// canary is the Criollo dinner: one event, five guests, four of whom are not Sophena. A naive miner
// writes four wrong birthdays from that single row, so a test that only proves the parser finds
// "Sophena" proves nothing. What has to hold is that the event yields ZERO findings.

const test = require('node:test');
const assert = require('node:assert/strict');

const cal = require('../lib/calendarBirthdays');

/** Epoch ms for a whole-day event on `y-m-d` — a bare `start.date`, i.e. UTC midnight. */
function allDay(y, m, d) {
  return Date.UTC(y, m - 1, d);
}

/** Epoch ms for a TIMED event at local `hh:mm` on `y-m-d` — what a `start.dateTime` parses to. */
function timed(y, m, d, hh, mm = 0) {
  return new Date(y, m - 1, d, hh, mm).getTime();
}

const REAL_TITLES = [
  'Skylas birthday',
  'Bridget Tideys bday',
  'Mammas birthday brunch',
  'ELLIE’s bday PARTY',
  'Chambar brunch Andrea’s bday',
  '7pm Dinner at Criollo - Sophena’s birthday',
  'GIBRAN’S BDAY PARTY 5PM',
  'Anders & Mari’s birthday',
  'Mari’s son bday party',
  'Stefan’s 40th birthday at Loula’s 1608 commercial Drive',
  'Newer bday party 4-8pm',
];

test('hasBirthdayTitle admits birthday language and nothing that merely resembles it', () => {
  const admitted = ['Skylas birthday', 'Ben’s bday', 'Sam b-day', 'Team birthdays'].map(cal.hasBirthdayTitle);
  const refused = ['Reborn yoga', 'Turns out we can’t make it', 'Standup', 'Birthdaycake Co. invoice']
    .map(cal.hasBirthdayTitle);

  assert.deepEqual(admitted, [true, true, true, true]);
  assert.deepEqual(refused, [false, false, false, false]);
});

test('possessiveStem reads all three written possessive forms', () => {
  const curly = cal.possessiveStem('Sophena’s');
  const straight = cal.possessiveStem("Sarah's");
  const bare = cal.possessiveStem('Skylas');
  const plural = cal.possessiveStem("James'");
  const upper = cal.possessiveStem('GIBRAN’S');

  assert.equal(curly, 'Sophena');
  assert.equal(straight, 'Sarah');
  assert.equal(bare, 'Skyla');
  assert.equal(plural, 'James');
  assert.equal(upper, 'GIBRAN');
});

test('possessiveStem refuses a short word ending in s, so "son" is never read as a possessive', () => {
  // The apostrophe-less form is indistinguishable from an ordinary word, so it needs a length floor.
  // Without it "Mari's son bday party" parses as the possessive of "so" and invents a subject.
  const son = cal.possessiveStem('son');
  const is = cal.possessiveStem('is');
  const gas = cal.possessiveStem('gas');

  assert.equal(son, null);
  assert.equal(is, null);
  assert.equal(gas, null);
});

test('parseBirthdayTitle extracts the subject from every real possessive title', () => {
  const subjects = (title) => cal.parseBirthdayTitle(title).subjects.map((s) => s.candidates);

  assert.deepEqual(subjects('Skylas birthday'), [['Skyla']]);
  assert.deepEqual(subjects('Bridget Tideys bday'), [['Bridget Tidey', 'Tidey']]);
  assert.deepEqual(subjects('ELLIE’s bday PARTY'), [['ELLIE']]);
  assert.deepEqual(subjects('Chambar brunch Andrea’s bday'), [['Andrea']]);
  assert.deepEqual(subjects('7pm Dinner at Criollo - Sophena’s birthday'), [['Sophena']]);
  assert.deepEqual(subjects('GIBRAN’S BDAY PARTY 5PM'), [['GIBRAN']]);
  assert.deepEqual(subjects('Dinner party for Talyas bday Cioppino’s'), [['Talya']]);
  assert.deepEqual(subjects('Lindsay’s birthday 8pm'), [['Lindsay']]);
});

test('parseBirthdayTitle strips an age and ignores a venue possessive on the far side of the cue', () => {
  // "Stefan's 40th birthday at Loula's …" has TWO possessives. Anchoring on the birthday cue and
  // reading leftwards is what keeps the restaurant out of it.
  const parsed = cal.parseBirthdayTitle('Stefan’s 40th birthday at Loula’s 1608 commercial Drive');

  assert.deepEqual(parsed.subjects.map((s) => s.candidates), [['Stefan']]);
});

test('parseBirthdayTitle returns BOTH subjects of a shared birthday title', () => {
  const parsed = cal.parseBirthdayTitle('Anders & Mari’s birthday');

  assert.deepEqual(parsed.subjects.map((s) => s.written), ['Anders', 'Mari']);
});

test('parseBirthdayTitle refuses a title naming a third party rather than the subject', () => {
  const parsed = cal.parseBirthdayTitle('Mari’s son bday party');

  assert.deepEqual(parsed.subjects, []);
  assert.equal(parsed.reason, 'third-party-subject');
});

test('parseBirthdayTitle refuses a title with no possessive at all', () => {
  const newer = cal.parseBirthdayTitle('Newer bday party 4-8pm');
  const bare = cal.parseBirthdayTitle('Birthday drinks');

  assert.deepEqual(newer.subjects, []);
  assert.equal(newer.reason, 'no-possessive');
  assert.deepEqual(bare.subjects, []);
});

test('parseBirthdayTitle refuses a kinship word or a collective standing where a name belongs', () => {
  const refused = ['Mom’s birthday', 'Dads bday', 'Kids birthday party', 'Mammas birthday brunch',
    'the team’s birthday lunch', 'this week’s birthdays']
    .map((t) => cal.parseBirthdayTitle(t).subjects.length);

  assert.deepEqual(refused, [0, 0, 0, 0, 0, 0]);
});

test('eventDateParts reads a whole-day event in UTC, so an all-day birthday is not off by one', () => {
  // Google returns an all-day event as a bare date; Date.parse makes that UTC midnight, which in a
  // negative-offset zone reads as the PREVIOUS day locally. Reading it back in UTC is the only way to
  // recover the day the calendar actually says.
  const parts = cal.eventDateParts(allDay(2023, 10, 31));

  assert.deepEqual(parts, { month: 10, day: 31, year: 2023, allDay: true });
});

test('eventDateParts reads a timed evening event in local time, so a 7pm dinner keeps its own day', () => {
  const parts = cal.eventDateParts(timed(2023, 10, 7, 19));

  assert.equal(parts.allDay, false);
  assert.equal(parts.month, 10);
  assert.equal(parts.day, 7);
});

test('eventDateParts trusts an explicit allDay flag over the whole-day heuristic', () => {
  const forced = cal.eventDateParts(timed(2023, 10, 7, 19), { allDay: false });

  assert.equal(forced.allDay, false);
});

test('groupBirthdayEvents counts distinct YEARS, not rows, so a five-guest dinner counts once', () => {
  const events = [
    { title: 'Skylas birthday', occurredAt: allDay(2023, 10, 31) },
    { title: 'Skylas birthday', occurredAt: allDay(2024, 10, 31) },
    { title: 'Skylas birthday', occurredAt: allDay(2025, 10, 31) },
    ...Array.from({ length: 5 }, () => ({
      title: '7pm Dinner at Criollo - Sophena’s birthday',
      occurredAt: timed(2023, 10, 7, 19),
    })),
  ];

  const claims = cal.groupBirthdayEvents(events);
  const skyla = claims.find((c) => c.title === 'Skylas birthday');
  const criollo = claims.find((c) => c.title.includes('Criollo'));

  assert.deepEqual(skyla.years, [2023, 2024, 2025]);
  assert.deepEqual(criollo.years, [2023]);
});

// ── resolution ────────────────────────────────────────────────────────────────────────────────────
const PEOPLE = [
  { id: 'p_bridget', name: 'Bridget Tidey' },
  { id: 'p_matt', name: 'Matt Tidey' },
  { id: 'p_sophena', name: 'Sophena Kwan' },
  { id: 'p_sophena2', name: 'sophena' },
  { id: 'p_ellie', name: 'Ellie Marsden' },
  { id: 'p_hidden', name: 'Skyla Nguyen', hidden: true },
  { id: 'p_mari1', name: 'Mari' },
  { id: 'p_mari2', name: 'Mari Smith' },
];

test('resolveSubjectPerson prefers the full name and answers exactly one person', () => {
  const index = cal.buildPeopleNameIndex(PEOPLE);

  const hit = cal.resolveSubjectPerson(['Bridget Tidey', 'Tidey'], index);

  assert.equal(hit.personId, 'p_bridget');
  assert.equal(hit.matchKind, 'full');
});

test('resolveSubjectPerson refuses an ambiguous given name rather than picking one', () => {
  // Two people share the surname Tidey; "Tidey" alone cannot say which.
  const index = cal.buildPeopleNameIndex(PEOPLE);

  const hit = cal.resolveSubjectPerson(['Tidey'], index);

  assert.equal(hit, null);
});

test('resolveSubjectPerson treats an exact full-name hit as ambiguous when others share it as a given name', () => {
  // "Mari" is one contact's whole name AND another's first name. Preferring the exact match here is
  // how a birthday lands on a placeholder contact instead of the person the title meant.
  const index = cal.buildPeopleNameIndex(PEOPLE);

  const hit = cal.resolveSubjectPerson(['Mari'], index);

  assert.equal(hit, null);
});

test('resolveSubjectPerson ignores hidden people', () => {
  const index = cal.buildPeopleNameIndex(PEOPLE);

  const hit = cal.resolveSubjectPerson(['Skyla'], index);

  assert.equal(hit, null);
});

test('resolveSubjectPerson matches case-insensitively and through diacritics', () => {
  const index = cal.buildPeopleNameIndex([{ id: 'p_jose', name: 'José Álvarez' }]);

  const hit = cal.resolveSubjectPerson(['JOSE ALVAREZ'], index);

  assert.equal(hit.personId, 'p_jose');
});

test('resolveSubjectPerson falls back to the given name when an over-reaching longer candidate misses', () => {
  // The left extension deliberately over-reaches ("Dinner Party Sarahs bday" → "Party Sarah") because
  // dropping it would lose every full-name title. A wrong longer candidate simply matches nobody.
  const index = cal.buildPeopleNameIndex([{ id: 'p_sarah', name: 'Sarah Chen' }]);

  const hit = cal.resolveSubjectPerson(['Party Sarah', 'Sarah'], index);

  assert.equal(hit.personId, 'p_sarah');
  assert.equal(hit.matchKind, 'given');
});

// ── the whole miner ───────────────────────────────────────────────────────────────────────────────
test('mineCalendarBirthdays emits NOTHING for the Criollo dinner — the five-attendee canary', () => {
  // One event, five guests, at most one of whom is Sophena, and it happened once. Both of this
  // module's reasons to refuse apply, and either alone must be enough.
  const events = Array.from({ length: 5 }, () => ({
    title: '7pm Dinner at Criollo - Sophena’s birthday',
    occurredAt: timed(2023, 10, 7, 19),
  }));

  const { findings } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.deepEqual(findings, []);
});

test('mineCalendarBirthdays refuses a one-off party even when the subject resolves cleanly', () => {
  const events = [{ title: 'Ellie’s bday PARTY', occurredAt: timed(2022, 5, 28, 11) }];

  const { findings, drops } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.deepEqual(findings, []);
  assert.equal(drops.oneOff, 1);
});

test('mineCalendarBirthdays emits a birthday for a title repeated on the same day across years', () => {
  const events = [
    { title: 'Bridget Tideys bday', occurredAt: allDay(2024, 11, 24) },
    { title: 'Bridget Tideys bday', occurredAt: allDay(2025, 11, 24) },
  ];

  const { findings } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].personId, 'p_bridget');
  assert.equal(findings[0].date, 'November 24');
  assert.deepEqual(findings[0].years, [2024, 2025]);
});

test('mineCalendarBirthdays trusts a single instance the API itself typed as a birthday', () => {
  // Google's structured birthday events say what they ARE, so the recurrence proxy isn't needed.
  const events = [
    { title: 'Bridget Tidey’s birthday', occurredAt: allDay(2026, 11, 24), allDay: true, eventType: 'birthday' },
  ];

  const { findings } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].personId, 'p_bridget');
});

test('isStructuredBirthday reads eventType AND the special-date type, not eventType alone', () => {
  // `eventType: 'birthday'` covers EVERY special annual date synced from Google Contacts, so the
  // event type by itself does not say the event is a birthday.
  const bare = cal.isStructuredBirthday({ eventType: 'birthday' });
  const explicit = cal.isStructuredBirthday({ eventType: 'birthday', birthdayType: 'birthday' });
  const own = cal.isStructuredBirthday({ eventType: 'birthday', birthdayType: 'self' });
  const anniversary = cal.isStructuredBirthday({ eventType: 'birthday', birthdayType: 'anniversary' });
  const custom = cal.isStructuredBirthday({ eventType: 'birthday', birthdayType: 'custom' });
  const other = cal.isStructuredBirthday({ eventType: 'birthday', birthdayType: 'other' });
  const ordinary = cal.isStructuredBirthday({ eventType: 'default' });

  assert.equal(bare, true, 'an event created directly in Calendar carries no birthdayProperties');
  assert.equal(explicit, true);
  assert.equal(own, true, 'the account owner\'s own birthday is still a birthday');
  assert.deepEqual([anniversary, custom, other], [false, false, false]);
  assert.equal(ordinary, false);
});

test('mineCalendarBirthdays refuses a one-off ANNIVERSARY that Google typed as a birthday event', () => {
  // The structured shortcut is the only path that accepts a single instance, so a mistyped event
  // here would skip the party-vs-birthday guard entirely.
  const events = [
    {
      title: 'Bridget Tidey’s birthday', occurredAt: allDay(2026, 11, 24),
      allDay: true, eventType: 'birthday', birthdayType: 'anniversary',
    },
  ];

  const { findings, drops } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.deepEqual(findings, []);
  assert.equal(drops.oneOff, 1);
});

test('mineCalendarBirthdays still admits a structured anniversary that recurs on the same day', () => {
  // Refusing the SHORTCUT is not refusing the event: if it repeats on the same month-day across
  // years it clears the ordinary bar on its own evidence, exactly like any other title.
  const events = [
    {
      title: 'Bridget Tidey’s birthday', occurredAt: allDay(2025, 11, 24),
      allDay: true, eventType: 'birthday', birthdayType: 'anniversary',
    },
    {
      title: 'Bridget Tidey’s birthday', occurredAt: allDay(2026, 11, 24),
      allDay: true, eventType: 'birthday', birthdayType: 'anniversary',
    },
  ];

  const { findings } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.equal(findings.length, 1);
});

test('mineCalendarBirthdays drops a recurring birthday whose subject names nobody', () => {
  const events = [
    { title: 'Skylas birthday', occurredAt: allDay(2023, 10, 31) },
    { title: 'Skylas birthday', occurredAt: allDay(2024, 10, 31) },
  ];

  const { findings, drops } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.deepEqual(findings, []);
  assert.equal(drops.unresolved, 1);
});

test('mineCalendarBirthdays does not re-offer a birthday the person already has', () => {
  const people = [{ id: 'p_bridget', name: 'Bridget Tidey', birthdayMonth: 11, birthdayDay: 24 }];
  const events = [
    { title: 'Bridget Tideys bday', occurredAt: allDay(2024, 11, 24) },
    { title: 'Bridget Tideys bday', occurredAt: allDay(2025, 11, 24) },
  ];

  const { findings, drops } = cal.mineCalendarBirthdays({ events, people });

  assert.deepEqual(findings, []);
  assert.equal(drops.alreadyKnown, 1);
});

test('mineCalendarBirthdays leaves an already-recorded DIFFERENT birthday alone', () => {
  // Overwriting a date the user already has is not this feature's job, and the review row would only
  // ever come back "skipped (already set)".
  const people = [{ id: 'p_bridget', name: 'Bridget Tidey', birthdayMonth: 3, birthdayDay: 2 }];
  const events = [
    { title: 'Bridget Tideys bday', occurredAt: allDay(2024, 11, 24) },
    { title: 'Bridget Tideys bday', occurredAt: allDay(2025, 11, 24) },
  ];

  const { findings, drops } = cal.mineCalendarBirthdays({ events, people });

  assert.deepEqual(findings, []);
  assert.equal(drops.conflicting, 1);
});

test('mineCalendarBirthdays refuses a yearly party that moves to the nearest weekend', () => {
  // The recurrence signal is the same title on the same MONTH-DAY. An annual party that drifts by a
  // few days is three separate one-offs, which is exactly right — none of them is the birthday.
  const events = [
    { title: 'Bridget Tideys bday', occurredAt: allDay(2023, 11, 25) },
    { title: 'Bridget Tideys bday', occurredAt: allDay(2024, 11, 23) },
    { title: 'Bridget Tideys bday', occurredAt: allDay(2025, 11, 22) },
  ];

  const { findings } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.deepEqual(findings, []);
});

test('mineCalendarBirthdays refuses every one-off in the real title corpus', () => {
  const events = REAL_TITLES.map((title, i) => ({ title, occurredAt: allDay(2024, 1 + (i % 12), 5) }));

  const { findings } = cal.mineCalendarBirthdays({ events, people: PEOPLE });

  assert.deepEqual(findings, []);
});

test('mineCalendarBirthdays keeps two subjects of a shared recurring title apart', () => {
  const people = [
    { id: 'p_anders', name: 'Anders Hestdalen' },
    { id: 'p_mari', name: 'Mari Henders' },
  ];
  const events = [
    { title: 'Anders & Mari’s birthday', occurredAt: allDay(2025, 3, 15) },
    { title: 'Anders & Mari’s birthday', occurredAt: allDay(2026, 3, 15) },
  ];

  const { findings } = cal.mineCalendarBirthdays({ events, people });
  const ids = findings.map((f) => f.personId).sort();

  assert.deepEqual(ids, ['p_anders', 'p_mari']);
});

// ── evidence + records ────────────────────────────────────────────────────────────────────────────
test('birthdayEvidenceText writes the DATE into the evidence so the guards can re-derive it', () => {
  // assistantJob.restageBirthdays replays a finding through the date-presence guard on every
  // rehydrate. A bare title carries no date, so a finding evidenced only by "Skylas birthday" would be
  // re-derived into nothing and silently vanish on the next relaunch.
  const guards = require('../lib/assistantGuards');
  const finding = { titles: ['Bridget Tideys bday'], date: 'November 24', years: [2024, 2025] };

  const text = cal.birthdayEvidenceText(finding);
  const dates = guards.datesInText(text);

  assert.ok(guards.hasBirthdayCue(text));
  assert.ok(dates.has('11-24'));
  assert.match(text, /repeats every year \(2024–2025\)/);
});

test('birthdayEvidenceText keeps the subject written the way the guards can ground it', () => {
  const guards = require('../lib/assistantGuards');
  const finding = { titles: ['Bridget Tideys bday'], date: 'November 24', years: [2024, 2025] };

  const text = cal.birthdayEvidenceText(finding);
  const subject = guards.birthdaySubjectName('Bridget Tidey', { text });

  assert.equal(subject, 'Bridget Tidey');
});

test('buildCalendarBirthdayRecords reuses the handle the messages already use for that person', () => {
  const findings = [
    { personId: 'p_bridget', subject: 'Bridget Tidey', month: 11, day: 24, date: 'November 24', years: [2024, 2025], titles: ['Bridget Tideys bday'] },
    { personId: 'p_nobody', subject: 'Sam', month: 2, day: 2, date: 'February 2', years: [2024, 2025], titles: ['Sams birthday'] },
  ];

  const records = cal.buildCalendarBirthdayRecords(findings, {
    handleFor: (id) => (id === 'p_bridget' ? '+16045551234' : null),
  });

  assert.equal(records[0].candidate.handle, '+16045551234');
  assert.equal(records[1].candidate.handle, 'person:p_nobody');
  assert.equal(records[0].candidate.source, 'calendar');
  assert.equal(records[0].candidate.is_from_me, null);
  assert.deepEqual(records[0].extraction.birthdays, [{ person: 'Bridget Tidey', date: 'November 24' }]);
});

test('calendar records survive the real guard pass with the birthday confirmed', () => {
  const guards = require('../lib/assistantGuards');
  const findings = [
    { personId: 'p_bridget', subject: 'Bridget Tidey', month: 11, day: 24, date: 'November 24', years: [2024, 2025], titles: ['Bridget Tideys bday'] },
  ];

  const records = cal.buildCalendarBirthdayRecords(findings);
  const aggregated = guards.aggregate(records, { resolveName: () => 'Bridget Tidey' });
  const birthdays = aggregated['person:p_bridget'].birthdays;

  assert.equal(birthdays.length, 1);
  assert.equal(birthdays[0].date, 'November 24');
  assert.equal(birthdays[0].sources[0].source, 'calendar');
});

// ── precedence ────────────────────────────────────────────────────────────────────────────────────
test('resolveBirthdayConflicts drops a message birthday that contradicts a calendar one', () => {
  const contacts = [{
    handle: 'h',
    personId: 'p1',
    findings: [
      { id: 'a', kind: 'birthday', md: '11-24', sourceKinds: ['calendar'] },
      { id: 'b', kind: 'birthday', md: '3-2', sourceKinds: ['imessage'] },
    ],
  }];

  const resolved = cal.resolveBirthdayConflicts(contacts);
  const ids = resolved[0].findings.map((f) => f.id);

  assert.deepEqual(ids, ['a']);
});

test('resolveBirthdayConflicts keeps a message birthday that AGREES with the calendar', () => {
  const contacts = [{
    handle: 'h',
    personId: 'p1',
    findings: [
      { id: 'a', kind: 'birthday', md: '11-24', sourceKinds: ['calendar'] },
      { id: 'b', kind: 'birthday', md: '11-24', sourceKinds: ['imessage'] },
    ],
  }];

  const resolved = cal.resolveBirthdayConflicts(contacts);
  const ids = resolved[0].findings.map((f) => f.id);

  assert.deepEqual(ids, ['a', 'b']);
});

test('resolveBirthdayConflicts never touches family rows or anything already settled', () => {
  const contacts = [{
    handle: 'h',
    personId: 'p1',
    findings: [
      { id: 'a', kind: 'birthday', md: '11-24', sourceKinds: ['calendar'] },
      { id: 'b', kind: 'family', relationship: 'sister', sourceKinds: ['imessage'] },
      { id: 'c', kind: 'birthday', md: '3-2', sourceKinds: ['imessage'], applyResult: { status: 'applied' } },
    ],
  }];

  const resolved = cal.resolveBirthdayConflicts(contacts);
  const ids = resolved[0].findings.map((f) => f.id);

  assert.deepEqual(ids, ['a', 'b', 'c']);
});

test('resolveBirthdayConflicts leaves a contact with no calendar evidence exactly as it was', () => {
  const contacts = [{
    handle: 'h',
    personId: 'p1',
    findings: [
      { id: 'b', kind: 'birthday', md: '3-2', sourceKinds: ['imessage'] },
      { id: 'c', kind: 'birthday', md: '6-1', sourceKinds: ['whatsapp'] },
    ],
  }];

  const resolved = cal.resolveBirthdayConflicts(contacts);

  assert.equal(resolved[0], contacts[0]);
});
