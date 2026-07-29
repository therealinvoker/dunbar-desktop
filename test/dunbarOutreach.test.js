'use strict';

// Unit tests for the Dunbar-outreach filter: the app's own automated request-info / friend-update
// templates must be recognized (and dropped upstream) while ordinary human messages are never
// flagged. Signatures mirror dunbar-app `src/lib/info-request.ts` (name-independent).

const test = require('node:test');
const assert = require('node:assert');

const { isDunbarOutreach } = require('../lib/dunbarOutreach');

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
