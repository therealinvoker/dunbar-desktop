'use strict';

// Unit tests for the Dunbar-outreach filter: the app's own automated request-info / friend-update
// templates must be recognized (and dropped upstream) while ordinary human messages are never
// flagged. Signatures mirror dunbar-app `src/lib/info-request.ts` (name-independent).

const test = require('node:test');
const assert = require('node:assert');

const { isDunbarOutreach, isTapbackText, isReactionMessageType } = require('../lib/dunbarOutreach');

test('isDunbarOutreach: flags the canonical request-info template (any interpolated name)', () => {
  const ryan =
    "Hi Jordan, this is Ryan Holmes's assistant Dunbar. Ryan Holmes asked me to reach out so I can "
    + 'help them keep in better touch with you. They were hoping to get your mailing address, '
    + "birthday, email address, and phone number. If you'd be so kind, you can enter it here: "
    + 'https://dunbar.example/x';
  const alex =
    "Hi Sam, this is Alex's assistant Dunbar. Alex asked me to reach out so I can help them keep in "
    + 'better touch with you. They were hoping to get your birthday and mailing address.';

  assert.strictEqual(isDunbarOutreach(ryan), true);
  assert.strictEqual(isDunbarOutreach(alex), true);
});

test('isDunbarOutreach: matches either signature independently, case-insensitive + line-wrapped', () => {
  // Only the self-identification signature.
  const selfId = 'This is Casey’s assistant Dunbar and I help them stay in touch.';
  // Only the request-body signature, wrapped across lines and shouted in caps.
  const bodyOnly = 'PAT ASKED ME TO REACH OUT SO I CAN HELP THEM\nKEEP IN BETTER TOUCH with you.';

  assert.strictEqual(isDunbarOutreach(selfId), true);
  assert.strictEqual(isDunbarOutreach(bodyOnly), true);
});

test('isDunbarOutreach: never flags legitimate human messages', () => {
  assert.strictEqual(isDunbarOutreach('my wife Paola is coming to dinner'), false);
  assert.strictEqual(isDunbarOutreach("it's my son Leo's birthday on March 3"), false);
  assert.strictEqual(isDunbarOutreach('can you send me your mailing address?'), false);
  assert.strictEqual(isDunbarOutreach('my assistant will reach out to schedule'), false);
  assert.strictEqual(isDunbarOutreach(''), false);
  assert.strictEqual(isDunbarOutreach(null), false);
});

test('isTapbackText: flags modern "Reacted … to" and classic "<verb> \\"…\\"" tapbacks', () => {
  assert.strictEqual(isTapbackText('Reacted ❤️ to “Hi you guys!!”'), true);
  assert.strictEqual(isTapbackText('Reacted 👍 to "see you Sunday"'), true);
  assert.strictEqual(isTapbackText('Loved “my husband Luke says hi”'), true);
  assert.strictEqual(isTapbackText('Liked "the plan"'), true);
  assert.strictEqual(isTapbackText('Emphasized “happy birthday!”'), true);
  assert.strictEqual(isTapbackText('Questioned “are you sure?”'), true);
  assert.strictEqual(isTapbackText('Laughed at “that meme”'), true);
  assert.strictEqual(isTapbackText('Disliked “traffic again”'), true);
  assert.strictEqual(isTapbackText('  loved “lowercase + leading space”'), true); // tolerant
});

test('isTapbackText: never flags a human message that merely starts with a reaction word', () => {
  // No quoted segment right after the verb → not a tapback.
  assert.strictEqual(isTapbackText('Liked the restaurant we went to'), false);
  assert.strictEqual(isTapbackText('Loved seeing my wife Paola today'), false);
  assert.strictEqual(isTapbackText('Reacted quickly to the news about the baby'), false);
  assert.strictEqual(isTapbackText('Questioned whether to invite my brother'), false);
  assert.strictEqual(isTapbackText(''), false);
  assert.strictEqual(isTapbackText(null), false);
});

test('isReactionMessageType: non-zero (2000–2005/3000–3005) is a reaction; 0/NULL/garbage are not', () => {
  assert.strictEqual(isReactionMessageType(2000), true);
  assert.strictEqual(isReactionMessageType(2005), true);
  assert.strictEqual(isReactionMessageType(3000), true);
  assert.strictEqual(isReactionMessageType(0), false);
  assert.strictEqual(isReactionMessageType(null), false);
  assert.strictEqual(isReactionMessageType(undefined), false);
  assert.strictEqual(isReactionMessageType('not-a-number'), false);
});
