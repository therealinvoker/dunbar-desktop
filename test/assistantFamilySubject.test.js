'use strict';

// The FAMILY SUBJECT rules, driven through the real pipeline the Assistant uses:
// guards.aggregate → assistantJob.stageAggregate → the staged review contacts.
//
// THE BUG. Four rows in the user's review queue named his WIFE as somebody else's relative, every one
// of them built by pairing a nearby proper name with a kinship word that was not grammatically
// attached to it:
//
//   Nye Holmes      Paola · Mom       "Hi Paola, … My mom talked to him as well"
//   +16042135756    Paola · Daughter  "Hi Paola, … a game changer for my daughter last year"
//   Jon Cartwright  Paola · Sister    "…since Paola passed us the two tickets? … a beer with my sister"
//   Austin Allison  Paola · Mom       "Involves Paola's mom who isn't really comfortable driving"
//
// All four must produce NOTHING. Two independent rules put them there and each is pinned separately:
//   • GRAMMATICAL BINDING — a name is the referent of a kinship word only when the two are written as
//     one phrase. This is the rule that reaches all four.
//   • PARTICIPANT EXCLUSION — "my mom" denotes a third party OUTSIDE the conversation, so the subject
//     of a first-person possessive claim can never be the owner, the sender, or an addressee.
//
// Household data is deliberately ABSENT throughout: the household backstop is a later, additive layer
// and these two rules have to stand entirely on their own.

const test = require('node:test');
const assert = require('node:assert');

const guards = require('../lib/assistantGuards');
const { stageAggregate, buildContactIndex } = require('../lib/assistantJob');

const OWNER = { displayName: 'Ryan Holmes', handles: ['+15559998888'], selfPersonId: 'you' };
const CONTACTS = [
  { personId: 'p_nye', name: 'Nye Holmes', values: ['+17788299630'] },
  { personId: 'p_jon', name: 'Jon Cartwright', values: ['+16045065472'] },
  { personId: 'p_austin', name: 'Austin Allison', values: ['15138271745'] },
  { personId: 'p_paola', name: 'Paola Velasquez Holmes', values: ['paola@example.com'] },
];

function record({ handle, text, isFromMe = 0, name, relationship, source = 'imessage', id = 1 }) {
  return {
    candidate: { id, source, handle, date: '2025-01-01', is_from_me: isFromMe, text },
    model: 'mlx',
    ok: true,
    extraction: { family: [{ name, relationship }] },
  };
}

/** Run the real pipeline and return the staged review contacts, keyed by handle. */
function stage(records, { owner = OWNER, contacts = CONTACTS, householdNames = [] } = {}) {
  const index = buildContactIndex(contacts);
  const aggregated = guards.aggregate(records, {
    resolveName: (handle) => {
      const hit = contacts.find((c) => c.values.includes(handle));
      return hit ? hit.name : null;
    },
    owner,
    householdNames,
  });
  return new Map(stageAggregate(aggregated, index, { providerCount: 1, owner })
    .map((c) => [c.handle, c]));
}

/** Every family row the pipeline staged, across all cards, as "name·relationship". */
function familyRows(byHandle) {
  const rows = [];
  for (const contact of byHandle.values()) {
    for (const f of contact.findings || []) {
      if (f.kind === 'family') rows.push(`${f.name}\u00b7${f.relationship}`);
    }
  }
  return rows.sort();
}

// ---------------------------------------------------------------- the four reported rows
const NYE = {
  handle: '+17788299630',
  name: 'Paola',
  relationship: 'mom',
  text: 'Hi Paola,\nSorry for the confusion, I thought thats why it was a refundable ticket. I am sad'
    + ' to be missjng out but my opthomologist doesnt want me to go. My mom talked to him as well, to'
    + ' see if we could work out a solution, but its a no.',
};
const FERRY = {
  handle: '+16042135756',
  name: 'Paola',
  relationship: 'daughter',
  text: 'Hi Paola, I\u2019ll drop a pin when I pass by there this afternoon, but we can meet in the main'
    + ' parking lot in front of the ferry terminal. I have meetings until 11, but am free to meet any'
    + ' time after until 430. \n\nThis bike was a game changer for my daughter last year - she had a'
    + ' Spawn hardtail to use on the trails.',
};
const TICKETS = {
  handle: '+16045065472',
  name: 'Paola',
  relationship: 'sister',
  text: 'Doh I thought you weren\u2019t going since Paola passed us the two tickets? \n\nI\u2019m sorting our'
    + ' stuff out and think I\u2019m having a beer with my sister and neighbour and Michelle before we go',
};
const WHATSAPP = {
  handle: '15138271745',
  source: 'whatsapp',
  isFromMe: 1,
  name: 'Paola',
  relationship: 'mom',
  text: 'Hope you\u2019re basking in the afterglow of a epic box checking birthday. \n\nI\u2019m still scheming'
    + ' to make sure I can get it. Involves Paola\u2018s mom who isn\u2019t really comfortable driving in'
    + ' Canada so it\u2019ll probably be a last minute audible.',
};

test('REGRESSION: none of the four reported messages produces a family finding', () => {
  for (const example of [NYE, FERRY, TICKETS, WHATSAPP]) {
    const staged = stage([record(example)]);
    assert.deepStrictEqual(
      familyRows(staged), [],
      `"${example.text.slice(0, 48)}\u2026" must not name ${example.name} as a ${example.relationship}`,
    );
  }
});

test('REGRESSION: the four reported messages stay dead with no household data at all', () => {
  // The household backstop is additive. Pinned explicitly so a future change can't quietly make the
  // two text rules depend on the user having answered the household prompt.
  const staged = stage([NYE, FERRY, TICKETS, WHATSAPP].map((e, i) => record({ ...e, id: i + 1 })),
    { householdNames: [] });
  assert.deepStrictEqual(familyRows(staged), []);
});

// ---------------------------------------------------------------- what must SURVIVE
test('a grammatically bound name still produces the finding', () => {
  const staged = stage([record({
    handle: '+17788299630', name: 'Paola', relationship: 'sister',
    text: 'my sister Paola is coming to the ferry with us',
  })]);
  assert.deepStrictEqual(familyRows(staged), ['Paola\u00b7sister']);
});

test('BINDING WINS over participant exclusion: "My mom Paola" survives though Paola is addressed', () => {
  // Unusual phrasing from somebody writing TO Paola, but it explicitly identifies the mother — and we
  // trust what the sender wrote over what we inferred about who is in the conversation.
  const text = 'Hi Paola, My mom Paola will be there on Saturday.';
  const staged = stage([record({ handle: '+17788299630', name: 'Paola', relationship: 'mom', text })]);
  assert.deepStrictEqual(familyRows(staged), ['Paola\u00b7mom']);

  const verdict = guards.familySubjectVerdict({
    text, name: 'Paola', relationship: 'mom', contactName: 'Nye Holmes', owner: OWNER,
  });
  assert.strictEqual(verdict, 'bound');
});

test('the rule keys on PARTICIPATION, not on the name being Paola', () => {
  const text = 'Hi Sarah, thanks for sorting the tickets. My mom talked to him as well, but its a no.';
  const staged = stage([record({ handle: '+17788299630', name: 'Sarah', relationship: 'mom', text })]);
  assert.deepStrictEqual(familyRows(staged), []);

  const verdict = guards.familySubjectVerdict({
    text, name: 'Sarah', relationship: 'mom', contactName: 'Nye Holmes', owner: OWNER,
  });
  assert.strictEqual(verdict, 'participant');
});

// ---------------------------------------------------------------- the verdict, rule by rule
test('familySubjectVerdict: a first-person claim about ANY participant is excluded', () => {
  const cases = [
    // the addressee, discoverable only from the words
    ['Hi Paola, my mom is driving up', 'Paola', 'Nye Holmes', null],
    // the sender / thread counterparty
    ['my mom is driving up, says Nye', 'Nye', 'Nye Holmes', null],
    // the account owner
    ['Ryan, my mom is driving up. Thanks Ryan, appreciate it', 'Ryan Holmes', 'Nye Holmes', null],
  ];
  for (const [text, name, contactName, contactHandle] of cases) {
    const verdict = guards.familySubjectVerdict({
      text, name, relationship: 'mom', contactName, contactHandle, owner: OWNER,
    });
    assert.strictEqual(verdict, 'participant', `${name} in "${text}"`);
  }
});

test('familySubjectVerdict: an unbound NON-participant is "unbound", not "participant"', () => {
  // Both verdicts drop the name; keeping them distinct is what makes the two rules separately
  // testable, and what stops a future change from collapsing them into one weaker rule.
  const verdict = guards.familySubjectVerdict({
    text: 'My kid has aged out. I believe Cin is the key holder to the reservation.',
    name: 'Cin',
    relationship: 'kid',
    contactName: 'Geoffrey Winters',
    owner: OWNER,
  });
  assert.strictEqual(verdict, 'unbound');
});

test('familySubjectVerdict: participant exclusion needs a FIRST-PERSON possessive', () => {
  // "her mom" is somebody else's claim about somebody else; the addressee rule has nothing to say
  // about it, so it falls through to the general binding rule instead.
  const verdict = guards.familySubjectVerdict({
    text: 'Hi Paola, her mom is driving up on Saturday.',
    name: 'Paola',
    relationship: 'mom',
    contactName: 'Nye Holmes',
    owner: OWNER,
  });
  assert.strictEqual(verdict, 'unbound');
});

test('subjectIsConversationParticipant: owner, counterparty and addressee, and nobody else', () => {
  const text = 'Hi Paola, my mom talked to him as well.';
  const ctx = { text, contactName: 'Nye Holmes', contactHandle: '+17788299630', owner: OWNER };
  assert.strictEqual(guards.subjectIsConversationParticipant('Paola', ctx), true);
  assert.strictEqual(guards.subjectIsConversationParticipant('Nye', ctx), true);
  assert.strictEqual(guards.subjectIsConversationParticipant('Ryan Holmes', ctx), true);
  assert.strictEqual(guards.subjectIsConversationParticipant('Michelle', ctx), false);
  assert.strictEqual(guards.subjectIsConversationParticipant('', ctx), false);
});

test('subjectIsConversationParticipant is inert without owner or contact context', () => {
  // A run with no known owner and an unresolved handle must never drop anything on this rule.
  assert.strictEqual(
    guards.subjectIsConversationParticipant('Paola', { text: 'my mom talked to him' }),
    false,
  );
});

// ---------------------------------------------------------------- the relationship survives the name
test('the message still grounds the RELATIONSHIP; only the name it never gave is dropped', () => {
  // guardExtraction keeps "Nye has a mom" as the same placeholder the model produces for "my mom",
  // carrying the message's own word. stageAggregate's namesNobody drop is what removes the row.
  const { family } = guards.guardExtraction(
    { family: [{ name: 'Paola', relationship: 'mom' }] },
    NYE.text,
    { isFromMe: 0, contactName: 'Nye Holmes', contactHandle: NYE.handle, owner: OWNER },
  );
  assert.deepStrictEqual(family, [{
    name: 'mom', relationship: 'mom', birthday: null, namePlaceholder: true,
  }]);
  assert.strictEqual(guards.namesNobody('mom'), true);
});

test('groundingWordInText returns the message\u2019s own kinship word, earliest first', () => {
  assert.strictEqual(guards.groundingWordInText('mom', NYE.text), 'mom');
  assert.strictEqual(guards.groundingWordInText('child', 'My kids called Rufus a ba\u00f1o'), 'kids');
  assert.strictEqual(guards.groundingWordInText('mom', 'no kinship here'), null);
});

// ---------------------------------------------------------------- guards that must not have moved
test('sender-aware attribution via familyOwner is unchanged', () => {
  const bound = { text: 'my wife Paola is out too', name: 'Paola', relationship: 'wife' };
  assert.strictEqual(guards.familyOwner({ ...bound, isFromMe: 1 }), 'self');
  assert.strictEqual(guards.familyOwner({ ...bound, isFromMe: 0 }), 'contact');
  assert.strictEqual(
    guards.familyOwner({
      text: 'Louise\u2019s husband Ravi is coming', name: 'Ravi', relationship: 'husband',
      isFromMe: 0, contactName: 'Louise Smith',
    }),
    'contact',
  );
});

test('an OWNER-sent first-person claim still routes away from the thread contact', () => {
  // "my wife Paola", sent by the user, is the USER's relative — it must never attach to whoever they
  // sent it to. Binding does not change that: the name is bound, and attribution still resolves it.
  const staged = stage([record({
    handle: '+17788299630', isFromMe: 1, name: 'Paola', relationship: 'wife',
    text: 'Grabbing a bite this week while my wife Paola is out of town.',
  })]);
  assert.strictEqual(staged.has('+17788299630'), false);
});

test('a placeholder that points at one person is still kept and still asks for a name', () => {
  const staged = stage([record({
    handle: '+16045065472', name: 'kiddo', relationship: 'child',
    text: 'I can\u2019t talk about it till after the kiddo is born ha!',
  })]);
  const jon = staged.get('+16045065472');
  assert.deepStrictEqual(jon.findings.map((f) => [f.name, f.namePlaceholder]), [['kiddo', true]]);
});

// ---------------------------------------------------------------- the household backstop
test('a household member is never offered as another contact\u2019s relative on proximity alone', () => {
  const text = 'Grabbing lunch with Paola tomorrow, and my sister is joining us later.';
  const staged = stage(
    [record({ handle: '+17788299630', name: 'Paola', relationship: 'sister', text })],
    { householdNames: ['Paola Velasquez Holmes'] },
  );
  assert.deepStrictEqual(familyRows(staged), []);

  const verdict = guards.familySubjectVerdict({
    text, name: 'Paola', relationship: 'sister', contactName: 'Nye Holmes', owner: OWNER,
    householdNames: ['Paola Velasquez Holmes'],
  });
  assert.strictEqual(verdict, 'household');
});

test('the household backstop still yields to explicit possessive evidence', () => {
  const staged = stage(
    [record({
      handle: '+17788299630', name: 'Paola', relationship: 'sister',
      text: 'my sister Paola is joining us later',
    })],
    { householdNames: ['Paola Velasquez Holmes'] },
  );
  assert.deepStrictEqual(familyRows(staged), ['Paola\u00b7sister']);
});
