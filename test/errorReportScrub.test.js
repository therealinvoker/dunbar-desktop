'use strict';

// The desktop mirror of dunbar-app's `src/lib/diagnostics/scrub.test.ts`. Written as
// an ADVERSARY rather than as documentation: each case is a realistic way user data
// reaches an error string on THIS surface (a Mac home directory in every main-process
// frame, a contact name interpolated by a Contacts/Mail reader, a relay URL carrying
// a circle id), and the assertion is that the data is GONE.
//
// THE RULES MUST STAY IDENTICAL TO THE APP SIDE. The shared fixtures below are the
// same ones the app suite uses, so a rule that drifts on one side fails here.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  scrubText,
  scrubUrl,
  scrubFrameLocation,
  scrubStack,
  scrubValue,
  setRedactionVocabulary,
  clearRedactionVocabulary,
  redactionVocabularySize,
} = require('../lib/errorReport/scrub');

/** Strings that must never survive a scrub, whatever the input shape was. */
const FORBIDDEN = [
  'Jane',
  'Smith',
  'jane.smith',
  'jane.smith@example.com',
  '4155550123',
  '415-555-0123',
  '(415) 555-0123',
  '+14155550123',
  'Bob',
  'Okonkwo',
  'dinner on Thursday',
];

function assertClean(output, label) {
  for (const secret of FORBIDDEN) {
    assert.ok(
      !String(output).toLowerCase().includes(secret.toLowerCase()),
      `${label}: leaked "${secret}" in ${JSON.stringify(output)}`,
    );
  }
}

test('scrubText redacts an interpolated full name', () => {
  assert.equal(scrubText('failed for Jane Smith'), 'failed for [name]');
});

test('scrubText redacts a bare first name after a preposition', () => {
  const out = scrubText('no touchpoint match for Jane');
  assert.ok(out.includes('[name]'));
  assertClean(out, 'preposition name');
});

test('scrubText redacts a mid-sentence capitalized word that is not technical vocabulary', () => {
  const out = scrubText('could not resolve circle owner Okonkwo in the local graph');
  assert.ok(out.includes('[name]'));
  assertClean(out, 'mid-sentence name');
});

test('scrubText keeps a technical first word so the message stays diagnosable', () => {
  assert.equal(scrubText('Network request failed'), 'Network request failed');
  assert.equal(
    scrubText('TypeError: Cannot read property of undefined'),
    'TypeError: Cannot read property of undefined',
  );
});

test('scrubText keeps an integration phrase built only from technical words', () => {
  assert.ok(scrubText('Apple Mail import failed').includes('Apple Mail'));
});

test('scrubText keeps ALL-CAPS error codes', () => {
  assert.ok(scrubText('open failed: ENOENT no such file').includes('ENOENT'));
  assert.ok(scrubText('connect failed: ECONNREFUSED').includes('ECONNREFUSED'));
});

test('scrubText redacts a quoted name but keeps a quoted code identifier', () => {
  const named = scrubText('missing person "Jane Smith" in circle');
  assert.ok(named.includes('[redacted]'));
  assertClean(named, 'quoted name');
  assert.ok(scrubText("Cannot read property 'displayName' of undefined").includes("'displayName'"));
});

test('scrubText redacts email addresses and phone numbers', () => {
  const email = scrubText('invite bounced for jane.smith@example.com');
  assert.ok(email.includes('[email]'));
  assertClean(email, 'email');
  for (const phone of ['+14155550123', '(415) 555-0123', '415-555-0123', '4155550123']) {
    const out = scrubText(`send failed to ${phone}`);
    assert.match(out, /\[phone\]|\[num\]|\[token\]|\[id\]/);
    assertClean(out, `phone ${phone}`);
  }
});

test('scrubText redacts a message snippet carrying plans and a name', () => {
  const out = scrubText('mail extraction failed on "dinner on Thursday with Bob Okonkwo"');
  assert.ok(out.includes('[redacted]'));
  assertClean(out, 'message snippet');
});

test('scrubText redacts an inlined data URI', () => {
  const out = scrubText('avatar decode failed data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==');
  assert.ok(out.includes('[data-uri]'));
  assert.ok(!out.includes('iVBORw0KGgo'));
});

test('scrubUrl replaces the circle id but keeps the relay route shape', () => {
  assert.equal(
    scrubUrl('https://thedunbar.app/api/circle/9f2c8a1b-4d5e-4f60-9a71-2b3c4d5e6f70/members'),
    'https://thedunbar.app/api/circle/[id]/members',
  );
});

test('scrubUrl drops the query string wholesale', () => {
  const out = scrubUrl(
    'https://thedunbar.app/friend-update/abc123def456?token=s3cret&email=jane.smith@example.com',
  );
  assert.equal(out, 'https://thedunbar.app/friend-update/[id]?[redacted]');
  assertClean(out, 'query string');
});

test('scrubUrl strips basic-auth userinfo but keeps the host', () => {
  assert.equal(scrubUrl('https://jane.smith:pw@relay.example/api/ping'), 'https://relay.example/api/ping');
});

test('scrubUrl keeps a LAN sync host and redacts the numeric id segment', () => {
  assert.equal(
    scrubUrl('http://192.168.1.105:19999/person/48210/notes'),
    'http://192.168.1.105:19999/person/[id]/notes',
  );
});

test('scrubUrl preserves a trailing line:col position', () => {
  assert.equal(
    scrubUrl('http://127.0.0.1:8081/bundle.js?platform=web&token=abc:44:1'),
    'http://127.0.0.1:8081/bundle.js?[redacted]:44:1',
  );
});

test('scrubFrameLocation replaces the Mac home directory', () => {
  assert.equal(
    scrubFrameLocation('/Users/jane.smith/Workspace/Dunbar/dunbar-desktop/lib/mailTouchpoints.js'),
    '/Users/[user]/Workspace/Dunbar/dunbar-desktop/lib/mailTouchpoints.js',
  );
});

test('scrubFrameLocation keeps our own filenames intact', () => {
  const out = scrubFrameLocation('/Applications/Dunbar.app/Contents/Resources/app.asar/lib/assistantJob.js');
  assert.ok(out.includes('assistantJob.js'));
});

test('scrubStack keeps frames, scrubs paths, and caps the frame count', () => {
  const stack = [
    'Error: converge failed for Jane Smith (jane.smith@example.com)',
    '    at converge (/Users/jane.smith/Workspace/Dunbar/dunbar-desktop/main.js:420:11)',
    '    at fetchFullDb (/Users/jane.smith/Workspace/Dunbar/dunbar-desktop/lib/dbSync.js:88:3)',
    ...Array.from({ length: 40 }, (_, i) => `    at frame${i} (lib/x.js:${i}:1)`),
  ].join('\n');
  const out = scrubStack(stack, 6);
  assert.equal(out.split('\n').length, 6);
  assert.ok(out.includes('/Users/[user]/'));
  assertClean(out, 'stack');
});

test('scrubStack drops the non-frame message line so it cannot bypass the message rules', () => {
  const out = scrubStack(['Error: no cadence for Jane Smith', 'at loadPerson (lib/appdb.js:1:1)'].join('\n'));
  assert.equal(out, 'at loadPerson (lib/appdb.js:1:1)');
  assertClean(out, 'message line');
});

test('scrubStack tolerates absent input', () => {
  assert.equal(scrubStack(undefined), '');
  assert.equal(scrubStack('   '), '');
  assert.equal(scrubFrameLocation(null), '');
  assert.equal(scrubText(null), '');
});

test('setRedactionVocabulary redacts known names the heuristics would miss', () => {
  clearRedactionVocabulary();
  assert.ok(scrubText('sort key collision: jane and bob tied').includes('jane'));
  setRedactionVocabulary(['Jane Smith', 'Bob Okonkwo']);
  const out = scrubText('sort key collision: jane and bob tied');
  assert.ok(out.includes('[name]'));
  assertClean(out, 'vocabulary');
  clearRedactionVocabulary();
});

test('setRedactionVocabulary drops short entries and caps the list', () => {
  setRedactionVocabulary(['Al', 'B', 'Jo']);
  assert.equal(redactionVocabularySize(), 0);
  setRedactionVocabulary(Array.from({ length: 5000 }, (_, i) => `person${i}name`));
  assert.ok(redactionVocabularySize() <= 2000);
  clearRedactionVocabulary();
});

test('scrubValue reports an object shape and never walks it', () => {
  const out = scrubValue({ id: 'p1', name: 'Jane Smith', email: 'jane.smith@example.com' });
  assert.equal(out, '(Object keys=3)');
  assertClean(out, 'object');
  assert.equal(scrubValue(['Jane Smith', 'Bob Okonkwo']), '(array length=2)');
  assert.equal(scrubValue(null), 'null');
  assert.equal(scrubValue(undefined), 'undefined');
  assert.equal(scrubValue(7), '7');
});

test('scrubText bounds a pathological string', () => {
  const out = scrubText('failed step '.repeat(500));
  assert.ok(out.length <= 513);
  assert.ok(out.endsWith('…'));
});
