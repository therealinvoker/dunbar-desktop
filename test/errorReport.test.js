'use strict';

// The reporter's contract, in three parts:
//
//   1. THE GATES. No DSN, or an opted-out user, must mean NO network call at all —
//      not a suppressed one. The opt-out is read per report, so flipping the stored
//      setting must stop transmission on the very next report without a relaunch.
//   2. THE ALLOWLIST. The event carries the build facts a report needs and NOTHING
//      else; the forbidden keys are pinned, and the whole serialized payload is
//      searched for user data.
//   3. THE BUDGET. A runaway loop must not turn diagnostics into the outage.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DIAGNOSTICS_OPT_OUT_SETTING,
  FORBIDDEN_EVENT_KEYS,
  MAX_EVENTS_PER_RUN,
  buildEnvelope,
  buildEvent,
  createErrorReporter,
  isDiagnosticsOn,
  parseDsn,
  parseFrames,
  randomEventId,
} = require('../lib/errorReport');

const DSN = 'https://abc123@o4507.ingest.sentry.io/4509';

const SECRETS = [
  'Jane',
  'Smith',
  'jane.smith@example.com',
  '4155550123',
  '9f2c8a1b-4d5e-4f60-9a71-2b3c4d5e6f70',
  's3cret',
];

function assertNoSecrets(payload, label) {
  const serialized = JSON.stringify(payload).toLowerCase();
  for (const secret of SECRETS) {
    assert.ok(!serialized.includes(secret.toLowerCase()), `${label}: leaked "${secret}"`);
  }
}

function dirtyError() {
  const err = new Error('converge failed for Jane Smith (jane.smith@example.com, 415-555-0123)');
  err.stack = [
    'Error: converge failed for Jane Smith (jane.smith@example.com)',
    '    at converge (/Users/jane.smith/Workspace/Dunbar/dunbar-desktop/main.js:420:11)',
    '    at push (https://thedunbar.app/api/circle/9f2c8a1b-4d5e-4f60-9a71-2b3c4d5e6f70/members?token=s3cret:1:1)',
  ].join('\n');
  return err;
}

/** A reporter wired to a recording fetch, so "did it transmit?" is directly observable. */
function makeReporter(overrides = {}) {
  const calls = [];
  const settings = new Map(overrides.settings || []);
  const reporter = createErrorReporter({
    dsn: 'dsn' in overrides ? overrides.dsn : DSN,
    getSetting: overrides.getSetting || ((key) => settings.get(key)),
    fetchImpl: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({ ok: true });
    },
    appVersion: '1.4.16',
    electronVersion: '43.2.0',
    isPackaged: true,
    installId: 'dev_abc123',
    now: () => 1_700_000_000_000,
    ...overrides.deps,
  });
  return { reporter, calls, settings };
}

// ── 1. The gates ────────────────────────────────────────────────────────────

test('isDiagnosticsOn defaults to ON for an unwritten setting', () => {
  assert.equal(isDiagnosticsOn(undefined), true);
  assert.equal(isDiagnosticsOn(null), true);
  assert.equal(isDiagnosticsOn('0'), true);
  assert.equal(isDiagnosticsOn('1'), false);
});

test('a fresh install with no stored setting transmits (on by default)', () => {
  const { reporter, calls } = makeReporter();
  assert.equal(reporter.isEnabled(), true);
  reporter.report(new Error('boom'), { origin: 'test' });
  assert.equal(calls.length, 1);
});

test('an opted-out user transmits nothing', () => {
  const { reporter, calls } = makeReporter({ settings: [[DIAGNOSTICS_OPT_OUT_SETTING, '1']] });
  assert.equal(reporter.isEnabled(), false);
  reporter.report(new Error('boom'), { origin: 'test' });
  assert.equal(calls.length, 0);
});

test('the opt-out is honoured on the NEXT report, without a relaunch', () => {
  const { reporter, calls, settings } = makeReporter();
  reporter.report(new Error('first'), { origin: 'test' });
  assert.equal(calls.length, 1);

  // The user flips the toggle in the app view (or on the paired phone, arriving by
  // sync). Main is never told; it re-reads the row per report, so this takes effect
  // immediately rather than at the next launch.
  settings.set(DIAGNOSTICS_OPT_OUT_SETTING, '1');
  reporter.report(new Error('second'), { origin: 'test' });
  assert.equal(calls.length, 1, 'no further transmission after opting out');

  settings.set(DIAGNOSTICS_OPT_OUT_SETTING, '0');
  reporter.report(new Error('third'), { origin: 'test' });
  assert.equal(calls.length, 2, 'opting back in resumes transmission');
});

test('an unset DSN keeps the reporter inert and configured=false', () => {
  const { reporter, calls } = makeReporter({ dsn: '' });
  assert.equal(reporter.isConfigured(), false);
  assert.equal(reporter.isEnabled(), false);
  reporter.report(new Error('boom'), { origin: 'test' });
  assert.equal(calls.length, 0);
});

test('a malformed DSN is inert rather than throwing', () => {
  const { reporter, calls } = makeReporter({ dsn: 'not-a-dsn' });
  assert.equal(reporter.isConfigured(), false);
  reporter.report(new Error('boom'), { origin: 'test' });
  assert.equal(calls.length, 0);
});

test('a setting read that throws fails CLOSED', () => {
  const { reporter, calls } = makeReporter({
    getSetting: () => {
      throw new Error('db not up');
    },
  });
  assert.equal(reporter.isEnabled(), false);
  reporter.report(new Error('boom'), { origin: 'test' });
  assert.equal(calls.length, 0);
});

test('report never throws, even when the transport does', () => {
  const reporter = createErrorReporter({
    dsn: DSN,
    getSetting: () => undefined,
    fetchImpl: () => {
      throw new Error('transport exploded');
    },
  });
  assert.doesNotThrow(() => reporter.report(new Error('boom'), { origin: 'test' }));
});

test('report never throws on a rejected send', async () => {
  const reporter = createErrorReporter({
    dsn: DSN,
    getSetting: () => undefined,
    fetchImpl: () => Promise.reject(new Error('offline')),
  });
  assert.doesNotThrow(() => reporter.report(new Error('boom'), { origin: 'test' }));
  await new Promise((resolve) => setImmediate(resolve));
});

// ── 2. The allowlist ────────────────────────────────────────────────────────

test('the POST targets the envelope endpoint with the public key as auth', () => {
  const { reporter, calls } = makeReporter();
  reporter.report(new Error('boom'), { origin: 'uncaughtException', handled: false });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://o4507.ingest.sentry.io/api/4509/envelope/?sentry_key=abc123&sentry_version=7',
  );
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-sentry-envelope');
});

test('the transmitted envelope carries the desktop build facts', () => {
  const { reporter, calls } = makeReporter();
  reporter.report(new Error('boom'), { origin: 'uncaughtException', handled: false });
  const event = JSON.parse(calls[0].init.body.trimEnd().split('\n')[2]);
  assert.equal(event.platform, 'node');
  assert.equal(event.logger, 'dunbar-desktop');
  assert.equal(event.release, 'dunbar-desktop@1.4.16');
  assert.equal(event.environment, 'production');
  assert.equal(event.tags.surface, 'desktop-main');
  assert.equal(event.tags.electron, '43.2.0');
  assert.equal(event.tags.handled, 'no');
  assert.equal(event.tags.origin, 'uncaughtException');
  assert.deepEqual(event.user, { id: 'dev_abc123', ip_address: null });
});

test('the event omits every forbidden key — including server_name', () => {
  const event = buildEvent({ error: dirtyError(), origin: 'test', appVersion: '1.4.16' });
  for (const key of FORBIDDEN_EVENT_KEYS) {
    assert.ok(!(key in event), `event must not carry "${key}"`);
  }
  // A Mac's hostname is very often the owner's real name; it must never appear.
  assert.ok(!JSON.stringify(event).includes('server_name'));
});

test('the event scrubs an interpolated name, email, phone, home dir and circle id', () => {
  const event = buildEvent({
    error: dirtyError(),
    origin: 'uncaughtException',
    handled: false,
    appVersion: '1.4.16',
    installId: 'dev_abc',
  });
  const exception = event.exception.values[0];
  assert.ok(exception.value.includes('[name]'));
  assert.ok(exception.value.includes('[email]'));
  const filenames = exception.stacktrace.frames.map((f) => f.filename).join(' ');
  assert.ok(filenames.includes('/Users/[user]/'));
  assert.ok(filenames.includes('/api/circle/[id]/members'));
  assertNoSecrets(event, 'dirty error');
});

test('the event carries the macOS RELEASE version and nothing narrower', () => {
  const event = buildEvent({ error: new Error('boom'), osVersion: '15.6', electronVersion: '43.2.0' });
  assert.deepEqual(event.contexts.os, { name: 'macOS', version: '15.6' });
  // A hostname ("Jane's MacBook Pro"), model or build string would narrow towards one machine.
  const serialized = JSON.stringify(event);
  assert.ok(!serialized.includes('MacBook'));
  assert.ok(!('server_name' in event));
});

test('the os context omits version rather than inventing one when unavailable', () => {
  const event = buildEvent({ error: new Error('boom') });
  assert.deepEqual(event.contexts.os, { name: 'macOS' });
});

// ── The payload this surface actually risks ──────────────────────────────────
// The desktop reads Messages, Mail and Contacts, so its error strings and its stack frames are the
// two places a real person can end up on the wire. This asserts against the SERIALIZED ENVELOPE —
// the actual bytes — rather than against a scrubber return value, because that is what leaves the Mac.

test('a Mail/Messages fault transmits no name, address, phone, message text or macOS username', (t) => {
  const err = new Error(
    'mail body extraction failed for Jane Smith <jane.smith@example.com> +1 415-555-0123: "dinner on Thursday with Bob"',
  );
  err.name = 'MailReadError';
  err.stack = [
    'MailReadError: mail body extraction failed for Jane Smith <jane.smith@example.com>',
    '    at readMailBodies (/Users/jane.smith/Workspace/Dunbar/dunbar-desktop/lib/mailTouchpoints.js:88:11)',
    '    at openChatDb (/Users/jane.smith/Library/Messages/chat.db:1:1)',
    '    at readMailbox (/Users/jane.smith/Library/Mail/V10/INBOX.mbox/Data/1/Messages/12345.emlx:1:1)',
    // The frame that once shipped a contact's name to Sentry intact.
    '    at attach (/Users/jane.smith/Library/Mail/V10/INBOX.mbox/Attachments/Jane Smith CV.pdf:1:1)',
    '    at runDesktopConverge (/Users/jane.smith/Workspace/Dunbar/dunbar-desktop/main.js:476:9)',
  ].join('\n');

  const { reporter, calls } = makeReporter({
    deps: { getRedactionNames: () => ['Jane Smith', 'Bob Okonkwo'] },
  });
  // The vocabulary is module state in scrub.js. Clear it HERE rather than at the top of whichever
  // test happens to run next, so this file's order stops being load-bearing.
  t.after(() => require('../lib/errorReport/scrub').clearRedactionVocabulary());
  reporter.report(err, { origin: 'uncaughtException', handled: false });
  assert.equal(calls.length, 1);
  const body = calls[0].init.body;

  for (const secret of [
    'Jane',
    'Smith',
    'jane.smith', // ← the macOS account name, in every main-process frame
    'jane.smith@example.com',
    '415-555-0123',
    '4155550123',
    'dinner on Thursday',
    'Bob',
    'Okonkwo',
  ]) {
    assert.ok(
      !body.toLowerCase().includes(secret.toLowerCase()),
      `transmitted body leaked "${secret}"`,
    );
  }

  // What must SURVIVE, or the report is useless: the error type, our own file paths, and the lines.
  const event = JSON.parse(body.trimEnd().split('\n')[2]);
  const frames = event.exception.values[0].stacktrace.frames;
  const filenames = frames.map((f) => f.filename).join(' ');
  assert.equal(event.exception.values[0].type, 'MailReadError');
  assert.ok(filenames.includes('/Users/[user]/'), 'the home dir must be a placeholder, not removed');
  assert.ok(filenames.includes('lib/mailTouchpoints.js'), 'our own filenames must survive');
  assert.ok(filenames.includes('chat.db'), 'the Messages DB path shape is a legitimate finding');
  assert.ok(
    frames.some((f) => f.lineno === 88 && f.in_app === true),
    'line numbers and in_app must survive',
  );
});

test('a thrown object is reported by shape, never walked', () => {
  const event = buildEvent({
    error: { id: 'p1', name: 'Jane Smith', email: 'jane.smith@example.com' },
    origin: 'test',
    appVersion: '1.4.16',
  });
  assert.equal(event.exception.values[0].type, 'NonError');
  assert.equal(event.exception.values[0].value, '(Object keys=3)');
  assertNoSecrets(event, 'thrown object');
});

test('a non-Error rejection reason still produces a usable report', () => {
  const event = buildEvent({ error: 'sync aborted for Jane Smith', origin: 'unhandledRejection' });
  assert.equal(event.exception.values[0].value, 'sync aborted for [name]');
});

test('an unpackaged run is tagged as development', () => {
  const event = buildEvent({ error: new Error('boom'), origin: 'test', isPackaged: false });
  assert.equal(event.environment, 'development');
  assert.equal(event.tags.packaged, 'no');
});

test('parseFrames orders frames oldest-first and flags dependencies as not in_app', () => {
  const frames = parseFrames(
    ['at inner (/app/lib/dbSync.js:10:2)', 'at outer (/app/node_modules/electron/index.js:5:1)'].join('\n'),
  );
  assert.equal(frames.length, 2);
  assert.equal(frames[0].in_app, false);
  assert.deepEqual(frames[1], {
    filename: '/app/lib/dbSync.js',
    lineno: 10,
    colno: 2,
    in_app: true,
    function: 'inner',
  });
});

test('parseFrames marks node internals as not in_app', () => {
  assert.equal(parseFrames('at readFile (node:fs:100:5)')[0].in_app, false);
});

test('parseDsn handles hosted, self-hosted and malformed DSNs', () => {
  assert.deepEqual(parseDsn(DSN), {
    envelopeUrl: 'https://o4507.ingest.sentry.io/api/4509/envelope/',
    publicKey: 'abc123',
    projectId: '4509',
  });
  assert.equal(parseDsn('http://key@localhost:9000/3').envelopeUrl, 'http://localhost:9000/api/3/envelope/');
  assert.equal(
    parseDsn('https://key@glitchtip.example.org/sentry/7').envelopeUrl,
    'https://glitchtip.example.org/sentry/api/7/envelope/',
  );
  for (const bad of ['', '   ', 'nope', 'https://sentry.io/1', 'https://k@sentry.io/x']) {
    assert.equal(parseDsn(bad), null);
  }
});

test('parseDsn never carries the legacy secret half forward', () => {
  const parsed = parseDsn('https://public:secret@sentry.example.com/12');
  assert.equal(parsed.publicKey, 'public');
  assert.ok(!JSON.stringify(parsed).includes('secret'));
});

test('buildEnvelope emits three newline-delimited lines and no DSN', () => {
  const envelope = buildEnvelope({ event_id: 'b'.repeat(32) }, '2026-08-13T14:00:00.000Z');
  const lines = envelope.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[0]), {
    event_id: 'b'.repeat(32),
    sent_at: '2026-08-13T14:00:00.000Z',
  });
  assert.deepEqual(JSON.parse(lines[1]), { type: 'event', content_type: 'application/json' });
  assert.ok(!envelope.includes('sentry.io'));
});

test('randomEventId is 32 lowercase hex characters', () => {
  for (let i = 0; i < 50; i += 1) assert.match(randomEventId(), /^[0-9a-f]{32}$/);
});

// ── 3. The budget ───────────────────────────────────────────────────────────

test('a repeating error reports once per run', () => {
  const { reporter, calls } = makeReporter();
  for (let i = 0; i < 10; i += 1) reporter.report(new Error('same message'), { origin: 'loop' });
  assert.equal(calls.length, 1);
});

test('a runaway loop of distinct errors is capped', () => {
  const { reporter, calls } = makeReporter();
  for (let i = 0; i < MAX_EVENTS_PER_RUN + 25; i += 1) {
    reporter.report(new Error(`distinct ${i}`), { origin: 'loop' });
  }
  assert.equal(calls.length, MAX_EVENTS_PER_RUN);
});

test('the name vocabulary is primed on the first report and applied to the message', (t) => {
  t.after(() => require('../lib/errorReport/scrub').clearRedactionVocabulary());
  const calls = [];
  let vocabularyReads = 0;
  const reporter = createErrorReporter({
    dsn: DSN,
    getSetting: () => undefined,
    fetchImpl: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({ ok: true });
    },
    getRedactionNames: () => {
      vocabularyReads += 1;
      return ['Jane Smith', 'Bob Okonkwo'];
    },
  });

  // A lowercase name with no preposition and no capitalization tell — only the exact
  // vocabulary can catch this one.
  reporter.report(new Error('coverage recompute skipped: jane had no anchors'), { origin: 'mail' });
  const event = JSON.parse(calls[0].init.body.trimEnd().split('\n')[2]);
  assert.ok(event.exception.values[0].value.includes('[name]'));
  assertNoSecrets(event, 'vocabulary');

  reporter.report(new Error('a different fault'), { origin: 'mail' });
  assert.equal(vocabularyReads, 1, 'the database is read once per run, not once per report');
});

test('a vocabulary source that throws leaves the mechanical rules working', () => {
  const calls = [];
  const reporter = createErrorReporter({
    dsn: DSN,
    getSetting: () => undefined,
    fetchImpl: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({ ok: true });
    },
    getRedactionNames: () => {
      throw new Error('db not up');
    },
  });
  assert.doesNotThrow(() => reporter.report(new Error('failed for Jane Smith'), { origin: 'test' }));
  const event = JSON.parse(calls[0].init.body.trimEnd().split('\n')[2]);
  assert.equal(event.exception.values[0].value, 'failed for [name]');
});

test('the same message from a different origin is a distinct report', () => {
  const { reporter, calls } = makeReporter();
  reporter.report(new Error('boom'), { origin: 'uncaughtException' });
  reporter.report(new Error('boom'), { origin: 'unhandledRejection' });
  assert.equal(calls.length, 2);
});
