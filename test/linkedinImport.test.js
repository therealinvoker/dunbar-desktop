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

test('buildConnectionWrite: unmatched WITH email → create with tags; unmatched WITHOUT email → skip', () => {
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

test('connectionFingerprint: stable for the same fields, differs when name/company/email change', () => {
  const base = { name: 'Ada Lovelace', company: 'Analytical Engines', email: 'ada@x.io' };
  const same = { name: 'ada  lovelace', company: 'Analytical Engines', email: 'ADA@x.io' };
  const diff = { name: 'Ada Lovelace', company: 'Different Co', email: 'ada@x.io' };

  assert.strictEqual(li.connectionFingerprint(base), li.connectionFingerprint(same));
  assert.notStrictEqual(li.connectionFingerprint(base), li.connectionFingerprint(diff));
  assert.match(li.connectionFingerprint(base), /^linkedin:[0-9a-f]{40}$/);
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
function makeFakeEnv() {
  const people = new Map(); // personId → { name, email }
  const touchpoints = new Set(); // touchpoint ids
  const markers = new Set(); // linkedin fingerprints
  let seq = 0;
  const writes = []; // { op, input } captured per bridge call
  return {
    writes,
    appdb: {
      listContactsForSearch: () =>
        [...people.entries()].map(([personId, p]) => ({ personId, name: p.name, values: [p.email].filter(Boolean) })),
      recordDerivedTouchpoint: (tp) => {
        if (touchpoints.has(tp.id)) return { inserted: false, anchored: false };
        touchpoints.add(tp.id);
        return { inserted: true, anchored: true };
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
        people.set(id, { name: input.name, email: (input.email || '').toLowerCase() });
        return { ok: true, id };
      }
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

  // 3 connections: Ada + Alan have emails → create; Grace has no email → skip.
  assert.strictEqual(first.created, 2, 'two email-bearing connections created');
  assert.strictEqual(first.skippedConnections, 1, 'the emailless connection is skipped');
  assert.strictEqual(first.interactionsAdded, 2, 'both c1 messages attributed to Ada');
  assert.strictEqual(first.enriched, 0);

  // Each create carried the connection's [Position, Company] tags through the bridge.
  const adaCreate = env.writes.find((w) => w.op === 'create' && w.input.name === 'Ada Lovelace');
  assert.deepStrictEqual(adaCreate.input.tags, ['Mathematician', 'Analytical Engines']);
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
