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

// ── The paths THIS app actually opens ────────────────────────────────────────────
// The desktop reads `~/Library/Mail` and `~/Library/Messages/chat.db`, and every main-process frame
// in a dev run is rooted at `/Users/<macOS account name>/`. That account name is very often the
// owner's real name, which makes it the likeliest personal datum on this surface — likelier than any
// contact record, because it is present in EVERY report whether or not the fault touched a person.

test('scrubText destroys the macOS username in an Apple Mail path', () => {
  const out = scrubText(
    'failed to read /Users/jane.smith/Library/Mail/V10/ABC/INBOX.mbox/Data/1/Messages/12345.emlx',
  );
  assert.ok(!out.includes('jane.smith'), `leaked the account name: ${out}`);
  assert.ok(out.includes('[user]'));
  assertClean(out, 'mail path');
});

test('scrubText destroys the macOS username in a chat.db path but keeps the filename', () => {
  const out = scrubText('SqliteError: database is locked: /Users/jane.smith/Library/Messages/chat.db');
  assert.ok(!out.includes('jane.smith'), `leaked the account name: ${out}`);
  assert.ok(out.includes('[user]'));
  // "which database was locked" is the whole finding, so the filename has to survive.
  assert.ok(out.includes('chat.db'));
  assert.ok(out.includes('SqliteError'));
});

test('scrubText redacts a quoted ENOENT path wholesale, name and account alike', () => {
  const out = scrubText(
    "ENOENT: no such file or directory, open '/Users/jane.smith/Library/Mail/V10/Attachments/Jane Smith CV.pdf'",
  );
  assert.ok(out.includes('ENOENT'));
  assert.ok(out.includes('[redacted]'));
  assertClean(out, 'ENOENT path');
});

test('scrubText redacts a contact name embedded in an UNQUOTED attachment path', () => {
  // The dangerous half of the same failure: not quoted, so the quoting rule cannot save it.
  const out = scrubText(
    'attachment mining failed on /Users/jane.smith/Library/Mail/V10/Attachments/Jane Smith CV.pdf',
  );
  assertClean(out, 'unquoted attachment path');
});

test('scrubFrameLocation strips the macOS username from Mail and Messages frames', () => {
  for (const raw of [
    '/Users/jane.smith/Library/Mail/V10/INBOX.mbox/Data/1/Messages/12345.emlx',
    '/Users/jane.smith/Library/Messages/chat.db',
    '/Users/jane.smith/Library/Application Support/Dunbar/dunbar.db',
  ]) {
    const out = scrubFrameLocation(raw);
    assert.ok(!out.includes('jane.smith'), `frame location leaked the account name: ${out}`);
    assert.ok(out.startsWith('/Users/[user]/'));
  }
});

test('scrubStack strips the macOS username from every frame of a real main-process stack', () => {
  const stack = [
    'MailReadError: no body for Jane Smith (jane.smith@example.com)',
    '    at readMailBodies (/Users/jane.smith/Workspace/Dunbar/dunbar-desktop/lib/mailTouchpoints.js:88:11)',
    '    at openChatDb (/Users/jane.smith/Library/Messages/chat.db:1:1)',
    '    at runDesktopConverge (/Users/jane.smith/Workspace/Dunbar/dunbar-desktop/main.js:476:9)',
    '    at Module._compile (node:internal/modules/cjs/loader:1234:14)',
  ].join('\n');
  const out = scrubStack(stack);
  assert.ok(!out.includes('jane.smith'), `stack leaked the account name:\n${out}`);
  assertClean(out, 'main-process stack');
  // The diagnosable half must survive: our filenames, the line numbers, node internals.
  assert.ok(out.includes('lib/mailTouchpoints.js:88:11'));
  assert.ok(out.includes('node:internal/modules/cjs/loader:1234:14'));
  assert.equal(out.split('\n').length, 4, 'the message line is dropped, the four frames kept');
});

// ── The attachment-filename leak ─────────────────────────────────────────────────
// REGRESSION PIN. A report whose stack carried
// `/Users/<me>/Library/Mail/V10/INBOX.mbox/Attachments/Jane Smith CV.pdf` was DELIVERED to Sentry
// with "Jane Smith" intact: the home-dir rule fired, but locations skip the capitalization rules and
// nothing else looked at the last segment. An attachment is named by a person; a script is not.

test('scrubFrameLocation drops the filename of a Mail attachment named after a contact', () => {
  const out = scrubFrameLocation(
    '/Users/jane.smith/Library/Mail/V10/INBOX.mbox/Attachments/Jane Smith CV.pdf',
  );
  assertClean(out, 'attachment frame');
  // The directory shape is the diagnostic value and carries no name — keep it.
  assert.equal(out, '/Users/[user]/Library/Mail/V10/INBOX.mbox/Attachments/[file]');
});

test('scrubFrameLocation drops non-script filenames generally, not just known ones', () => {
  for (const [raw, expected] of [
    ['/Users/x/Library/Mail/V10/Attachments/Offer Letter.pdf', '/Users/[user]/Library/Mail/V10/Attachments/[file]'],
    ['/Users/x/Library/Mail/V10/INBOX.mbox/Data/1/Messages/12345.emlx', '/Users/[user]/Library/Mail/V10/INBOX.mbox/Data/1/Messages/[file]'],
    ['/Users/x/Downloads/Priya Raman.vcf', '/Users/[user]/Downloads/[file]'],
  ]) {
    assert.equal(scrubFrameLocation(raw), expected);
  }
});

test('scrubFrameLocation keeps script frames and product database names whole', () => {
  // Inert in normal operation: a real V8 frame points at a script, and that must stay readable.
  for (const raw of [
    '/Users/x/Workspace/Dunbar/dunbar-desktop/lib/mailTouchpoints.js',
    '/Users/x/Workspace/Dunbar/dunbar-desktop/main.js',
    '/Applications/Dunbar.app/Contents/Resources/app.asar/lib/assistantJob.mjs',
    '/Users/x/Library/Messages/chat.db',
    '/Users/x/Library/Application Support/Dunbar/dunbar.db',
  ]) {
    const out = scrubFrameLocation(raw);
    assert.ok(!out.includes('[file]'), `must stay readable: ${raw} -> ${out}`);
  }
  assert.equal(scrubFrameLocation('node:internal/modules/cjs/loader'), 'node:internal/modules/cjs/loader');
  // An anonymous frame has no separator at all and must not be mistaken for a path.
  assert.equal(scrubFrameLocation('Object.<anonymous>'), 'Object.<anonymous>');
});

test('scrubFrameLocation applies the name vocabulary to a path, not just to prose', () => {
  clearRedactionVocabulary();
  setRedactionVocabulary(['Okonkwo']);
  // A directory named after a contact: not the last segment, so the basename rule cannot help.
  const out = scrubFrameLocation('/Users/x/Documents/Okonkwo/notes/index.js');
  assert.ok(!out.includes('Okonkwo'), `vocabulary must reach frame paths: ${out}`);
  clearRedactionVocabulary();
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

// ── Non-ASCII / accented / non-Latin names ───────────────────────────────────
// Mirrors the app suite. The original rules were ASCII-only (`\b…\b` around each
// vocabulary entry, `[A-Z]` with no `u` flag in the capitalization regexes), so an
// accented, combining-mark or non-Latin name walked straight through. `José García`
// used to leak the trailing `é`/`ía`; `Владимир` was untouched.
//
// A hand-built combining-mark fixture (`e` + COMBINING CIRCUMFLEX + COMBINING TILDE
// = the `ễ` of `Nguyễn`) so the assertion exercises `\p{M}`, not a precomposed char.
const NGUYEN_DECOMPOSED = 'Nguye\u0302\u0303n';
const COMBINING_MARK_RE = /[\u0300-\u036f]/;

test('scrubText redacts accented and non-Latin names via the capitalization heuristic', () => {
  clearRedactionVocabulary();
  assert.equal(scrubText('no touchpoint match for José'), 'no touchpoint match for [name]');
  // The reported leak: both accented tokens must go, with no `é`/`ía` tail left.
  const run = scrubText('invalid address for José García');
  assert.equal(run, 'invalid address for [name]');
  assert.ok(!/[éí]/.test(run), `leaked an accented tail: ${run}`);
  assert.equal(scrubText('sync failed for François'), 'sync failed for [name]');
  assert.equal(
    scrubText('could not resolve circle owner Владимир in the local graph'),
    'could not resolve circle owner [name] in the local graph',
  );
  const combining = scrubText(`no cadence for ${NGUYEN_DECOMPOSED}`);
  assert.equal(combining, 'no cadence for [name]');
  assert.ok(!COMBINING_MARK_RE.test(combining), `left a combining mark behind: ${combining}`);
});

test('setRedactionVocabulary redacts accented and non-Latin entries as whole words', () => {
  // `山田` alone is two characters and is dropped by the existing length rule (out of
  // scope), so a full CJK name is used; Arabic/Cyrillic clear the rule on their own.
  setRedactionVocabulary(['José García', 'Владимир', '山田太郎', 'محمد', NGUYEN_DECOMPOSED]);
  const out = scrubText('owner 山田太郎, resend to josé and владимир and محمد failed');
  assert.ok(!out.includes('山田太郎'), `CJK vocab entry leaked: ${out}`);
  assert.ok(!/jos[eé]/i.test(out), `accented vocab entry leaked: ${out}`);
  assert.ok(!out.includes('владимир'));
  assert.ok(!out.includes('محمد'));
  assert.equal(scrubText(`resend to ${NGUYEN_DECOMPOSED} now`), 'resend to [name] now');
  // Whole-word only: the entry inside a larger run of letters must be declined by the
  // vocabulary boundary. The embeddings are lowercase/caseless on purpose — a
  // capitalized embedding (`Josése`) would be redacted by the capitalization heuristic
  // anyway, which would not prove the vocabulary boundary held.
  const embedded = scrubText('build tag josése and marker 山田太郎さん stayed');
  assert.ok(embedded.includes('josése'), `vocabulary over-matched inside a word: ${embedded}`);
  assert.ok(embedded.includes('山田太郎さん'), `vocabulary over-matched inside a word: ${embedded}`);
  clearRedactionVocabulary();
});

test('scrubText leaves ASCII behavior unchanged under the Unicode rules', () => {
  clearRedactionVocabulary();
  assert.equal(scrubText('Network request failed'), 'Network request failed');
  assert.ok(scrubText('Apple Mail import failed').includes('Apple Mail'));
  assert.ok(scrubText('open failed: ENOENT no such file').includes('ENOENT'));
  // A letter followed by digits is a code/codec token, not a name — the single-word
  // rule's trailing boundary must still decline it as ASCII `\b` did.
  assert.ok(scrubText('codec H264 mismatch detected').includes('H264'));
  assert.equal(scrubText('failed for Jane Smith'), 'failed for [name]');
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
