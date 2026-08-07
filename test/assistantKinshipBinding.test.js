'use strict';

// Unit tests for the two text rules the family SUBJECT verdict is built out of: is a name written as
// the referent of a kinship word, and who does a message address by name.

const test = require('node:test');
const assert = require('node:assert');

const { bindsToKinship, addresseeNames, wordOccurrences } = require('../lib/assistantKinshipBinding');

const SISTER = ['sister', 'sis', 'sibling', 'siblings'];
const MOM = ['mom', 'mum', 'mommy', 'mummy', 'momma', 'mama', 'mother'];
const WIFE = ['wife', 'wifey', 'husband', 'hubby', 'spouse'];
const CHILD = ['kid', 'kids', 'child', 'children', 'kiddo', 'baby'];
const SON = ['son'];
const DAUGHTER = ['daughter'];

// ---------------------------------------------------------------- bindsToKinship: the bound forms
test('bindsToKinship: a kinship word followed by the name is bound', () => {
  const bound = [
    ['my sister Paola is coming', 'Paola', SISTER],
    ['My mom Paola will be there', 'Paola', MOM],
    ['her mom Paola drove them', 'Paola', MOM],
    ['My brother Kary is planning on to come by today', 'Kary', ['brother', 'bro', 'sibling', 'siblings']],
    ['My Son, Jake, who lives in Vancouver', 'Jake', SON],
    ['Meet my girlfriend Olivia', 'Olivia', ['girlfriend']],
  ];
  for (const [text, name, relWords] of bound) {
    assert.strictEqual(bindsToKinship(text, { name, relWords }), true, text);
  }
});

test('bindsToKinship: a name followed by the kinship word is bound', () => {
  const bound = [
    ['Paola, my sister, is coming', 'Paola', SISTER],
    ['Do you mean Sean, my brother?', 'Sean', ['brother', 'bro', 'sibling', 'siblings']],
    ['it turns out Lorraine my wife was talking to your wife', 'Lorraine', WIFE],
    ['Pam (my wife) and I are heading to La Paz', 'Pam', WIFE],
    ['Rick is my brother', 'Rick', ['brother', 'bro', 'sibling', 'siblings']],
  ];
  for (const [text, name, relWords] of bound) {
    assert.strictEqual(bindsToKinship(text, { name, relWords }), true, text);
  }
});

test('bindsToKinship: the model\u2019s own placeholder is trivially bound to its kinship word', () => {
  // "the kiddo"/"my mom" reach the guards as the NAME, so the name and the kinship word are the same
  // words. Those rows are already handled by classifyFamilyName + namesNobody and must not change.
  assert.strictEqual(bindsToKinship('just getting my kiddo ready for school', { name: 'kiddo', relWords: CHILD }), true);
  assert.strictEqual(bindsToKinship('I can\u2019t talk about till after the kiddo is born', { name: 'kiddo', relWords: CHILD }), true);
  assert.strictEqual(bindsToKinship('petitioned mother creation', { name: 'mother creation', relWords: MOM }), true);
  assert.strictEqual(bindsToKinship('Wish I had my wife skies but still an epic day', { name: 'skies', relWords: WIFE }), true);
});

// ---------------------------------------------------------------- bindsToKinship: proximity is not grammar
test('REGRESSION: proximity alone never binds a name to a kinship word', () => {
  const unbound = [
    // The four review rows that named the user\u2019s wife as somebody else\u2019s relative.
    ['Hi Paola,\nSorry for the confusion \u2026 My mom talked to him as well', 'Paola', MOM],
    ['Hi Paola, I\u2019ll drop a pin \u2026 This bike was a game changer for my daughter last year', 'Paola', DAUGHTER],
    ['Doh I thought you weren\u2019t going since Paola passed us the two tickets?\n\nI\u2019m sorting our stuff out and think I\u2019m having a beer with my sister and neighbour', 'Paola', SISTER],
    // Two separate clauses, one on each side of a sentence break.
    ['Hey brother. Hanging out in mallorca with Zach', 'Zach', ['brother', 'bro', 'sibling', 'siblings']],
    ['My kid has aged out. I believe Cin is the key holder', 'Cin', CHILD],
    ['angela and Austin are gonna be out of town \u2026 while my wife is out too', 'Austin', WIFE],
    // A name in a list beside the kinship word is still not the kinship word\u2019s referent.
    ['You should see what my sister, dad annnddddd Dre have done to my truck!', 'Dre', SISTER],
    // "called" is what the kids SAID, not what the child is named.
    ['My kids called Rufus a ba\u00f1o and a hambuergesa', 'Rufus', CHILD],
  ];
  for (const [text, name, relWords] of unbound) {
    assert.strictEqual(bindsToKinship(text, { name, relWords }), false, text);
  }
});

test('REGRESSION: the possessor of a kinship word is not its referent', () => {
  // "Paola's mom" names Paola's MOTHER \u2014 who is by definition not Paola. Both apostrophes, because
  // the message that produced the bad row used the curly one.
  assert.strictEqual(bindsToKinship('Involves Paola\u2018s mom who isn\u2019t comfortable driving', { name: 'Paola', relWords: MOM }), false);
  assert.strictEqual(bindsToKinship('Involves Paola\u2019s mom who isn\u2019t comfortable driving', { name: 'Paola', relWords: MOM }), false);
  assert.strictEqual(bindsToKinship("Involves Paola's mom who isn't comfortable driving", { name: 'Paola', relWords: MOM }), false);
  assert.strictEqual(bindsToKinship('Ellie\u2019s birthday, anyone\u2019s welcome. Then daddy daughter dance.', { name: 'Ellie', relWords: DAUGHTER }), false);
});

test('bindsToKinship: a name absent from the text, or an ungrounded relationship, never binds', () => {
  assert.strictEqual(bindsToKinship('my sister is coming', { name: 'Paola', relWords: SISTER }), false);
  assert.strictEqual(bindsToKinship('Paola is coming', { name: 'Paola', relWords: SISTER }), false);
  assert.strictEqual(bindsToKinship('', { name: 'Paola', relWords: SISTER }), false);
  assert.strictEqual(bindsToKinship('my sister Paola', { name: '', relWords: SISTER }), false);
  assert.strictEqual(bindsToKinship('my sister Paola', { name: 'Paola', relWords: [] }), false);
});

test('bindsToKinship: ONE binding occurrence is enough, wherever it falls', () => {
  // The name is used again later with no kinship word near it; the earlier binding still stands.
  const text = 'my sister Paola is coming. Paola will bring the cake and see you after.';
  assert.strictEqual(bindsToKinship(text, { name: 'Paola', relWords: SISTER }), true);
  // ...and the reverse order: an unbound mention first, a bound one later.
  const later = 'Paola passed us the tickets, and my sister Paola is coming too.';
  assert.strictEqual(bindsToKinship(later, { name: 'Paola', relWords: SISTER }), true);
});

test('REGRESSION: a name being SPOKEN TO is not an appositive head', () => {
  // "Paola, my sister" is a real appositive — but not when the "Paola" is the greeting. Without this
  // the salutation itself would manufacture the binding the rest of the message never provides.
  assert.strictEqual(bindsToKinship('Hi Paola, my mom is driving up', { name: 'Paola', relWords: MOM }), false);
  assert.strictEqual(bindsToKinship('Hi Paola, her mom is driving up', { name: 'Paola', relWords: MOM }), false);
  assert.strictEqual(bindsToKinship('Thanks Paola, my sister is running late', { name: 'Paola', relWords: SISTER }), false);
  // Only the vocative OCCURRENCE is disqualified; a second, genuinely bound one still counts.
  assert.strictEqual(bindsToKinship('Hi Paola, my mom Paola will be there', { name: 'Paola', relWords: MOM }), true);
});

test('bindsToKinship: whole-word only, so a kinship word inside another word never binds', () => {
  // "son" lives inside "person"/"reason" \u2014 the same boundary rule relationshipStatedInText uses.
  assert.strictEqual(bindsToKinship('the person Jake spoke to', { name: 'Jake', relWords: SON }), false);
  assert.strictEqual(bindsToKinship('my kids Jake and Amy', { name: 'Jake', relWords: CHILD }), true);
});

// ---------------------------------------------------------------- addresseeNames
test('addresseeNames: a salutation names who is being spoken to', () => {
  assert.deepStrictEqual(addresseeNames('Hi Paola,\nSorry for the confusion'), ['Paola']);
  assert.deepStrictEqual(addresseeNames('Hey Ryan, sorry, I never sent my response'), ['Ryan']);
  assert.deepStrictEqual(addresseeNames('Hi Ryan! I\u2019m Lisa, friend of Sean'), ['Ryan']);
  assert.deepStrictEqual(addresseeNames('Dear Sarah\nHope you are well'), ['Sarah']);
});

test('addresseeNames: a group salutation names every person greeted', () => {
  assert.deepStrictEqual(addresseeNames('Hi Ry & Paola \n\nWe would love if this came from you guys'), ['Ry', 'Paola']);
  assert.deepStrictEqual(addresseeNames('Hello Ann, Bob and Cara — quick update'), ['Ann', 'Bob', 'Cara']);
});

test('addresseeNames: a mid-message vocative counts too \u2014 the rule is not about greeting position', () => {
  // The salutation is one SIGNAL for who is in the conversation, not the rule itself.
  assert.deepStrictEqual(addresseeNames('Thanks Paola, my mom said she can drive.'), ['Paola']);
  assert.deepStrictEqual(addresseeNames('Got it. Sorry Paola, my sister is running late.'), ['Paola']);
});

test('addresseeNames: a capitalised sentence opener is not an addressee', () => {
  assert.deepStrictEqual(addresseeNames('Hello! My name is Flora. My boyfriend and I are looking for housing.'), []);
  assert.deepStrictEqual(addresseeNames('Hi. I think we met last year.'), []);
  // No trailing comma, so this is prose ABOUT Paola rather than speech TO her.
  assert.deepStrictEqual(addresseeNames('Sorry Paola was late to the ferry.'), []);
  assert.deepStrictEqual(addresseeNames('my mom talked to him as well'), []);
});

// ---------------------------------------------------------------- wordOccurrences
test('wordOccurrences: whole-word, case-insensitive, and the possessive stays OUT of the match', () => {
  assert.deepStrictEqual(wordOccurrences('Paola and paola', 'Paola'), [
    { index: 0, end: 5 }, { index: 10, end: 15 },
  ]);
  assert.deepStrictEqual(wordOccurrences('Paola\u2019s mom', 'Paola'), [{ index: 0, end: 5 }]);
  assert.deepStrictEqual(wordOccurrences('my kids are here', 'kid'), []);
  assert.deepStrictEqual(wordOccurrences('', 'Paola'), []);
  assert.deepStrictEqual(wordOccurrences('Paola', ''), []);
});
