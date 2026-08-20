'use strict';

// Unit tests for lib/linkedinImport — the LinkedIn EXPORT importer. Covers the pure, injectable core
// (CSV parsing incl. the "Notes:" preamble, owner detection, name index, connection write policy,
// 1:1-vs-group message filtering, deterministic + idempotent touchpoint ids) and the orchestrator's
// re-import no-op, all without Electron or any native addon.

const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('node:stream');

const li = require('../lib/linkedinImport');
const { buildHandleIndex } = require('../lib/selfUpdatePoll');

// A real LinkedIn Connections.csv opens with a "Notes:" preamble (a note line + a blank spacer) BEFORE
// the real header. Some rows have no email (LinkedIn omits it unless the connection allows it).
const CONNECTIONS_CSV = [
  'Notes:',
  '"When exporting your connection data, you may notice that some of the fields are empty. This is because ...',
  'the member has chosen not to share that information."',
  '',
  'First Name,Last Name,URL,Email Address,Company,Position,Connected On',
  'Ada,Lovelace,https://www.linkedin.com/in/ada,ada@analytical.io,Analytical Engines,Mathematician,15 Jun 2021',
  'Grace,Hopper,https://www.linkedin.com/in/grace,,US Navy,Rear Admiral,01 Jan 2020',
  '"Alan","Turing",https://www.linkedin.com/in/alan,alan@bletchley.uk,"Bletchley, Park",Cryptanalyst,03 Mar 2019',
].join('\n');

test('parseConnectionsCsv: skips the "Notes:" preamble and parses rows, incl. missing-email', () => {
  const rows = li.parseConnectionsCsv(CONNECTIONS_CSV);

  assert.strictEqual(rows.length, 3);
  const ada = rows[0];
  assert.strictEqual(ada.name, 'Ada Lovelace');
  assert.strictEqual(ada.email, 'ada@analytical.io');
  assert.strictEqual(ada.company, 'Analytical Engines');
  assert.strictEqual(ada.position, 'Mathematician');
  assert.strictEqual(ada.connectedOn, '15 Jun 2021');

  const grace = rows[1];
  assert.strictEqual(grace.name, 'Grace Hopper');
  assert.strictEqual(grace.email, '', 'missing email is an empty string, not undefined');

  // A quoted field containing a comma ("Bletchley, Park") must stay one field.
  const alan = rows[2];
  assert.strictEqual(alan.name, 'Alan Turing');
  assert.strictEqual(alan.company, 'Bletchley, Park');
});

test('parseConnectionsCsv: works on a bare header (no preamble) and returns [] with no header', () => {
  const bare = 'First Name,Last Name,URL,Email Address,Company,Position,Connected On\nJo,Bloggs,,jo@x.io,Acme,Dev,01 Jan 2022';
  const rows = li.parseConnectionsCsv(bare);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].email, 'jo@x.io');

  assert.deepStrictEqual(li.parseConnectionsCsv('no,header,here\n1,2,3'), []);
});

test('createCsvStreamParser: handles quoted commas, doubled-quote escapes and CRLF across chunks', () => {
  const records = [];
  const parser = li.createCsvStreamParser((r) => records.push(r));
  // Split mid-field to exercise the streaming state machine.
  parser.write('a,"b,c","she said ""hi"""\r\n1,2');
  parser.write(',3\r\n');
  parser.end();

  assert.deepStrictEqual(records, [
    ['a', 'b,c', 'she said "hi"'],
    ['1', '2', '3'],
  ]);
});

test('createCsvStreamParser: a quoted field can span a newline', () => {
  const records = li.parseCsvRecords('id,body\n1,"line one\nline two"\n');
  assert.deepStrictEqual(records, [
    ['id', 'body'],
    ['1', 'line one\nline two'],
  ]);
});

// ── owner detection ────────────────────────────────────────────────────────────────────────────

test('detectOwner: reads the owner from Profile.csv', () => {
  const profile = li.parseProfileCsv('First Name,Last Name,Headline\nGrace,Hopper,Rear Admiral');
  const owner = li.detectOwner(profile);
  assert.strictEqual(owner.name, 'Grace Hopper');
  assert.strictEqual(owner.key, 'gracehopper');
});

test('detectOwner: falls back to the most-frequent FROM/TO name across conversations', () => {
  const rows = li.parseMessagesCsv(
    [
      'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER',
      'c1,,Grace Hopper,,Ada Lovelace,,2020-01-01 10:00:00 UTC,,hi,INBOX',
      'c2,,Alan Turing,,Grace Hopper,,2020-01-02 10:00:00 UTC,,yo,INBOX',
      'c3,,Grace Hopper,,Alan Turing,,2020-01-03 10:00:00 UTC,,hey,INBOX',
    ].join('\n'),
  );
  // No Profile.csv → owner is the participant present in the most conversations (Grace, in all 3).
  const owner = li.detectOwner([], rows);
  assert.strictEqual(owner.key, 'gracehopper');
});

// ── connection write policy (Part A) ─────────────────────────────────────────────────────────────

test('buildConnectionTags: [Position, Company], non-empty + de-duplicated, else []', () => {
  assert.deepStrictEqual(
    li.buildConnectionTags({ position: 'Mathematician', company: 'Analytical Engines' }),
    ['Mathematician', 'Analytical Engines'],
  );
  // Empty fields are skipped.
  assert.deepStrictEqual(li.buildConnectionTags({ position: '', company: 'US Navy' }), ['US Navy']);
  // Case-insensitive de-dupe when position == company.
  assert.deepStrictEqual(li.buildConnectionTags({ position: 'Acme', company: 'acme' }), ['Acme']);
  // Both empty → no tags.
  assert.deepStrictEqual(li.buildConnectionTags({ position: '', company: '' }), []);
});

test('buildConnectionWrite: matched-by-email → fill-empty update carrying [Position, Company] tags', () => {
  const friends = [{ personId: 'p1', name: 'Ada Lovelace', values: ['ada@analytical.io'] }];
  const handleIndex = buildHandleIndex(friends);
  const row = {
    name: 'Ada Lovelace',
    email: 'ADA@Analytical.io', // case-insensitive email match
    company: 'Analytical Engines',
    position: 'Mathematician',
    connectedOn: '15 Jun 2021',
  };
  const decision = li.buildConnectionWrite(row, handleIndex);

  assert.strictEqual(decision.op, 'update');
  assert.strictEqual(decision.input.id, 'p1');
  assert.deepStrictEqual(decision.input.tags, ['Mathematician', 'Analytical Engines']);
  assert.ok(!('note' in decision.input), 'no note is sent — enrichment flows through tags');
});

test('buildConnectionWrite: unmatched WITH email + name → create with tags; unmatched WITHOUT email → skip', () => {
  const handleIndex = buildHandleIndex([]); // nobody exists yet
  const create = li.buildConnectionWrite(
    { name: 'Alan Turing', email: 'alan@bletchley.uk', company: 'GCHQ', position: 'Cryptanalyst', connectedOn: '03 Mar 2019' },
    handleIndex,
  );
  const skip = li.buildConnectionWrite(
    { name: 'Grace Hopper', email: '', company: 'US Navy', position: 'Rear Admiral', connectedOn: '01 Jan 2020' },
    handleIndex,
  );

  assert.strictEqual(create.op, 'create');
  assert.strictEqual(create.input.name, 'Alan Turing');
  assert.strictEqual(create.input.email, 'alan@bletchley.uk');
  assert.deepStrictEqual(create.input.tags, ['Cryptanalyst', 'GCHQ']);

  assert.strictEqual(skip.op, 'skip');
  assert.strictEqual(skip.reason, 'no email');
});

test('buildConnectionWrite: emailed-but-never-messaged connection is now CREATED (email-v2 policy dropped the messaged gate)', () => {
  // Under the OLD policy an unmatched, emailed connection the owner had never messaged was skipped
  // ('not messaged'). The broadened rule creates any unmatched connection with an email + a name.
  const decision = li.buildConnectionWrite(
    { name: 'Alan Turing', email: 'alan@bletchley.uk' },
    buildHandleIndex([]),
  );
  assert.strictEqual(decision.op, 'create');
  assert.strictEqual(decision.input.name, 'Alan Turing');
  assert.strictEqual(decision.input.email, 'alan@bletchley.uk');
});

test('buildConnectionWrite: TIER 2 — normalized profile-URL matches an existing person → enrich (never create)', () => {
  const friends = [{ personId: 'p-url', name: 'Someone Else', linkedinUrl: 'linkedin.com/in/ada' }];
  const urlIndex = li.buildLinkedinUrlIndex(friends);
  const row = {
    name: 'Ada L', // deliberately a DIFFERENT name so only the URL can match
    email: '', // emailless → could never create
    url: 'https://www.linkedin.com/in/ada/',
    company: 'Analytical Engines',
    position: 'Mathematician',
  };
  const decision = li.buildConnectionWrite(row, buildHandleIndex(friends), { urlIndex });

  assert.strictEqual(decision.op, 'update');
  assert.strictEqual(decision.tier, 'url');
  assert.strictEqual(decision.input.id, 'p-url');
  assert.strictEqual(decision.input.linkedinUrl, 'linkedin.com/in/ada');
  assert.deepStrictEqual(decision.input.tags, ['Mathematician', 'Analytical Engines']);
});

test('buildConnectionWrite: TIER 3 — unique name (incl. nickname) enriches; ambiguous names are skipped', () => {
  const friends = [
    { personId: 'p-rob', name: 'Robert Smith' },
    { personId: 'p-jane1', name: 'Jane Doe' },
    { personId: 'p-jane2', name: 'Jane Doe' }, // duplicate existing name → ambiguous
  ];
  const connections = [
    { name: 'Bob Smith' }, // nickname of Robert, unique on both sides
    { name: 'Jane Doe' },
  ];
  const uniqueNameIndex = li.buildUniqueNameIndex(connections, friends);

  const bob = li.buildConnectionWrite(
    { name: 'Bob Smith', email: '', position: 'Guitarist', company: 'The Cure' },
    buildHandleIndex(friends),
    { uniqueNameIndex },
  );
  assert.strictEqual(bob.op, 'update');
  assert.strictEqual(bob.tier, 'name');
  assert.strictEqual(bob.input.id, 'p-rob');

  const jane = li.buildConnectionWrite(
    { name: 'Jane Doe', email: '' },
    buildHandleIndex(friends),
    { uniqueNameIndex },
  );
  assert.strictEqual(jane.op, 'skip', 'ambiguous name is skipped silently (never enriched, never created)');
});

test('buildConnectionWrite: a nameless row with only an email is skipped (createFriend needs a name)', () => {
  const decision = li.buildConnectionWrite({ name: '', email: 'x@y.io' }, buildHandleIndex([]));
  assert.strictEqual(decision.op, 'skip');
  assert.strictEqual(decision.reason, 'no name');
});

test('buildConnectionWrite: a connection with no position/company sends no tags', () => {
  const decision = li.buildConnectionWrite({ name: 'Jo Bloggs', email: 'jo@x.io' }, buildHandleIndex([]));
  assert.strictEqual(decision.op, 'create');
  assert.ok(!('tags' in decision.input), 'no tags key when both position and company are empty');
});

test('normalizeLinkedinUrl: collapses scheme/host/locale/query/trailing-slash to one canonical key', () => {
  const canonical = 'linkedin.com/in/ada-lovelace';
  assert.strictEqual(li.normalizeLinkedinUrl('https://www.linkedin.com/in/ada-lovelace'), canonical);
  assert.strictEqual(li.normalizeLinkedinUrl('http://linkedin.com/in/ada-lovelace/'), canonical);
  assert.strictEqual(li.normalizeLinkedinUrl('https://ca.linkedin.com/in/ada-lovelace?trk=abc'), canonical);
  assert.strictEqual(li.normalizeLinkedinUrl('LINKEDIN.COM/IN/Ada-Lovelace#section'), canonical);
  assert.strictEqual(li.normalizeLinkedinUrl(''), '');
  assert.strictEqual(li.normalizeLinkedinUrl(null), '');
});

// `linkedinNameKey` is a CROSS-REPO CONTRACT: this importer keys existing Dunbar people and matches
// them against connections keyed by the app's copy in `dunbar-app/src/lib/linkedin.ts`, so the two
// must produce byte-identical output. Drift is SILENT — records that should match simply stop
// matching, with no error — so both suites pin the algorithm against the SAME vectors: this array
// and `NAME_KEY_VECTORS` in dunbar-app's `src/lib/linkedin.test.ts`. Keep them identical: add a
// vector here, add it there. (Same arrangement as the snapshot digest's `DIGEST_VECTORS`.)
//
// Non-Latin scripts are pinned deliberately. An ASCII-only fold blanked them, so every Cyrillic,
// CJK, Arabic and Greek name keyed as '' and was invisible to the unique-name tier — and a MIXED
// name was worse than invisible, collapsing "Anna Иванова" to the bare token `anna`.
/** [name, expected key] — MUST match dunbar-app's `NAME_KEY_VECTORS` byte-for-byte. */
const NAME_KEY_VECTORS = [
  ['', ''],
  ['   ', ''],
  ['Bob Smith', 'robert\u0000smith'],
  ['Robert Smith', 'robert\u0000smith'],
  ['José García Jr.', 'jose\u0000garcia'],
  ['Jose Garcia', 'jose\u0000garcia'],
  ['Michael Blond\u00e9', 'michael\u0000blonde'],
  ['Michael Blonde\u0301', 'michael\u0000blonde'],
  ["Erin O'Reilly", 'erin\u0000reilly'],
  ['Zoë Ångström', 'zoe\u0000angstrom'],
  ['Nguyễn Việt', 'nguyen\u0000viet'],
  ['Anna Иванова', 'anna\u0000иванова'],
  ['Анна Иванова', 'анна\u0000иванова'],
  ['Иванова', 'иванова'],
  ['李雷', '李雷'],
  ['小明 王', '小明\u0000王'],
  ['محمد علي', 'محمد\u0000علي'],
  ['Δημήτριος Παπαδόπουλος', 'δημητριος\u0000παπαδοπουλος'],
  ['Ada 👩‍💻 Lovelace', 'ada\u0000lovelace'],
  ['Fabien ROCHETTE ✅\uFE0F', 'fabien\u0000rochette'],
];

test('linkedinNameKey: reproduces the shared cross-repo name-key vectors', () => {
  const keys = NAME_KEY_VECTORS.map(([name]) => li.linkedinNameKey(name));

  const expected = NAME_KEY_VECTORS.map(([, key]) => key);

  assert.deepStrictEqual(keys, expected);
});

test('linkedinNameKey: folds diacritics + suffixes and canonicalizes first-name nicknames', () => {
  // Bob → Robert (nickname on first name only); last name kept verbatim.
  assert.strictEqual(li.linkedinNameKey('Bob Smith'), li.linkedinNameKey('Robert Smith'));
  // Suffix + diacritics folded away.
  assert.strictEqual(li.linkedinNameKey('José García Jr.'), li.linkedinNameKey('Jose Garcia'));
  // Different last name → different key even with the same first name.
  assert.notStrictEqual(li.linkedinNameKey('Bob Smith'), li.linkedinNameKey('Bob Jones'));
  assert.strictEqual(li.linkedinNameKey(''), '');
});

// An empty key means "unmatchable by name" (buildUniqueNameIndex skips falsy keys). That is right
// for a blank name and wrong for a name that is simply not written in Latin script.
test('linkedinNameKey: gives non-Latin names a real key instead of an unmatchable empty one', () => {
  assert.notStrictEqual(li.linkedinNameKey('Анна Иванова'), '');
  assert.notStrictEqual(li.linkedinNameKey('李雷'), '');
  assert.notStrictEqual(li.linkedinNameKey('محمد علي'), '');
  // Two different non-Latin people must still key apart.
  assert.notStrictEqual(li.linkedinNameKey('Анна Иванова'), li.linkedinNameKey('Анна Петрова'));
});

// The MIXED case was worse than empty: dropping the non-Latin surname left a one-token key that
// collided with every unrelated person sharing the Latin given name.
test('linkedinNameKey: does not collapse a mixed-script name onto its bare Latin given name', () => {
  assert.notStrictEqual(li.linkedinNameKey('Anna Иванова'), li.linkedinNameKey('Anna'));
  // A trailing emoji leaves a variation selector behind; it must not become the "last name".
  assert.strictEqual(
    li.linkedinNameKey('Fabien ROCHETTE ✅\uFE0F'),
    li.linkedinNameKey('Fabien Rochette'),
  );
});

test('connectionFingerprint: stable for the same fields, differs when name/company/email/url change', () => {
  const base = { name: 'Ada Lovelace', company: 'Analytical Engines', email: 'ada@x.io' };
  const same = { name: 'ada  lovelace', company: 'Analytical Engines', email: 'ADA@x.io' };
  const diff = { name: 'Ada Lovelace', company: 'Different Co', email: 'ada@x.io' };
  const urlAdded = { ...base, url: 'https://www.linkedin.com/in/ada' };

  assert.strictEqual(li.connectionFingerprint(base), li.connectionFingerprint(same));
  assert.notStrictEqual(li.connectionFingerprint(base), li.connectionFingerprint(diff));
  // Adding a NEW url signal re-fingerprints so a previously-skipped row is re-evaluated.
  assert.notStrictEqual(li.connectionFingerprint(base), li.connectionFingerprint(urlAdded));
  assert.match(li.connectionFingerprint(base), /^linkedin:[0-9a-f]{40}$/);
});

/**
 * The fingerprint the importer produced BEFORE the create-policy token was folded in (name + company +
 * email + normalized url, NUL-joined). Used to prove the 'email-v2' token now changes every row's
 * fingerprint — so markers written under the old policy no longer suppress a row on re-import.
 */
function legacyFingerprint(row) {
  const crypto = require('node:crypto');
  const { normalizeEmail, nameMatchKey } = require('dunbar-app/src/utils');
  const r = row || {};
  const key = [
    nameMatchKey(r.name),
    String(r.company || '').trim().toLowerCase(),
    r.email ? normalizeEmail(r.email) : '',
    li.normalizeLinkedinUrl(r.url),
  ].join('\u0000');
  return `linkedin:${crypto.createHash('sha1').update(key, 'utf8').digest('hex')}`;
}

test('connectionFingerprint: the create-policy token changes every fingerprint (invalidates old markers)', () => {
  const row = { name: 'Ada Lovelace', company: 'Analytical Engines', email: 'ada@x.io' };
  // Same fields, but the current fingerprint now bakes in the 'email-v2' policy token → it MUST differ
  // from the pre-token (legacy) fingerprint, so a marker stored under the old policy can't match it.
  assert.notStrictEqual(li.connectionFingerprint(row), legacyFingerprint(row));
});

// ── message derivation (Part B) ────────────────────────────────────────────────────────────────

const OWNER = { name: 'Grace Hopper', key: 'gracehopper' };

function nameIndexOf(pairs) {
  const m = new Map();
  for (const [name, id] of pairs) m.set(require('dunbar-app/src/utils').nameMatchKey(name), id);
  return m;
}

test('deriveMessageTouchpoints: keeps 1:1 threads, attributes by name, drops groups + unknown', () => {
  const rows = li.parseMessagesCsv(
    [
      'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER',
      // 1:1 with a known friend (Ada) — two messages → two touchpoints.
      'c1,,Grace Hopper,,Ada Lovelace,,2020-01-01 10:00:00 UTC,,hi,INBOX',
      'c1,,Ada Lovelace,,Grace Hopper,,2020-01-01 11:00:00 UTC,,hello,INBOX',
      // Group thread (two distinct non-owner participants) → skipped entirely.
      'c2,Team,Grace Hopper,,Ada Lovelace,,2020-02-01 10:00:00 UTC,,team,INBOX',
      'c2,Team,Alan Turing,,Grace Hopper,,2020-02-01 10:05:00 UTC,,team2,INBOX',
      // 1:1 with an UNKNOWN counterparty (not in the name index) → unmatched, no contact created.
      'c3,,Grace Hopper,,Katherine Johnson,,2020-03-01 10:00:00 UTC,,hey,INBOX',
    ].join('\n'),
  );
  const nameIndex = nameIndexOf([['Ada Lovelace', 'p-ada']]);

  const { touchpoints, matchedConversations, skippedGroups, messagesUnmatched } =
    li.deriveMessageTouchpoints({ rows, owner: OWNER, nameIndex });

  assert.strictEqual(touchpoints.length, 2, 'both c1 messages become touchpoints');
  assert.ok(touchpoints.every((t) => t.personId === 'p-ada'));
  assert.ok(touchpoints.every((t) => t.kind === 'Messaged' && t.channel === 'linkedin' && t.source === 'linkedin-import'));
  assert.strictEqual(matchedConversations, 1);
  assert.strictEqual(skippedGroups, 1);
  // c2 (2 group msgs) + c3 (1 unknown msg) = 3 unmatched.
  assert.strictEqual(messagesUnmatched, 3);
});

test('deriveMessageTouchpoints: ids are deterministic and dedupe same conversation+date', () => {
  const header =
    'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER';
  const rows = li.parseMessagesCsv(
    [
      header,
      'c1,,Grace Hopper,,Ada Lovelace,,2020-01-01 10:00:00 UTC,,hi,INBOX',
      // Same conversation + same DATE → collapses to the SAME deterministic id (counted once).
      'c1,,Ada Lovelace,,Grace Hopper,,2020-01-01 10:00:00 UTC,,dup,INBOX',
    ].join('\n'),
  );
  const nameIndex = nameIndexOf([['Ada Lovelace', 'p-ada']]);

  const first = li.deriveMessageTouchpoints({ rows, owner: OWNER, nameIndex });
  const second = li.deriveMessageTouchpoints({ rows, owner: OWNER, nameIndex });

  assert.strictEqual(first.touchpoints.length, 1, 'same conversation+date collapses to one touchpoint');
  // Re-deriving yields the identical id (idempotent under the phone↔desktop union).
  assert.strictEqual(first.touchpoints[0].id, second.touchpoints[0].id);
  assert.match(first.touchpoints[0].id, /^tp_[0-9a-f]{40}$/);
});

test("deriveMessageTouchpoints: drops Dunbar's own automated outreach text", () => {
  const rows = li.parseMessagesCsv(
    [
      'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER',
      'c1,,Grace Hopper,,Ada Lovelace,,2020-01-01 10:00:00 UTC,,"Hi Ada, this is Grace\'s assistant Dunbar.",INBOX',
      'c1,,Ada Lovelace,,Grace Hopper,,2020-01-02 10:00:00 UTC,,thanks,INBOX',
    ].join('\n'),
  );
  const nameIndex = nameIndexOf([['Ada Lovelace', 'p-ada']]);

  const { touchpoints } = li.deriveMessageTouchpoints({ rows, owner: OWNER, nameIndex });
  assert.strictEqual(touchpoints.length, 1, 'the Dunbar outreach message is dropped');
});

test('deriveMessageTouchpoints: URL-first attribution beats name, and backfills linkedin_url fill-empty', () => {
  const rows = li.parseMessagesCsv(
    [
      'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER',
      // Counterparty's NAME won't resolve (not in nameIndex) but their PROFILE URL will.
      'c1,,Grace Hopper,,A. Lovelace,https://www.linkedin.com/in/ada/,2020-01-01 10:00:00 UTC,,hi,INBOX',
      'c1,,A. Lovelace,https://ca.linkedin.com/in/ada,Grace Hopper,,2020-01-02 10:00:00 UTC,,hey,INBOX',
    ].join('\n'),
  );
  const nameIndex = new Map(); // deliberately empty → only the URL can resolve
  const urlIndex = new Map([['linkedin.com/in/ada', 'p-ada']]);

  const { touchpoints, urlBackfills } = li.deriveMessageTouchpoints({ rows, owner: OWNER, nameIndex, urlIndex });

  assert.strictEqual(touchpoints.length, 2, 'both messages attributed via the profile URL');
  assert.ok(touchpoints.every((t) => t.personId === 'p-ada'));
  assert.deepStrictEqual(urlBackfills, [{ personId: 'p-ada', linkedinUrl: 'linkedin.com/in/ada' }]);
});

test('parseLinkedinDate: parses LinkedIn "UTC" stamps and rejects junk', () => {
  assert.strictEqual(li.parseLinkedinDate('2020-01-02 15:04:05 UTC'), Date.parse('2020-01-02T15:04:05Z'));
  assert.strictEqual(li.parseLinkedinDate('not a date'), null);
  assert.strictEqual(li.parseLinkedinDate(''), null);
});

test('parseMessagesStream: yields the same rows as parseMessagesCsv', async () => {
  const text = [
    'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER',
    'c1,,Grace Hopper,,Ada Lovelace,,2020-01-01 10:00:00 UTC,,hi,INBOX',
  ].join('\n');
  const streamed = [];
  // Feed the text in tiny chunks to exercise the streaming parser.
  await li.parseMessagesStream(Readable.from([text.slice(0, 50), text.slice(50)]), (r) => streamed.push(r));

  assert.deepStrictEqual(streamed, li.parseMessagesCsv(text));
});

// ── orchestrator idempotency (re-import is a no-op) ───────────────────────────────────────────────

/** A minimal in-memory fake appdb + write bridge for the orchestrator. */
function makeFakeEnv(seed = []) {
  const people = new Map(); // personId → { name, email, linkedinUrl }
  for (const p of seed) people.set(p.personId, { name: p.name, email: (p.email || '').toLowerCase(), linkedinUrl: p.linkedinUrl || '' });
  const touchpoints = new Set(); // touchpoint ids
  const markers = new Set(); // linkedin fingerprints
  let seq = 0;
  const writes = []; // { op, input } captured per bridge call
  return {
    people,
    writes,
    appdb: {
      listContactsForSearch: () =>
        [...people.entries()].map(([personId, p]) => ({
          personId,
          name: p.name,
          values: [p.email].filter(Boolean),
          linkedinUrl: p.linkedinUrl || '',
        })),
      recordDerivedTouchpoint: (tp) => {
        if (touchpoints.has(tp.id)) return { inserted: false, anchored: false };
        touchpoints.add(tp.id);
        return { inserted: true, anchored: true };
      },
      fillLinkedinUrlIfEmpty: (personId, url) => {
        const p = people.get(personId);
        if (!p || !url) return false;
        if (p.linkedinUrl) return false; // fill-empty only
        p.linkedinUrl = url;
        return true;
      },
      hasLinkedinMarker: (fp) => markers.has(fp),
      addLinkedinMarker: (fp) => {
        if (fp) markers.add(fp);
      },
    },
    forwardWrite: async (op, input) => {
      writes.push({ op, input });
      if (op === 'create') {
        const id = `p-${(seq += 1)}`;
        people.set(id, { name: input.name, email: (input.email || '').toLowerCase(), linkedinUrl: input.linkedinUrl || '' });
        return { ok: true, id };
      }
      // update: apply fill-empty linkedinUrl so a later index rebuild sees it.
      const p = people.get(input.id);
      if (p && input.linkedinUrl && !p.linkedinUrl) p.linkedinUrl = input.linkedinUrl;
      return { ok: true, id: input.id };
    },
    runExclusive: (fn) => Promise.resolve(fn()),
  };
}

test('runLinkedinImport: creates/enriches contacts + interactions, then re-import is a no-op', async () => {
  const archive = {
    connectionsText: CONNECTIONS_CSV,
    profileText: 'First Name,Last Name\nGrace,Hopper',
    messagesText: [
      'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER',
      // 1:1 with Ada (created from connections in Part A) → attributable interaction.
      'c1,,Grace Hopper,,Ada Lovelace,,2020-01-01 10:00:00 UTC,,hi,INBOX',
      'c1,,Ada Lovelace,,Grace Hopper,,2020-01-02 10:00:00 UTC,,hey,INBOX',
    ].join('\n'),
  };

  const env = makeFakeEnv();
  const first = await li.runLinkedinImport({
    archive,
    appdb: env.appdb,
    forwardWrite: env.forwardWrite,
    runExclusive: env.runExclusive,
  });

  // 'email-v2' policy: any unmatched connection with an email + a name is created — the messaged gate
  // is gone. Ada + Alan both have emails → created. Grace has no email → skipped. So TWO creates.
  assert.strictEqual(first.created, 2, 'both email-bearing connections (Ada + Alan) are created');
  assert.strictEqual(first.skippedConnections, 1, 'only Grace (no email) is skipped');
  assert.strictEqual(first.interactionsAdded, 2, 'both c1 messages attributed to Ada');
  assert.strictEqual(first.enriched, 0);

  // The Ada create carried her [Position, Company] tags AND her normalized linkedin_url through the bridge.
  const adaCreate = env.writes.find((w) => w.op === 'create' && w.input.name === 'Ada Lovelace');
  assert.deepStrictEqual(adaCreate.input.tags, ['Mathematician', 'Analytical Engines']);
  assert.strictEqual(adaCreate.input.linkedinUrl, 'linkedin.com/in/ada');
  assert.ok(env.writes.every((w) => !('note' in w.input)), 'no note field is ever sent');

  // Re-import the SAME archive → contacts are all marker-skipped, touchpoints dedupe by id → no-op.
  const second = await li.runLinkedinImport({
    archive,
    appdb: env.appdb,
    forwardWrite: env.forwardWrite,
    runExclusive: env.runExclusive,
  });

  assert.strictEqual(second.created, 0, 're-import creates no contacts');
  assert.strictEqual(second.enriched, 0);
  assert.strictEqual(second.interactionsAdded, 0, 're-import adds no interactions (deterministic ids)');
  assert.strictEqual(second.skippedConnections, 3, 'all connections are marker no-ops on re-import');
});

test('runLinkedinImport: a row marker-skipped under the OLD policy is re-evaluated (created) under email-v2', async () => {
  // Simulate a prior import under the OLD policy: Alan (emailed, never messaged) was skipped and his
  // OLD-scheme fingerprint was marked. Because the marker predates the 'email-v2' policy token, the
  // NEW fingerprint differs → the row is re-evaluated and, under the broadened rule, created.
  const env = makeFakeEnv();
  const alan = {
    firstName: 'Alan',
    lastName: 'Turing',
    name: 'Alan Turing',
    url: '',
    email: 'alan@bletchley.uk',
    company: 'Bletchley Park',
    position: 'Cryptanalyst',
    connectedOn: '03 Mar 2019',
  };
  env.appdb.addLinkedinMarker(legacyFingerprint(alan));

  const archive = {
    connectionsText: [
      'First Name,Last Name,URL,Email Address,Company,Position,Connected On',
      'Alan,Turing,,alan@bletchley.uk,Bletchley Park,Cryptanalyst,03 Mar 2019',
    ].join('\n'),
    profileText: 'First Name,Last Name\nGrace,Hopper',
    messagesText: '',
  };

  const res = await li.runLinkedinImport({
    archive,
    appdb: env.appdb,
    forwardWrite: env.forwardWrite,
    runExclusive: env.runExclusive,
  });

  assert.strictEqual(res.created, 1, 'the old marker no longer suppresses the row — it is created');
  assert.strictEqual(res.skippedConnections, 0);
});

test('runLinkedinImport: emits throttled progress for the connections + messages phases', async () => {
  const archive = {
    connectionsText: CONNECTIONS_CSV,
    profileText: 'First Name,Last Name\nGrace,Hopper',
    messagesText: [
      'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER',
      'c1,,Grace Hopper,,Ada Lovelace,,2020-01-01 10:00:00 UTC,,hi,INBOX',
    ].join('\n'),
  };
  const env = makeFakeEnv();
  const ticks = [];

  const summary = await li.runLinkedinImport({
    archive,
    appdb: env.appdb,
    forwardWrite: env.forwardWrite,
    runExclusive: env.runExclusive,
    onProgress: (p) => ticks.push(p),
  });

  const phases = new Set(ticks.map((t) => t.phase));

  assert.ok(phases.has('connections'), 'a connections-phase tick was emitted');
  assert.ok(phases.has('messages'), 'a messages-phase tick was emitted');
  // Every tick carries the running tallies and a total scoped to its phase.
  assert.ok(ticks.every((t) => typeof t.processed === 'number' && typeof t.total === 'number'));
  // The final connections boundary reports the full total with the completed create tally folded in.
  const connectionTicks = ticks.filter((t) => t.phase === 'connections');
  const lastConnection = connectionTicks[connectionTicks.length - 1];
  assert.strictEqual(lastConnection.processed, archive.connectionsText ? summary.connections : 0);
  assert.strictEqual(lastConnection.total, summary.connections);
  assert.strictEqual(lastConnection.created, summary.created);
});

test('runLinkedinImport: enriches an existing person by profile URL (no email) and never creates them', async () => {
  // An existing Dunbar person already carries Ada's LinkedIn URL but no tags. The emailless connection
  // shares that URL → it must ENRICH (tags + fill-empty stays), never create a duplicate.
  const env = makeFakeEnv([{ personId: 'p-ada', name: 'Ada Lovelace', linkedinUrl: 'linkedin.com/in/ada' }]);
  const archive = {
    connectionsText: [
      'First Name,Last Name,URL,Email Address,Company,Position,Connected On',
      'Ada,Lovelace,https://www.linkedin.com/in/ada/,,Analytical Engines,Mathematician,15 Jun 2021',
    ].join('\n'),
    profileText: 'First Name,Last Name\nGrace,Hopper',
    messagesText: '',
  };

  const res = await li.runLinkedinImport({
    archive,
    appdb: env.appdb,
    forwardWrite: env.forwardWrite,
    runExclusive: env.runExclusive,
  });

  assert.strictEqual(res.created, 0, 'never creates from a URL match');
  assert.strictEqual(res.enriched, 1, 'the emailless URL-matched connection enriches the existing person');
  const update = env.writes.find((w) => w.op === 'update');
  assert.strictEqual(update.input.id, 'p-ada');
  assert.deepStrictEqual(update.input.tags, ['Mathematician', 'Analytical Engines']);
});

test('runLinkedinImport: shouldAbort stops the connections loop cleanly, leaving imports intact', async () => {
  const archive = {
    connectionsText: CONNECTIONS_CSV,
    profileText: 'First Name,Last Name\nGrace,Hopper',
    messagesText: [
      'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,SUBJECT,CONTENT,FOLDER',
      'c1,,Grace Hopper,,Ada Lovelace,,2020-01-01 10:00:00 UTC,,hi,INBOX',
    ].join('\n'),
  };
  const env = makeFakeEnv();
  // Abort BEFORE the second connection: the probe reads false on its first call (row 1 processes) then
  // true thereafter (the loop stops before row 2).
  let probeCalls = 0;

  const res = await li.runLinkedinImport({
    archive,
    appdb: env.appdb,
    forwardWrite: env.forwardWrite,
    runExclusive: env.runExclusive,
    // eslint-disable-next-line no-plusplus
    shouldAbort: () => probeCalls++ >= 1,
  });

  assert.strictEqual(res.canceled, true, 'the summary reports the run was canceled');
  assert.strictEqual(res.created, 1, 'only the first connection (Ada) was created before the abort');
  // The message pass never ran (aborted during connections), so no interactions were added.
  assert.strictEqual(res.interactionsAdded, 0, 'the aborted run never started the message pass');
  // Already-imported people are intact: exactly one bridge write happened (Ada), the rest were skipped.
  assert.strictEqual(env.writes.length, 1, 'the run stopped writing after the abort — Ada only');
  assert.strictEqual(env.writes[0].input.name, 'Ada Lovelace');
});

test('runLinkedinImport: a full run reports canceled:false', async () => {
  const env = makeFakeEnv();
  const res = await li.runLinkedinImport({
    archive: { connectionsText: CONNECTIONS_CSV, profileText: 'First Name,Last Name\nGrace,Hopper', messagesText: '' },
    appdb: env.appdb,
    forwardWrite: env.forwardWrite,
    runExclusive: env.runExclusive,
  });

  assert.strictEqual(res.canceled, false, 'an un-aborted run is never marked canceled');
});

test('runLinkedinImport: logs successful created + enriched outcomes (name only), plus skips', async () => {
  // Seed an existing person carrying Grace's profile URL so the emailless Grace connection ENRICHES
  // (→ a "[linkedin] enriched" log), Ada + Alan CREATE (→ "[linkedin] created" logs). No email + no
  // match would skip (→ "[linkedin] skip"); here Grace now enriches instead, so add a nameless row to
  // exercise the skip log too.
  const env = makeFakeEnv([{ personId: 'p-grace', name: 'Grace Hopper', linkedinUrl: 'linkedin.com/in/grace' }]);
  const archive = {
    connectionsText: [
      'First Name,Last Name,URL,Email Address,Company,Position,Connected On',
      'Ada,Lovelace,https://www.linkedin.com/in/ada,ada@analytical.io,Analytical Engines,Mathematician,15 Jun 2021',
      'Grace,Hopper,https://www.linkedin.com/in/grace,,US Navy,Rear Admiral,01 Jan 2020',
      ',,,,,,', // nameless + emailless → skipped
    ].join('\n'),
    profileText: 'First Name,Last Name\nOwner,Person',
    messagesText: '',
  };
  const logs = [];

  const res = await li.runLinkedinImport({
    archive,
    appdb: env.appdb,
    forwardWrite: env.forwardWrite,
    runExclusive: env.runExclusive,
    log: (msg) => logs.push(msg),
  });

  assert.strictEqual(res.created, 1, 'Ada (email, unmatched) is created');
  assert.strictEqual(res.enriched, 1, 'Grace (URL-matched, no email) is enriched');
  assert.ok(logs.includes('[linkedin] created Ada Lovelace'), 'a created success is logged by name');
  assert.ok(logs.includes('[linkedin] enriched Grace Hopper'), 'an enriched success is logged by name');
  assert.ok(logs.some((m) => m.startsWith('[linkedin] skip connection')), 'skip logs are still emitted');
});

test('formatImportProgressLine: "reviewing N / total {noun} — X imported" with grouped counts', () => {
  const connections = li.formatImportProgressLine({ phase: 'connections', processed: 2200, total: 10001, imported: 640 });
  const messages = li.formatImportProgressLine({ phase: 'messages', processed: 50, total: 120, imported: 12 });
  const seed = li.formatImportProgressLine({});

  assert.strictEqual(connections, 'LinkedIn: reviewing 2,200 / 10,001 connections — 640 imported');
  assert.strictEqual(messages, 'LinkedIn: reviewing 50 / 120 messages — 12 imported');
  // Nullish/absent fields default to 0 and the connections noun, so a seed tick still reads cleanly.
  assert.strictEqual(seed, 'LinkedIn: reviewing 0 / 0 connections — 0 imported');
});
