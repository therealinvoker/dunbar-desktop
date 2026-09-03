'use strict';

// Unit tests for the Assistant background job (lib/assistantJob) — WS-E's integrator. Everything is
// exercised with SYNTHETIC candidates + injected fakes: no Electron, no native addons, no chat.db, no
// model downloads. Covers: scope→since, handle→person matching, high-confidence classification,
// auto-apply-vs-review routing (incl. WhatsApp-always-review, M4), apply dispatch mapping, the state
// machine transitions (start→ready→apply→done, cancel), and checkpoint/resume across a "relaunch".

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const job = require('../lib/assistantJob');
const { rejectionSignature, findingRejectionSignature } = require('../lib/assistantRejections');

// This suite is hermetic BY CONTRACT (see header): synthetic candidates + injected fakes, no real
// sources. The one seam it never injected is Apple Mail — `createAssistantJob`'s `scanMail` default
// reads ~/Library/Mail, and none of the job constructions below override it. On a machine with a real
// mailbox that is a ~12s-per-run disk read — which, summed across the file's jobs (several using
// scope:'all'), blows the 15s test-file timeout and shows up as `cancelled`. Neutralize the miner
// once here so every job stays hermetic and fast regardless of the machine. iMessage/WhatsApp are
// still injected per-test as before.
require('../lib/mailCandidates').scanCandidates = () => [];

// ── synthetic fixtures ────────────────────────────────────────────────────────────────────────────

// iMessage: "my wife Sarah's birthday is March 3" → a family fact (Sarah/wife/March 3) + a birthday
// fact (Sarah/March 3). Handle is Sarah's phone.
const SARAH = {
  id: '1001',
  source: 'imessage',
  text: "my wife Sarah's birthday is March 3",
  handle: '+15551234567',
  date: '2025-03-01',
  is_from_me: 0,
};
// WhatsApp: "my son Tommy turns 5" → a family fact (Tommy/son), no birthday. Handle is a phone.
const TOMMY = {
  id: '5001',
  source: 'whatsapp',
  text: 'my son Tommy turns 5',
  handle: '15559998888',
  date: '2025-01-10',
  is_from_me: 0,
};

/** Deterministic extraction for our two fixtures, keyed by candidate text. */
function extractionFor(candidate) {
  if (candidate.text.includes('Sarah')) {
    return { family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3' }], birthdays: [{ person: 'Sarah', date: 'March 3' }] };
  }
  if (candidate.text.includes('Tommy')) {
    return { family: [{ name: 'Tommy', relationship: 'son' }], birthdays: [] };
  }
  return { family: [], birthdays: [] };
}

/** A fake provider that echoes a deterministic extraction per candidate (results in INPUT ORDER). */
function makeFakeProvider({ available = true, gate = null } = {}) {
  return {
    id: 'fake',
    isAvailable: async () => ({ available }),
    async extract(candidates, { onProgress, signal } = {}) {
      if (gate) await gate;
      if (signal && signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
      const results = [];
      candidates.forEach((c, i) => {
        results.push({ id: c.id, ok: true, extraction: extractionFor(c) });
        if (onProgress) onProgress({ processed: i + 1, total: candidates.length, id: c.id });
      });
      return results;
    },
  };
}

/** A fake write bridge that records calls and returns well-formed WS-C results. */
function makeFakeBridge() {
  const calls = [];
  let created = 0;
  const forwardWrite = async (op, input) => {
    calls.push({ op, input: JSON.parse(JSON.stringify(input)) });
    if (op === 'create') { created += 1; return { ok: true, id: `new_${created}`, name: input.name, fields: [] }; }
    if (op === 'update') return { ok: true, id: input.id, fields: [{ field: 'birthday', status: 'applied' }] };
    if (op === 'addRelationships') {
      return { ok: true, id: input.id, relationships: input.relationships.map((r) => ({ name: r.name, relationship: r.relationship, status: 'applied' })) };
    }
    return { ok: false, error: `unknown op ${op}` };
  };
  return { forwardWrite, calls, get created() { return created; } };
}

// Contacts index: Sarah's phone → p1, Tommy's WhatsApp phone → p2.
const CONTACTS = [
  { personId: 'p1', name: 'Sarah Contact', values: ['+1 (555) 123-4567'] },
  { personId: 'p2', name: 'Tommy Parent', values: ['15559998888'] },
];

// ── scopeToSince ────────────────────────────────────────────────────────────────────────────────
test('scopeToSince: maps windows to a lower bound and "all"/unknown correctly', () => {
  const now = new Date('2026-07-29T00:00:00Z').getTime();

  const oneYear = job.scopeToSince('1y', now);
  const fiveYear = job.scopeToSince('5y', now);
  const all = job.scopeToSince('all', now);
  const unknown = job.scopeToSince('nonsense', now);

  assert.strictEqual(oneYear.getUTCFullYear(), 2025);
  assert.strictEqual(fiveYear.getUTCFullYear(), 2021);
  assert.strictEqual(all, null);
  assert.strictEqual(unknown.getUTCFullYear(), 2024); // defaults to 2y (M5)
});

// ── handle → person matching ──────────────────────────────────────────────────────────────────────
test('normalizeHandleKey: phones→last-10, emails→lowercased, junk→null', () => {
  const phone = job.normalizeHandleKey('+1 (555) 123-4567');
  const waPhone = job.normalizeHandleKey('15551234567');
  const email = job.normalizeHandleKey('Foo@Example.COM');
  const meUnknown = job.normalizeHandleKey('me/unknown');
  const short = job.normalizeHandleKey('123');

  assert.strictEqual(phone, 'phone:5551234567');
  assert.strictEqual(waPhone, 'phone:5551234567'); // WhatsApp E.164 digits collapse to the same key
  assert.strictEqual(email, 'email:foo@example.com');
  assert.strictEqual(meUnknown, null);
  assert.strictEqual(short, null);
});

test('buildContactIndex + resolvePerson: resolves iMessage & WhatsApp handles, unmatched→null', () => {
  const index = job.buildContactIndex(CONTACTS);

  const sarah = job.resolvePerson('+15551234567', index);
  const tommy = job.resolvePerson('15559998888', index);
  const stranger = job.resolvePerson('+15550000000', index);

  assert.deepStrictEqual(sarah, { personId: 'p1', name: 'Sarah Contact' });
  assert.deepStrictEqual(tommy, { personId: 'p2', name: 'Tommy Parent' });
  assert.strictEqual(stranger, null);
});

// ── high-confidence classification ──────────────────────────────────────────────────────────────
test('isHighConfidence: single-provider passes on guards; two-provider needs agreement', () => {
  const oneModel = { models: ['apple-fm'], sources: [{ source: 'imessage' }] };
  const twoModels = { models: ['apple-fm', 'mlx'], sources: [{ source: 'imessage' }] };

  assert.strictEqual(job.isHighConfidence(oneModel, { providerCount: 1 }), true);
  assert.strictEqual(job.isHighConfidence(oneModel, { providerCount: 2 }), false);
  assert.strictEqual(job.isHighConfidence(twoModels, { providerCount: 2 }), true);
});

test('autoApplyEligible: high-confidence iMessage yes; WhatsApp-only always no (M4)', () => {
  const imessage = { models: ['fake'], sources: [{ source: 'imessage' }] };
  const whatsapp = { models: ['fake'], sources: [{ source: 'whatsapp' }] };
  const both = { models: ['fake'], sources: [{ source: 'whatsapp' }, { source: 'imessage' }] };

  assert.strictEqual(job.autoApplyEligible(imessage, { providerCount: 1 }), true);
  assert.strictEqual(job.autoApplyEligible(whatsapp, { providerCount: 1 }), false);
  assert.strictEqual(job.autoApplyEligible(both, { providerCount: 1 }), true); // iMessage-grounded
});

// ── buildTeaser (live progress "subway flip" one-liner) ─────────────────────────────────────────
test('buildTeaser: family leads with the resolved contact name when provided', () => {
  const guarded = { family: [{ name: 'Alex', relationship: 'husband', birthday: null }], birthdays: [] };

  const teaser = job.buildTeaser(guarded, { contactName: 'Sara' });

  assert.strictEqual(teaser.kind, 'family');
  assert.ok(teaser.text.includes('Sara · husband Alex'));
  assert.ok(!teaser.text.includes('\n')); // strictly single-line
});

test('buildTeaser: family falls back to the finding name when no contact name is known', () => {
  const guarded = { family: [{ name: 'Alex', relationship: 'husband', birthday: null }], birthdays: [] };

  const teaser = job.buildTeaser(guarded);

  assert.strictEqual(teaser.kind, 'family');
  assert.ok(teaser.text.includes('Alex · husband'));
  assert.ok(!teaser.text.includes('Sara'));
});

test('buildTeaser: family appends a birthday when present, and prefers family over a bare birthday', () => {
  const guarded = {
    family: [{ name: 'Alex', relationship: 'husband', birthday: 'March 3' }],
    birthdays: [{ person: 'Someone', date: 'July 1' }],
  };

  const teaser = job.buildTeaser(guarded);

  assert.strictEqual(teaser.kind, 'family'); // family preferred over birthday
  assert.ok(teaser.text.includes('Alex · husband · March 3'));
});

test('buildTeaser: a CONFIRMED birthday reads "🎂 <Name>’s birthday · <date>"', () => {
  const guarded = { family: [], birthdays: [{ person: 'Sarah', date: 'March 3' }] };

  const teaser = job.buildTeaser(guarded, { sourceText: "Sarah's birthday is March 3" });

  assert.strictEqual(teaser.kind, 'birthday');
  assert.ok(teaser.text.includes('🎂'));
  assert.ok(teaser.text.includes('Sarah’s birthday · March 3'));
  assert.ok(!teaser.text.includes('\n'));
});

test('buildTeaser: a date-range message is not teased at all, let alone as a birthday (reported bug)', () => {
  const guarded = { family: [], birthdays: [{ person: 'mom', date: 'June 18' }] };
  const sourceText = 'My mom will be coming here around June 18th- July 10th so it works out perfect';

  // A date the words don't call a birthday is no longer staged, so teasing it would announce a review
  // row that never arrives.
  assert.strictEqual(job.buildTeaser(guarded, { sourceText, contactName: 'Kate' }), null);
});

test('buildTeaser: the "December 11th after school" message is not teased', () => {
  const guarded = { family: [], birthdays: [{ person: 'them', date: 'December 11' }] };
  const sourceText = 'Babe December 11th after school - we all go to Vancouver';

  assert.strictEqual(job.buildTeaser(guarded, { sourceText }), null);
});

test('buildTeaser: a CONFIRMED birthday with a pronoun subject uses the no-name birthday phrasing', () => {
  const guarded = { family: [], birthdays: [{ person: 'them', date: 'June 18' }] };

  const teaser = job.buildTeaser(guarded, { sourceText: 'my birthday is June 18' });

  assert.strictEqual(teaser.kind, 'birthday');
  assert.ok(teaser.text.includes('🎂 Birthday · June 18')); // birthday asserted, but no fake name
  assert.ok(!teaser.text.includes('them')); // the pronoun is never surfaced as a name
});

test('buildTeaser: with no source text a date is never teased as an unevidenced birthday', () => {
  const guarded = { family: [], birthdays: [{ person: 'Sarah', date: 'March 3' }] };

  assert.strictEqual(job.buildTeaser(guarded), null);
});

test('buildTeaser: returns null when nothing survived the guard (and for null/garbage input)', () => {
  assert.strictEqual(job.buildTeaser({ family: [], birthdays: [] }), null);
  assert.strictEqual(job.buildTeaser(null), null);
  assert.strictEqual(job.buildTeaser({}), null);
  assert.strictEqual(job.buildTeaser({ family: [{ relationship: 'wife' }], birthdays: [] }), null); // no name
});

test('buildTeaser: only guard-PASSED findings are teased (privacy) — a hallucinated name yields null', () => {
  const guards = require('../lib/assistantGuards');
  // The model claims a name that is NOT in the source text → the name guard drops it → no teaser.
  const rawExtraction = { family: [{ name: 'Mallory', relationship: 'wife', birthday: null }], birthdays: [] };
  const sourceText = 'lunch plans for the weekend';

  const guarded = guards.guardExtraction(rawExtraction, sourceText);
  const teaser = job.buildTeaser(guarded, { contactName: 'Sara' });

  assert.deepStrictEqual(guarded, { family: [], birthdays: [], ownerBirthdays: [] });
  assert.strictEqual(teaser, null);
});

// ── stageAggregate ────────────────────────────────────────────────────────────────────────────────
test('stageAggregate: builds per-contact findings with resolution + confidence flags', () => {
  const aggregated = {
    '+15551234567': {
      family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3', models: ['fake'], sources: [{ id: '1001', source: 'imessage', snippet: 's' }] }],
      // The evidence has to SAY birthday: a bare date mention is no longer staged at all.
      birthdays: [{ person: 'Sarah', date: 'March 3', md: '3-3', models: ['fake'], sources: [{ id: '1001', source: 'imessage', snippet: 'Sarah’s birthday is March 3' }] }],
    },
  };
  const index = job.buildContactIndex(CONTACTS);

  const staged = job.stageAggregate(aggregated, index, { providerCount: 1 });

  assert.strictEqual(staged.length, 1);
  const contact = staged[0];
  assert.strictEqual(contact.matched, true);
  assert.strictEqual(contact.personId, 'p1');
  assert.strictEqual(contact.findings.length, 2);
  const family = contact.findings.find((f) => f.kind === 'family');
  const birthday = contact.findings.find((f) => f.kind === 'birthday');
  assert.strictEqual(family.highConfidence, true);
  assert.strictEqual(family.defaultAccept, true);
  assert.strictEqual(birthday.md, '3-3');
});

// ── owner (self) card resolution ────────────────────────────────────────────────────────────────
test('stageAggregate: the me/unknown sentinel stages as the owner ("You") with isOwner, not a raw handle', () => {
  const aggregated = {
    'me/unknown': {
      family: [{ name: 'Mom', relationship: 'mother', models: ['fake'], sources: [{ id: '1', source: 'imessage', snippet: 's' }] }],
      birthdays: [],
    },
  };
  const index = job.buildContactIndex(CONTACTS);

  // No self-contact people row matches here, but the user HAS a profile (a display name), so the owner
  // links to the synthetic self/"You" person (a stable id → never "create as new") under their real name.
  const staged = job.stageAggregate(aggregated, index, { providerCount: 1, owner: { displayName: 'Ryan Holmes', handles: [] } });

  assert.strictEqual(staged.length, 1);
  const contact = staged[0];
  assert.strictEqual(contact.isOwner, true);
  assert.strictEqual(contact.personName, 'Ryan Holmes');
  assert.strictEqual(contact.personId, job.SELF_PROFILE_PERSON_ID);
  assert.strictEqual(contact.matched, true);
  assert.strictEqual(contact.photoUri, null);
});

test('stageAggregate: the me/unknown sentinel falls back to "You" when the owner has no profile at all', () => {
  const aggregated = {
    'me/unknown': { family: [{ name: 'Mom', relationship: 'mother', models: ['fake'], sources: [] }], birthdays: [] },
  };
  const index = job.buildContactIndex(CONTACTS);

  // A truly blank owner (no display name, no handles, no photo) has no profile to link to: stay unlinked
  // (personId null) — the pre-existing safety net — but still LABEL the card "You" (renamed from "Me").
  const staged = job.stageAggregate(aggregated, index, { providerCount: 1, owner: { displayName: '', handles: [] } });

  assert.strictEqual(staged[0].isOwner, true);
  assert.strictEqual(staged[0].personName, 'You');
  assert.strictEqual(staged[0].personId, null);
  assert.strictEqual(staged[0].matched, false);
});

test('stageAggregate: an owner with only a synthetic profile (no self-contact row) resolves to name + avatar + self id', () => {
  const aggregated = {
    // A note-to-self whose counterparty normalizes to the owner's own phone — but there is NO people row
    // for that handle (the user's profile is synthetic, stored in settings, not the contacts table).
    '5550000000': {
      family: [{ name: 'Dad', relationship: 'father', models: ['fake'], sources: [{ id: '1', source: 'imessage', snippet: 's' }] }],
      birthdays: [],
    },
  };
  const index = job.buildContactIndex(CONTACTS); // does NOT contain the owner

  const staged = job.stageAggregate(aggregated, index, {
    providerCount: 1,
    owner: {
      displayName: 'Ryan Holmes',
      handles: ['+1 (555) 000-0000'],
      photoUri: 'data:image/png;base64,PROFILE',
      selfPersonId: job.SELF_PROFILE_PERSON_ID,
    },
  });

  const contact = staged[0];
  assert.strictEqual(contact.isOwner, true);
  assert.strictEqual(contact.matched, true);
  assert.strictEqual(contact.personId, job.SELF_PROFILE_PERSON_ID);
  assert.strictEqual(contact.personName, 'Ryan Holmes');
  assert.strictEqual(contact.photoUri, 'data:image/png;base64,PROFILE');
});

test('stageAggregate: an owned handle resolves the owner to their self-contact (personId + photo)', () => {
  const contacts = [
    { personId: 'self', name: 'Ryan Holmes', values: ['+1 (555) 000-0000'], photoUri: 'data:image/png;base64,AAAA' },
    ...CONTACTS,
  ];
  const index = job.buildContactIndex(contacts);
  const aggregated = {
    // The candidate's counterparty is the owner's OWN phone (a note-to-self), not the sentinel.
    '5550000000': { family: [{ name: 'Dad', relationship: 'father', models: ['fake'], sources: [{ id: '1', source: 'imessage', snippet: 's' }] }], birthdays: [] },
  };

  const staged = job.stageAggregate(aggregated, index, {
    providerCount: 1,
    owner: { displayName: 'Ryan Holmes', handles: ['+1 (555) 000-0000'] },
  });

  const contact = staged[0];
  assert.strictEqual(contact.isOwner, true);
  assert.strictEqual(contact.matched, true);
  assert.strictEqual(contact.personId, 'self');
  assert.strictEqual(contact.personName, 'Ryan Holmes');
  assert.strictEqual(contact.photoUri, 'data:image/png;base64,AAAA');
});

test('stageAggregate: a normal contact is unaffected by owner resolution', () => {
  const aggregated = {
    '+15551234567': { family: [{ name: 'Sarah', relationship: 'wife', models: ['fake'], sources: [{ id: '1', source: 'imessage', snippet: 's' }] }], birthdays: [] },
  };
  const index = job.buildContactIndex(CONTACTS);

  const staged = job.stageAggregate(aggregated, index, {
    providerCount: 1,
    owner: { displayName: 'Ryan Holmes', handles: ['+1 (555) 999-0000'] },
  });

  const contact = staged[0];
  assert.strictEqual(contact.isOwner, undefined);
  assert.strictEqual(contact.matched, true);
  assert.strictEqual(contact.personId, 'p1');
  assert.strictEqual(contact.personName, 'Sarah Contact');
});

test('handleIsOwner: matches the sentinel and normalized owned handles, not others', () => {
  const ownerKeys = new Set(['phone:5550000000', 'email:me@example.com']);

  assert.strictEqual(job.handleIsOwner('me/unknown', ownerKeys), true);
  assert.strictEqual(job.handleIsOwner('+1 (555) 000-0000', ownerKeys), true);
  assert.strictEqual(job.handleIsOwner('me@example.com', ownerKeys), true);
  assert.strictEqual(job.handleIsOwner('+15551234567', ownerKeys), false);
  assert.strictEqual(job.handleIsOwner(null, ownerKeys), false);
});

test('resolveOwnerProfile: a matched self-contact people row wins (real personId + stored photo)', () => {
  const index = job.buildContactIndex([
    { personId: 'self', name: 'Ryan Holmes', values: ['+1 (555) 000-0000'], photoUri: 'data:image/png;base64,SELF' },
  ]);

  const profile = job.resolveOwnerProfile(
    { displayName: 'Ryan Holmes', handles: ['+1 (555) 000-0000'], photoUri: 'data:image/png;base64,PROFILE', selfPersonId: job.SELF_PROFILE_PERSON_ID },
    index,
  );

  assert.strictEqual(profile.personId, 'self');
  assert.strictEqual(profile.name, 'Ryan Holmes');
  assert.strictEqual(profile.photoUri, 'data:image/png;base64,SELF');
  assert.strictEqual(profile.matched, true);
});

test('resolveOwnerProfile: a synthetic-only profile links to the self id with the profile name + avatar', () => {
  const index = job.buildContactIndex(CONTACTS); // no self-contact row

  const profile = job.resolveOwnerProfile(
    { displayName: 'Ryan Holmes', handles: ['+1 (555) 000-0000'], photoUri: 'data:image/png;base64,PROFILE', selfPersonId: job.SELF_PROFILE_PERSON_ID },
    index,
  );

  assert.strictEqual(profile.personId, job.SELF_PROFILE_PERSON_ID);
  assert.strictEqual(profile.name, 'Ryan Holmes');
  assert.strictEqual(profile.photoUri, 'data:image/png;base64,PROFILE');
  assert.strictEqual(profile.matched, true);
});

test('resolveOwnerProfile: defaults the self id + label to "You" when a profile exists but omits both', () => {
  const index = job.buildContactIndex(CONTACTS);

  // A profile with only a display name (no explicit selfPersonId / photo) still links to the reserved
  // self id and never blanks the label.
  const profile = job.resolveOwnerProfile({ displayName: '', handles: ['+1 (555) 000-0000'] }, index);

  assert.strictEqual(profile.personId, job.SELF_PROFILE_PERSON_ID);
  assert.strictEqual(profile.name, 'You');
  assert.strictEqual(profile.photoUri, null);
  assert.strictEqual(profile.matched, true);
});

test('resolveOwnerProfile: the DESIGNATED self person outranks a self-contact handle match', () => {
  // The user picked their own card in Settings ▸ Profile (settings.user_self_person_id, validated by
  // main.js to be a real visible row). That is the owner's own statement of which row is them, so it
  // wins over a handle that happens to match some other row.
  const index = job.buildContactIndex([
    { personId: 'handle_match', name: 'Ryan Holmes', values: ['+1 (555) 000-0000'], photoUri: 'data:image/png;base64,SELF' },
  ]);

  const profile = job.resolveOwnerProfile(
    { displayName: 'Ryan Holmes', handles: ['+1 (555) 000-0000'], selfPersonId: 'contact_REAL' },
    index,
  );

  assert.strictEqual(profile.personId, 'contact_REAL');
  assert.strictEqual(profile.matched, true);
  // The name/avatar still come from the matched contact — only the WRITE TARGET is the designated row.
  assert.strictEqual(profile.photoUri, 'data:image/png;base64,SELF');
});

test('resolveOwnerProfile: an unknown owner (no profile) stays unlinked and labels "You"', () => {
  const index = job.buildContactIndex(CONTACTS);

  const profile = job.resolveOwnerProfile({ displayName: '', handles: [] }, index);

  assert.strictEqual(profile.personId, null);
  assert.strictEqual(profile.name, 'You');
  assert.strictEqual(profile.matched, false);
});

test('reresolveOwnerContacts: upgrades a STALE owner card (bare me/unknown) to the current profile', () => {
  // A checkpoint written before owner resolution existed: the owner card is a bare `me/unknown` handle
  // with no name / personId / photo / isOwner — exactly what a pre-fix scan persisted.
  const stale = [
    { handle: 'me/unknown', personId: null, personName: null, photoUri: undefined, matched: false, findings: [{ id: 'f1', kind: 'family', name: 'Dad', relationship: 'father' }] },
    { handle: '+15551234567', personId: 'p1', personName: 'Sarah Contact', matched: true, findings: [{ id: 'f2', kind: 'family', name: 'Kid', relationship: 'son' }] },
  ];
  const index = job.buildContactIndex(CONTACTS);

  const upgraded = job.reresolveOwnerContacts(stale, index, {
    displayName: 'Ryan Holmes',
    handles: ['+1 (604) 785-2476', 'ryanh@loi.vc'],
    photoUri: 'data:image/jpeg;base64,PROFILE',
    selfPersonId: job.SELF_PROFILE_PERSON_ID,
  });

  const owner = upgraded[0];
  assert.strictEqual(owner.isOwner, true);
  assert.strictEqual(owner.personId, job.SELF_PROFILE_PERSON_ID);
  assert.strictEqual(owner.personName, 'Ryan Holmes');
  assert.strictEqual(owner.photoUri, 'data:image/jpeg;base64,PROFILE');
  assert.strictEqual(owner.matched, true);
  assert.deepStrictEqual(owner.findings, stale[0].findings, 'findings are preserved untouched');
  // A non-owner contact is left exactly as-is.
  assert.deepStrictEqual(upgraded[1], stale[1]);
});

test('reresolveOwnerContacts: no owner + no profile are no-ops (returns the list unchanged)', () => {
  const contacts = [{ handle: '+15551234567', personId: 'p1', personName: 'Sarah Contact', matched: true, findings: [] }];
  const index = job.buildContactIndex(CONTACTS);

  const noProfile = job.reresolveOwnerContacts(contacts, index, null);
  const noOwner = job.reresolveOwnerContacts(contacts, index, { displayName: 'Ryan', handles: [] });

  assert.strictEqual(noProfile, contacts, 'null owner short-circuits to the same array');
  assert.deepStrictEqual(noOwner, contacts, 'a list with no owner card is unchanged');
});

test('planApply: an owner card (self id, not create-as-new) fills the existing self person — never a create', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Dad', relationship: 'father' }],
  ]);
  // The owner card carries the resolved self personId and is NOT flagged create-as-new (the renderer
  // never offers it for the owner), so apply must stay on the fill-existing path.
  const payload = {
    contacts: [{ handle: '5550000000', personId: job.SELF_PROFILE_PERSON_ID, createAsNew: false, acceptedFindingIds: ['f-fam'] }],
  };

  const { intents } = job.planApply(findingById, payload);

  assert.ok(!intents.some((i) => i.op === 'create'), 'no create intent for the owner self card');
  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.ok(rel, 'family → addRelationships against the existing self person');
  assert.strictEqual(rel.input.id, job.SELF_PROFILE_PERSON_ID);
});

// ── the relative's name: corrections, and role words posing as names ────────────────────────────
// Reported: "kiddo · Child" on a contact's card, from "I just can't talk about till after the kiddo is
// born". The relationship is real; "kiddo" is not a name. The finding survives so the reviewer can
// supply the name, but nothing may write the role word.
test('makeFinding: a role-word name is flagged and can never be applied unattended', () => {
  const slot = {
    name: 'kiddo',
    relationship: 'child',
    namePlaceholder: true,
    models: ['fake', 'other'],
    sources: [{ id: '1001', source: 'imessage', text: 'I just can’t talk about till after the kiddo is born ha!' }],
  };

  const finding = job.makeFinding('family', '+15557770000', slot, 2);

  assert.strictEqual(finding.namePlaceholder, true);
  assert.strictEqual(finding.autoEligible, false, 'there is nothing to write until a human names it');
  assert.strictEqual(finding.defaultAccept, false);
});

test('makeFinding: a real named relative carries no placeholder flag', () => {
  const slot = {
    name: 'Sarah',
    relationship: 'daughter',
    models: ['fake'],
    sources: [{ id: '1001', source: 'imessage', text: 'my daughter Sarah' }],
  };

  const finding = job.makeFinding('family', '+15551234567', slot, 1);

  assert.strictEqual(finding.namePlaceholder, undefined);
});

test('planApply: a reviewer-corrected name is what gets written', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Alexx', relationship: 'sister' }],
  ]);
  const payload = {
    contacts: [{
      handle: 'h', personId: 'p1', acceptedFindingIds: ['f-fam'], nameOverrides: { 'f-fam': 'Alex' },
    }],
  };

  const { intents, invalid } = job.planApply(findingById, payload);

  assert.strictEqual(invalid.length, 0);
  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.strictEqual(rel.input.relationships[0].name, 'Alex');
  assert.strictEqual(rel.input.relationships[0].relationship, 'sister', 'the untouched half is unchanged');
});

test('planApply: with no override the model\'s own name is written, exactly as before', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Alex', relationship: 'sister' }],
  ]);

  const { intents } = job.planApply(findingById, {
    contacts: [{ handle: 'h', personId: 'p1', acceptedFindingIds: ['f-fam'] }],
  });

  assert.strictEqual(intents.find((i) => i.op === 'addRelationships').input.relationships[0].name, 'Alex');
});

test('planApply: refuses to record a relative whose name is a role word', () => {
  const findingById = new Map([
    ['f-kiddo', { id: 'f-kiddo', kind: 'family', name: 'kiddo', relationship: 'child', namePlaceholder: true }],
    ['f-alex', { id: 'f-alex', kind: 'family', name: 'Alex', relationship: 'sister' }],
  ]);

  // No name supplied for the placeholder row — the card disables Accept, and this is the backstop.
  const missing = job.planApply(findingById, {
    contacts: [{ handle: 'h', personId: 'p1', acceptedFindingIds: ['f-kiddo'] }],
  });
  assert.deepStrictEqual(missing.intents, []);
  assert.strictEqual(missing.invalid[0].findingId, 'f-kiddo');
  assert.match(missing.invalid[0].reason, /real name is required/);

  // A role word typed in as the override is refused too — on ANY family row, flagged or not.
  const roleWord = job.planApply(findingById, {
    contacts: [{ handle: 'h', personId: 'p1', acceptedFindingIds: ['f-alex'], nameOverrides: { 'f-alex': 'baby' } }],
  });
  assert.deepStrictEqual(roleWord.intents, []);
  assert.match(roleWord.invalid[0].reason, /real name is required/);

  // …and a real name goes through.
  const named = job.planApply(findingById, {
    contacts: [{ handle: 'h', personId: 'p1', acceptedFindingIds: ['f-kiddo'], nameOverrides: { 'f-kiddo': 'Emma' } }],
  });
  assert.strictEqual(named.invalid.length, 0);
  assert.strictEqual(named.intents.find((i) => i.op === 'addRelationships').input.relationships[0].name, 'Emma');
});

// ── an edited accept must not be re-offered on the next scan ────────────────────────────────────
// Correcting a MISSPELLED name and accepting writes the corrected relative, but changes NOTHING about
// extraction. These pin the three facts the renderer's post-accept suppression rests on: the same
// suggestion really does come back, storing the MODEL's original signature really does stop it, and a
// genuinely different relative named later really does still get through.
//
// The original case here was "kiddo" hand-named to "Theo". Staging now REFUSES a placeholder name
// outright, so that row never reaches a reviewer to be corrected (pinned below). What survives is the
// case that still exists: a real name the model got wrong. Relationship-family equivalence can't catch
// it either — "Sara" and the stored "Sarah" are different names — so the rejection is still load-bearing.
const REPEAT_TEXT = 'my daughter Sara starts kindergarten in the fall!';
const REPEAT_HANDLE = '+15557770000';
const rejections = require('../lib/assistantRejections');

/** One full scan of the same message(s), through the real aggregate → stage → reject-filter path. */
function scanFamily(records, rejected) {
  const guards = require('../lib/assistantGuards');
  const index = job.buildContactIndex([{ personId: 'p-jon', name: 'Jon Cartwright', values: [REPEAT_HANDLE] }]);
  const aggregated = guards.aggregate(records, { resolveName: () => 'Jon Cartwright' });
  return job.filterRejectedContacts(job.stageAggregate(aggregated, index, { providerCount: 1 }), rejected);
}

const saraRecord = {
  candidate: { id: '9001', source: 'imessage', handle: REPEAT_HANDLE, date: '2024-02-14', is_from_me: 0, text: REPEAT_TEXT },
  model: 'fake',
  ok: true,
  extraction: { family: [{ name: 'Sara', relationship: 'daughter' }], birthdays: [] },
};

test('a corrected-and-accepted suggestion is re-offered verbatim by the next scan', () => {
  const first = scanFamily([saraRecord], new Set());
  const finding = first[0].findings[0];

  // The reviewer fixes the spelling and accepts; the corrected relative is written.
  const { intents, invalid } = job.planApply(new Map([[finding.id, finding]]), {
    contacts: [{
      handle: REPEAT_HANDLE, personId: 'p-jon', acceptedFindingIds: [finding.id],
      nameOverrides: { [finding.id]: 'Sarah' },
    }],
  });
  assert.strictEqual(invalid.length, 0);
  assert.strictEqual(intents.find((i) => i.op === 'addRelationships').input.relationships[0].name, 'Sarah');

  // A scan starts from an empty staged list, and staging's dedupe against the card compares NAMES — so
  // the stored "Sarah" does not answer for the model's "Sara". Without a rejection it comes straight
  // back, asking for a correction the reviewer already made.
  const second = scanFamily([saraRecord], new Set());
  assert.strictEqual(second[0].findings.length, 1);
  assert.strictEqual(second[0].findings[0].name, 'Sara');
  assert.strictEqual(second[0].findings[0].id, finding.id, 'deterministic ids collide with nothing');
});

test('the MODEL\'s original signature is what stops the repeat', () => {
  const first = scanFamily([saraRecord], new Set());
  // Exactly the payload the renderer sends after an edited accept: the identity + phrasing main
  // stamped on the finding, which is the model's "Sara · daughter", NOT the reviewer's "Sarah".
  const fields = rejections.findingRejectionFields(first[0], first[0].findings[0]);
  assert.strictEqual(fields.subjectName, 'Sara');
  assert.strictEqual(fields.relationship, 'daughter');

  const rejected = new Set([rejections.rejectionSignature(fields)]);

  assert.deepStrictEqual(scanFamily([saraRecord], rejected), [], 'the row is gone for good');
});

test('a genuinely different relative, named in a later message, still surfaces', () => {
  const fields = rejections.findingRejectionFields(
    scanFamily([saraRecord], new Set())[0],
    scanFamily([saraRecord], new Set())[0].findings[0],
  );
  const rejected = new Set([rejections.rejectionSignature(fields)]);
  const laterRecord = {
    candidate: { id: '9002', source: 'imessage', handle: REPEAT_HANDLE, date: '2025-09-01', is_from_me: 0, text: 'my daughter Mia started school this week' },
    model: 'fake',
    ok: true,
    extraction: { family: [{ name: 'Mia', relationship: 'daughter' }], birthdays: [] },
  };

  const contacts = scanFamily([saraRecord, laterRecord], rejected);

  // Different subject, different signature — the suppression is narrow, not a mute on the contact.
  assert.deepStrictEqual(
    contacts[0].findings.map((f) => `${f.name} · ${f.relationship}`),
    ['Mia · daughter'],
  );
});

// ── a "name" that names NOBODY produces no row at all ───────────────────────────────────────────
// A family finding whose name is made of kinship words asks the reviewer to type a third party's name
// out of their own head, on the strength of a message that only establishes the person HAS a mother.
// Nothing to recognise, nothing to review — so staging refuses to emit it. This is the one
// implementation: a rehydrate's re-derivation replays through stageAggregate too.
const staged1 = (text, family) => scanFamily([{
  candidate: { id: '8001', source: 'imessage', handle: REPEAT_HANDLE, date: '2025-01-05', is_from_me: 0, text },
  model: 'fake',
  ok: true,
  extraction: { family: [family], birthdays: [] },
}], new Set());

for (const [label, text, family] of [
  ['the name IS the relationship', 'for what it\'s worth, my mom is pro data centre.', { name: 'mom', relationship: 'mom' }],
  ['the same, for a sibling', 'Things are ok. I haven\'t had a lot of contact with my brother.', { name: 'brother', relationship: 'brother' }],
  ['a plural, which is not one nameable person', 'our kids are finally back in school', { name: 'our kids', relationship: 'children' }],
  ['a compound kinship phrase', 'my mother in law is visiting next week', { name: 'mother in law', relationship: 'mom' }],
  // Parse garbage: "creation" is noise bolted onto a kinship word, so the kinship word is the only
  // real content and the row still names nobody. A naive "every token is kinship" test would keep it.
  ['a parse artefact around a kinship word', 'We petitioned mother creation for guidance, and my mom agreed.', { name: 'mother creation', relationship: 'mom' }],
]) {
  test(`staging emits nothing when ${label}`, () => {
    assert.deepStrictEqual(staged1(text, family), [], 'no row, and therefore no card');
  });
}

// ── …but a stand-in that DOES point at one person is kept, and still asks for the name ──────────
// These are rows the reviewer can act on: they may not have typed a name, but "skies" and "kiddo"
// pick out somebody specific, so naming them is recognition rather than invention. Pinned so a later
// change can't quietly widen the drop back out over them.
for (const [label, text, family, expected] of [
  ['a lowercase stand-in for a specific person', 'Wish I had my wife skies here', { name: 'skies', relationship: 'wife' }, 'skies · wife'],
  ['initials', 'My dad jj said he would drive us to the airport.', { name: 'jj', relationship: 'dad' }, 'jj · dad'],
  ['a diminutive used instead of a name', 'I just can’t talk about till after the kiddo is born ha!', { name: 'kiddo', relationship: 'child' }, 'kiddo · child'],
]) {
  test(`staging KEEPS ${label}, flagged for a name`, () => {
    const contacts = staged1(text, family);

    assert.strictEqual(contacts.length, 1, `${expected} should still have a card`);
    assert.deepStrictEqual(contacts[0].findings.map((f) => `${f.name} · ${f.relationship}`), [expected]);
    // The row is honest about what it lacks: the review card shows the empty field, the dashed border
    // and "Needs a name", and Accept stays disabled until one is supplied.
    assert.strictEqual(contacts[0].findings[0].namePlaceholder, true);
    assert.strictEqual(contacts[0].findings[0].autoEligible, false, 'never applied unattended');
  });
}

// The regression that matters most: the rule keys on the NAME having a referent, never on the
// relationship being a parent/sibling. Same sentence, same relationship, one real name in it.
test('staging still surfaces the same shape of sentence when it actually names someone', () => {
  const contacts = staged1(
    'for what it\'s worth, my mom Susan is pro data centre.',
    { name: 'Susan', relationship: 'mom' },
  );

  assert.deepStrictEqual(
    contacts[0].findings.map((f) => `${f.name} · ${f.relationship}`),
    ['Susan · mom'],
  );
  assert.ok(!contacts[0].findings[0].namePlaceholder);
});

// ── makeFinding: birthday-vs-date-in-text classification ────────────────────────────────────────
test('makeFinding: a date backed by explicit birthday language IS a confirmed birthday', () => {
  const slot = {
    person: 'Sarah',
    date: 'March 3',
    md: '3-3',
    models: ['fake'],
    sources: [{ id: '1001', source: 'imessage', text: "my wife Sarah's birthday is March 3" }],
  };

  const finding = job.makeFinding('birthday', '+15551234567', slot, 1);

  assert.strictEqual(finding.birthdayConfirmed, true);
  assert.strictEqual(finding.subjectName, 'Sarah');
  assert.strictEqual(finding.defaultAccept, true);
  assert.strictEqual(finding.autoEligible, true);
});

test('makeFinding: a bare date the message mentions is NOT a birthday (the reported bug)', () => {
  const slot = {
    person: 'mom',
    date: 'June 18',
    md: '6-18',
    models: ['fake'],
    sources: [{ id: '1001', source: 'imessage', text: 'My mom will be coming here around June 18th- July 10th so it works out perfect' }],
  };

  const finding = job.makeFinding('birthday', '+15551234567', slot, 1);

  assert.strictEqual(finding.birthdayConfirmed, false);
  assert.strictEqual(finding.subjectName, null); // "mom" is a kinship role, not a real name
  assert.strictEqual(finding.defaultAccept, false); // never pre-accept an unevidenced birthday
  assert.strictEqual(finding.autoEligible, false); // and never auto-apply it
});

test('makeFinding: a pronoun subject is dropped even when the birthday is confirmed', () => {
  const slot = {
    person: 'them',
    date: 'June 18',
    md: '6-18',
    models: ['fake'],
    sources: [{ id: '1001', source: 'imessage', text: 'my birthday is June 18' }],
  };

  const finding = job.makeFinding('birthday', '+15551234567', slot, 1);

  assert.strictEqual(finding.birthdayConfirmed, true);
  assert.strictEqual(finding.subjectName, null); // "them" is a pronoun → no confident name
  assert.strictEqual(finding.person, 'them'); // raw person preserved (reject signature stays stable)
});

// ── birthday subject rejection + owner-card birthdays ───────────────────────────────────────────
// The two messages VERBATIM from the user's own scan that produced "Jeff's birthday · December 30"
// and "Matt's birthday · December 30" with the subjects "cheater" and "Ryan".
const OUTBOUND_CHEATER_BIRTHDAY = 'It was actually my cheater birthday. My real birthday is December 30, '
  + 'but that’s an impossible time to get people together. You were missed!';
const OUTBOUND_BANGER_BIRTHDAY = 'Hey Matt. It was a banger, I’m still recovering, ha ha. You know this was '
  + 'a cheater birthday for me because it’s when everybody can make it. My actual birthday is December 30 '
  + 'which is a terrible time. We’re gonna be in Baja until February but let’s catch up when I’m back.';
const OWNER_IDENTITY = { displayName: 'Ryan Holmes', handles: ['+14155550199'], selfPersonId: 'self-person-1' };

test('makeFinding: a common noun lifted out of the message is never surfaced as the subject', () => {
  const slot = {
    person: 'cheater',
    date: 'December 30',
    md: '12-30',
    models: ['fake'],
    sources: [{ id: '1001', source: 'imessage', text: OUTBOUND_CHEATER_BIRTHDAY }],
  };

  const finding = job.makeFinding('birthday', '+12145364007', slot, 1, { owner: OWNER_IDENTITY });

  assert.strictEqual(finding.birthdayConfirmed, true, 'the words do say "birthday"');
  assert.strictEqual(finding.subjectName, null, '"cheater" is not a name');
  assert.strictEqual(finding.person, 'cheater', 'the raw word is preserved for a stable reject signature');
});

test('makeFinding: the owner\'s own name is not a third-party subject', () => {
  const slot = {
    person: 'Ryan',
    date: 'December 30',
    md: '12-30',
    models: ['fake'],
    sources: [{ id: '1002', source: 'imessage', text: OUTBOUND_BANGER_BIRTHDAY }],
  };

  const finding = job.makeFinding('birthday', '+16047265908', slot, 1, { owner: OWNER_IDENTITY });

  assert.strictEqual(finding.subjectName, null);
});

test('makeFinding: an owner-card birthday is flagged, confirmed, and has no subject name', () => {
  const slot = {
    person: '',
    date: 'December 30',
    md: '12-30',
    ownerBirthday: true,
    models: ['fake'],
    sources: [{ id: '1001', source: 'imessage', text: OUTBOUND_CHEATER_BIRTHDAY }],
  };

  const finding = job.makeFinding('birthday', 'me/unknown', slot, 1, { owner: OWNER_IDENTITY });

  assert.strictEqual(finding.ownerBirthday, true);
  assert.strictEqual(finding.birthdayConfirmed, true);
  assert.strictEqual(finding.subjectName, null, 'the subject is the user; the card says so');
  assert.strictEqual(finding.date, 'December 30');
});

test('makeFinding: a family finding never gains the birthday-only owner flag', () => {
  const slot = { name: 'Sarah', relationship: 'wife', ownerBirthday: true, models: ['fake'], sources: [] };

  const finding = job.makeFinding('family', '+15551234567', slot, 1, { owner: OWNER_IDENTITY });

  assert.strictEqual(finding.ownerBirthday, undefined);
});

test('buildTeaser: a birthday attributed to the USER is teased as theirs', () => {
  const guards = require('../lib/assistantGuards');
  const guarded = guards.guardExtraction(
    { birthdays: [{ person: 'cheater', date: 'December 30' }] },
    OUTBOUND_CHEATER_BIRTHDAY,
    { isFromMe: 1, contactName: 'Jeff Rosenthal', owner: OWNER_IDENTITY },
  );

  const teaser = job.buildTeaser(guarded, { contactName: 'Jeff Rosenthal', sourceText: OUTBOUND_CHEATER_BIRTHDAY });

  assert.deepStrictEqual(teaser, { text: '🎂 Your birthday · December 30', kind: 'birthday' });
});

test('stageAggregate: an owner birthday stages onto the You card at the REAL self person', () => {
  const aggregated = {
    'me/unknown': {
      family: [],
      birthdays: [{
        person: '',
        date: 'December 30',
        ownerBirthday: true,
        models: ['fake'],
        sources: [{ id: '1001', source: 'imessage', text: OUTBOUND_CHEATER_BIRTHDAY }],
      }],
    },
  };

  const staged = job.stageAggregate(aggregated, job.buildContactIndex(CONTACTS), {
    providerCount: 1,
    owner: OWNER_IDENTITY,
  });

  assert.strictEqual(staged.length, 1);
  assert.strictEqual(staged[0].isOwner, true);
  assert.strictEqual(staged[0].personId, 'self-person-1', 'the designated self row, never the synthetic id');
  assert.strictEqual(staged[0].findings[0].ownerBirthday, true);
  assert.strictEqual(staged[0].findings[0].birthdayConfirmed, true);
});

// ── restageBirthdays (checkpoint re-derivation) ─────────────────────────────────────────────────
/** A staged contact holding one birthday finding in the PRE-FIX shape (no birthdayConfirmed/subjectName). */
function staleBirthdayContact(handle, personId, personName, person, date, text, isFromMe) {
  return {
    handle,
    personId,
    personName,
    matched: true,
    findings: [{
      kind: 'birthday',
      models: ['apple-fm'],
      sources: [{ id: `${handle}-1`, source: 'imessage', date: '2024-10-25', is_from_me: isFromMe, snippet: text, text }],
      sourceKinds: ['imessage'],
      bothModelsAgreed: false,
      id: `${handle}::birthday::${person.toLowerCase()}|12-30`,
      person,
      date,
      md: '12-30',
      highConfidence: true,
      autoEligible: true,
      defaultAccept: true,
    }],
  };
}

test('restageBirthdays: a checkpoint written before birthdayConfirmed existed gains it on replay', () => {
  const stale = [staleBirthdayContact('+15551234567', 'p1', 'Sarah Contact', 'Sarah', 'March 3', "Sarah's birthday is March 3", 0)];
  stale[0].findings[0].md = '3-3';
  stale[0].findings[0].id = '+15551234567::birthday::sarah|3-3';
  assert.strictEqual('birthdayConfirmed' in stale[0].findings[0], false, 'the stale shape has no such field');

  const restaged = job.restageBirthdays(stale, {
    index: job.buildContactIndex(CONTACTS),
    owner: OWNER_IDENTITY,
  });

  const finding = restaged[0].findings[0];
  assert.strictEqual(finding.birthdayConfirmed, true, 'not undefined, and not defaulted to false');
  assert.strictEqual(finding.subjectName, 'Sarah');
});

test('restageBirthdays: the two live December 30 findings move to the You card and merge', () => {
  const stale = [
    staleBirthdayContact('+12145364007', 'p-jeff', 'Jeff Rosenthal', 'cheater', 'December 30', OUTBOUND_CHEATER_BIRTHDAY, 1),
    staleBirthdayContact('+16047265908', 'p-matt', 'Matt Switzer', 'Ryan', 'December 30', OUTBOUND_BANGER_BIRTHDAY, 1),
  ];

  const restaged = job.restageBirthdays(stale, { index: null, owner: OWNER_IDENTITY });

  assert.deepStrictEqual(restaged.map((c) => c.handle), ['me/unknown'], 'neither friend keeps a birthday');
  const owner = restaged[0];
  assert.strictEqual(owner.isOwner, true);
  assert.strictEqual(owner.personId, 'self-person-1');
  assert.strictEqual(owner.findings.length, 1, 'both messages fold into one finding');
  assert.strictEqual(owner.findings[0].ownerBirthday, true);
  assert.strictEqual(owner.findings[0].birthdayConfirmed, true);
  assert.strictEqual(owner.findings[0].date, 'December 30');
  assert.strictEqual(owner.findings[0].sources.length, 2, 'both messages are kept as evidence');
});

test('restageBirthdays: family findings and already-applied birthdays are left exactly as they were', () => {
  const applied = staleBirthdayContact('+12145364007', 'p-jeff', 'Jeff Rosenthal', 'cheater', 'December 30', OUTBOUND_CHEATER_BIRTHDAY, 1);
  applied.findings[0].applyResult = { status: 'applied' };
  const family = { id: 'fam-1', kind: 'family', name: 'Sarah', relationship: 'wife', models: ['apple-fm'], sources: [] };
  applied.findings.push(family);

  const restaged = job.restageBirthdays([applied], { index: null, owner: OWNER_IDENTITY });

  assert.strictEqual(restaged.length, 1, 'nothing moved to the You card');
  assert.strictEqual(restaged[0].handle, '+12145364007');
  assert.deepStrictEqual(restaged[0].findings.map((f) => f.id), [applied.findings[0].id, 'fam-1']);
  assert.deepStrictEqual(restaged[0].findings[1], family, 'the family finding is untouched');
});

test('restageBirthdays: no birthday findings at all is a no-op that returns the same array', () => {
  const contacts = [{ handle: '+15551234567', personId: 'p1', personName: 'Sarah', matched: true, findings: [{ id: 'f', kind: 'family', name: 'Sarah', relationship: 'wife', models: [], sources: [] }] }];

  assert.strictEqual(job.restageBirthdays(contacts, { owner: OWNER_IDENTITY }), contacts);
  assert.deepStrictEqual(job.restageBirthdays([], {}), []);
});

// ── restageFindings: family rows replay too ─────────────────────────────────────────────────────
// The user's nine-day-old checkpoint predates BOTH the placeholder rule and the self-reference guard,
// so its family rows carry neither: "mom" is offered as if it were a name with Accept enabled, and
// "Uncle Rick · uncle" sits on Rick Holmes's own card. Replaying the persisted evidence through
// today's guards is what reaches an existing queue without asking the user to re-scan.
/** A staged FAMILY finding in the pre-fix shape (no namePlaceholder field at all). */
function staleFamilyContact(handle, personId, personName, name, relationship, text) {
  return {
    handle,
    personId,
    personName,
    matched: true,
    findings: [{
      kind: 'family',
      models: ['apple-fm'],
      sources: [{ id: `${handle}-1`, source: 'imessage', date: '2025-07-01', is_from_me: 0, snippet: text, text }],
      sourceKinds: ['imessage'],
      bothModelsAgreed: false,
      id: `${handle}::family::${name.toLowerCase()}|${relationship}`,
      name,
      relationship,
      birthday: null,
      highConfidence: true,
      autoEligible: true,
      defaultAccept: true,
    }],
  };
}

test('restageFindings: a row naming nobody is DROPPED from an old checkpoint', () => {
  const stale = [staleFamilyContact('+15551110000', 'p-joel', 'Joel Hansen', 'mom', 'mom', 'for what it\'s worth, my mom is pro data centre.')];
  assert.strictEqual('namePlaceholder' in stale[0].findings[0], false, 'the stale shape has no such field');

  const restaged = job.restageFindings(stale, { index: null, owner: OWNER_IDENTITY });

  assert.deepStrictEqual(restaged, [], 'no row, and the emptied card goes with it');
});

// Same replay, opposite outcome — the two paths share ONE implementation, so a rehydrated queue and a
// fresh scan cannot disagree about which placeholders are worth showing.
test('restageFindings: a stand-in that names someone is KEPT and gains the flag it lacked', () => {
  const stale = [staleFamilyContact('+15552223333', 'p-sharam', 'Sharam Rafaziti', 'skies', 'wife', 'Wish I had my wife skies here')];
  assert.strictEqual('namePlaceholder' in stale[0].findings[0], false);

  const restaged = job.restageFindings(stale, { index: null, owner: OWNER_IDENTITY });

  assert.strictEqual(restaged.length, 1);
  assert.strictEqual(restaged[0].findings[0].name, 'skies');
  assert.strictEqual(restaged[0].findings[0].namePlaceholder, true, 'the replay is what puts the flag on');
});

test('restageFindings: a REAL name in an old checkpoint survives the replay', () => {
  const stale = [staleFamilyContact('+15551110000', 'p-joel', 'Joel Hansen', 'Susan', 'mom', 'for what it\'s worth, my mom Susan is pro data centre.')];

  const restaged = job.restageFindings(stale, { index: null, owner: OWNER_IDENTITY });

  assert.strictEqual(restaged.length, 1);
  assert.deepStrictEqual(
    restaged[0].findings.map((f) => `${f.name} · ${f.relationship}`),
    ['Susan · mom'],
  );
});

// "Uncle Rick" classifies as a real NAME, so the placeholder rule never touches it — it needs the
// self-reference guard specifically, which refuses to make a person their own relative.
test('restageFindings: the self-reference row is dropped by the guard, not by the name rule', () => {
  const stale = [staleFamilyContact('+15552220000', 'p-rick', 'Rick Holmes', 'Uncle Rick', 'uncle', 'Happy birthday! — Uncle Rick')];
  const guards = require('../lib/assistantGuards');
  assert.notStrictEqual(guards.classifyFamilyName('Uncle Rick', 'Happy birthday! — Uncle Rick'), 'placeholder');

  const restaged = job.restageFindings(stale, { index: null, owner: OWNER_IDENTITY });

  assert.ok(!restaged.some((c) => c.findings.some((f) => f.name === 'Uncle Rick')));
});

test('restageFindings: an APPLIED family row is passed through untouched and never replayed', () => {
  const stale = [staleFamilyContact('+15551110000', 'p-joel', 'Joel Hansen', 'mom', 'mom', 'my mom is pro data centre.')];
  stale[0].findings[0].applyResult = { status: 'applied' };
  const before = JSON.parse(JSON.stringify(stale[0].findings[0]));

  const restaged = job.restageFindings(stale, { index: null, owner: OWNER_IDENTITY });

  assert.strictEqual(restaged.length, 1, 'a settled row keeps its card');
  assert.deepStrictEqual(restaged[0].findings[0], before, 'the outcome is not re-derived away');
});

// ── suppressKnownFindings: what the card already says is not a suggestion ────────────────────────
const relEquiv = require('../lib/relationshipEquivalence');

/** The `known` shape loadKnownFacts builds, from plain rows. */
function knownFacts({ relationships = [], birthdays = [] } = {}) {
  return {
    relationships: relEquiv.buildRelationshipIndex(relationships),
    birthdays: new Map(birthdays.map((b) => [b.personId, { month: b.month, day: b.day, key: `${b.month}-${b.day}` }])),
  };
}

function familyFinding(id, name, relationship) {
  return { id, kind: 'family', name, relationship, models: ['fake'], sources: [] };
}

// The reported case. Grace's card says "Rufus · son" and "Clinton · husband" BECAUSE the reviewer
// corrected two findings that read "· child" — so a re-scan proposing "· child" again is the
// correction being thrown away, fourteen times over across the queue.
test('suppressKnownFindings: a relationship the card already carries is not re-offered', () => {
  const contacts = [{
    handle: 'h-grace',
    personId: 'p-grace',
    findings: [
      familyFinding('f1', 'Rufus', 'child'),
      familyFinding('f2', 'Clinton', 'child'),
      familyFinding('f3', 'Maya', 'child'),
    ],
  }];
  const known = knownFacts({
    relationships: [
      { personId: 'p-grace', name: 'Rufus', relationship: 'Child', source: 'assistant' },
      { personId: 'p-grace', name: 'Clinton Carter', relationship: 'Partner/Spouse', source: 'manual' },
    ],
  });

  const out = job.suppressKnownFindings(contacts, known);

  // Rufus is already recorded as a child; Clinton is recorded as a SPOUSE, which does not answer a
  // "child" claim — the correction there changed the kinship, so the row is genuinely still open.
  assert.deepStrictEqual(out[0].findings.map((f) => f.name), ['Clinton', 'Maya']);
});

test('suppressKnownFindings: a genuinely NEW relative on the same card still surfaces', () => {
  const contacts = [{ handle: 'h', personId: 'p-grace', findings: [familyFinding('f', 'Maya', 'daughter')] }];
  const known = knownFacts({ relationships: [{ personId: 'p-grace', name: 'Rufus', relationship: 'Child' }] });

  assert.deepStrictEqual(job.suppressKnownFindings(contacts, known)[0].findings.map((f) => f.name), ['Maya']);
});

test('suppressKnownFindings: a settled row is never suppressed — it records an outcome', () => {
  const applied = { ...familyFinding('f', 'Rufus', 'child'), applyResult: { status: 'applied' } };
  const known = knownFacts({ relationships: [{ personId: 'p-grace', name: 'Rufus', relationship: 'son' }] });

  const out = job.suppressKnownFindings([{ handle: 'h', personId: 'p-grace', findings: [applied] }], known);

  assert.deepStrictEqual(out[0].findings, [applied]);
});

test('suppressKnownFindings: an unmatched contact has no card to check against', () => {
  const contacts = [{ handle: 'h', personId: null, findings: [familyFinding('f', 'Rufus', 'child')] }];
  const known = knownFacts({ relationships: [{ personId: 'p-grace', name: 'Rufus', relationship: 'son' }] });

  assert.strictEqual(job.suppressKnownFindings(contacts, known)[0].findings.length, 1);
});

const bdayFinding = (id, md) => ({ id, kind: 'birthday', person: '', date: 'December 30', md, models: ['fake'], sources: [] });

test('suppressKnownFindings: the birthday already on file is dropped, a DIFFERENT one is flagged', () => {
  const known = knownFacts({ birthdays: [{ personId: 'p-self', month: 12, day: 30 }] });

  const same = job.suppressKnownFindings(
    [{ handle: 'me/unknown', personId: 'p-self', findings: [bdayFinding('f', '12-30')] }],
    known,
  );
  assert.deepStrictEqual(same, [], 'nothing to decide — the card already says exactly this');

  const different = job.suppressKnownFindings(
    [{ handle: 'me/unknown', personId: 'p-self', findings: [{ ...bdayFinding('f', '3-3'), date: 'March 3' }] }],
    known,
  );
  // Kept, but annotated: the write is fill-empty-only, so this row can only land by overwriting, and
  // the review card needs to say so rather than spending an Accept on a certain "already set".
  assert.deepStrictEqual(different[0].findings[0].existingBirthday, { month: 12, day: 30 });
});

test('suppressKnownFindings: a person with no birthday on file gets no annotation', () => {
  const out = job.suppressKnownFindings(
    [{ handle: 'h', personId: 'p1', findings: [bdayFinding('f', '12-30')] }],
    knownFacts({}),
  );

  assert.strictEqual(out[0].findings[0].existingBirthday, undefined);
});

test('suppressKnownFindings: with nothing known it returns the input untouched', () => {
  const contacts = [{ handle: 'h', personId: 'p1', findings: [familyFinding('f', 'Rufus', 'child')] }];

  assert.strictEqual(job.suppressKnownFindings(contacts, null), contacts);
  assert.strictEqual(job.suppressKnownFindings(contacts, {}), contacts);
});

test('planApply: an owner-card birthday writes to the real self person, honouring replace', () => {
  const findingById = new Map([
    ['f-bday', { id: 'f-bday', kind: 'birthday', person: '', date: 'December 30', md: '12-30', ownerBirthday: true }],
  ]);

  const fill = job.planApply(findingById, {
    contacts: [{ handle: 'me/unknown', personId: 'self-person-1', acceptedFindingIds: ['f-bday'] }],
  });
  assert.ok(!fill.intents.some((i) => i.op === 'create'), 'the owner is never created as a new person');
  assert.deepStrictEqual(fill.intents[0], {
    op: 'update',
    findingId: 'f-bday',
    contactTag: 'c0',
    input: { id: 'self-person-1', birthday: { month: 12, day: 30, year: null }, overwrite: false },
  });

  // Fill-empty-only by default: replacing a birthday the user already has is an explicit opt-in.
  const replace = job.planApply(findingById, {
    contacts: [{ handle: 'me/unknown', personId: 'self-person-1', acceptedFindingIds: ['f-bday'], replaceFindingIds: ['f-bday'] }],
  });
  assert.strictEqual(replace.intents[0].input.overwrite, true);
});

test('apply: an owner birthday with no designated self person fails loudly instead of orphaning', async () => {
  // The user has a profile but never picked which contact is them, so the owner card can only offer
  // the synthetic "you" id — an id with no people row behind it. Writing a birthday against it would
  // land nowhere and read back nowhere, so the finding is refused with an actionable reason.
  const writes = [];
  const j = job.createAssistantJob({
    scanImessage: () => [{ id: '1', source: 'imessage', handle: 'me/unknown', date: '2024-10-25', is_from_me: 1, text: OUTBOUND_CHEATER_BIRTHDAY }],
    scanWhatsapp: () => [],
    getProvider: () => ({
      isAvailable: async () => ({ available: true }),
      extract: async () => [{ ok: true, extraction: { family: [], birthdays: [{ person: 'cheater', date: 'December 30' }] } }],
    }),
    listContacts: () => [],
    getOwnerIdentity: () => ({ displayName: 'Ryan Holmes', handles: [], selfPersonId: job.SELF_PROFILE_PERSON_ID }),
    forwardWrite: async (op, input) => { writes.push({ op, input }); return { ok: true, id: 'x', fields: [] }; },
  });

  await j.start({ provider: 'fake', scope: 'all' });
  const owner = j.getState().contacts.find((c) => c.isOwner);
  assert.ok(owner, 'the owner card holds the birthday');
  assert.strictEqual(owner.findings[0].ownerBirthday, true);

  const result = await j.apply({ contacts: [{ handle: owner.handle, personId: owner.personId, acceptedFindingIds: [owner.findings[0].id] }] });

  assert.deepStrictEqual(writes, [], 'nothing is written against the synthetic self id');
  assert.strictEqual(result.results[0].status, 'invalid');
  assert.strictEqual(result.results[0].reason, job.NO_SELF_PERSON_REASON);
});

// ── per-match rejections filter ─────────────────────────────────────────────────────────────────
test('filterRejectedContacts: drops the rejected finding and any contact left empty', () => {
  const aggregated = {
    '+15551234567': {
      family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3', models: ['fake'], sources: [{ id: '1001', source: 'imessage', snippet: 's' }] }],
      birthdays: [{ person: 'Sarah', date: 'March 3', md: '3-3', models: ['fake'], sources: [{ id: '1001', source: 'imessage', snippet: 'her birthday is March 3' }] }],
    },
    '15559998888': {
      family: [{ name: 'Tommy', relationship: 'son', models: ['fake'], sources: [{ id: '5001', source: 'whatsapp', snippet: 't' }] }],
      birthdays: [],
    },
  };
  const index = job.buildContactIndex(CONTACTS);
  const staged = job.stageAggregate(aggregated, index, { providerCount: 1 });

  // Reject Sarah's FAMILY match (person:p1|wife|sarah) and Tommy's ONLY match (person:p2|son|tommy).
  const rejected = new Set(['person:p1|wife|sarah', 'person:p2|son|tommy']);
  const filtered = job.filterRejectedContacts(staged, rejected);

  // Tommy's contact is dropped entirely (no findings left); Sarah keeps only her birthday.
  assert.strictEqual(filtered.length, 1);
  assert.strictEqual(filtered[0].personId, 'p1');
  assert.deepStrictEqual(filtered[0].findings.map((f) => f.kind), ['birthday']);
  // The input array is never mutated.
  assert.strictEqual(staged.find((c) => c.personId === 'p2').findings.length, 1);
});

test('filterRejectedContacts: an empty rejection set returns the contacts unchanged', () => {
  const index = job.buildContactIndex(CONTACTS);
  const staged = job.stageAggregate({
    '+15551234567': { family: [{ name: 'Sarah', relationship: 'wife', models: ['fake'], sources: [] }], birthdays: [] },
  }, index, { providerCount: 1 });

  const filtered = job.filterRejectedContacts(staged, new Set());

  assert.strictEqual(filtered.length, 1);
  assert.strictEqual(filtered[0].findings.length, 1);
});

test('filterRejectedContacts: rejecting ONE birthday leaves the contact\'s other dates alone', () => {
  // The reported bug: a contact with several rows whose subject word is never displayed collapsed to
  // a single signature (identity + '' + the model's raw `person` word), so rejecting one suppressed
  // them all. The date is part of the v2 signature, so it no longer does.
  const src = (id, text) => [{ id, source: 'imessage', text, snippet: text }];
  const aggregated = {
    '+15551234567': {
      family: [],
      birthdays: [
        { person: 'them', date: 'June 18', models: ['fake'], sources: src('1', 'their birthday is June 18th') },
        { person: 'them', date: 'December 11', models: ['fake'], sources: src('2', 'birthday party December 11th after school') },
      ],
    },
  };
  const staged = job.stageAggregate(aggregated, job.buildContactIndex(CONTACTS), { providerCount: 1 });
  const june = staged[0].findings.find((f) => f.date === 'June 18');

  const filtered = job.filterRejectedContacts(staged, new Set([findingRejectionSignature(staged[0], june)]));

  assert.deepStrictEqual(filtered[0].findings.map((f) => f.date), ['December 11']);
});

test('filterRejectedContacts: two rows that READ the same are one recommendation, one rejection', () => {
  // "Birthday · December 11" twice — the model's hidden `person` word differs ("them" vs "mom"), but
  // neither is ever displayed, so both share a signature and one click clears the pair.
  const src = (id, text) => [{ id, source: 'imessage', text, snippet: text }];
  const aggregated = {
    '+15551234567': {
      family: [],
      birthdays: [
        { person: 'them', date: 'December 11', models: ['fake'], sources: src('1', 'birthday party December 11th after school') },
        { person: 'mom', date: 'December 11', models: ['fake'], sources: src('2', 'birthday on December 11 with mom') },
      ],
    },
  };
  const staged = job.stageAggregate(aggregated, job.buildContactIndex(CONTACTS), { providerCount: 1 });
  const [first, second] = staged[0].findings;

  assert.strictEqual(
    findingRejectionSignature(staged[0], first),
    findingRejectionSignature(staged[0], second),
    'two indistinguishable rows share one signature',
  );
  const filtered = job.filterRejectedContacts(staged, new Set([findingRejectionSignature(staged[0], first)]));
  assert.strictEqual(filtered.length, 0, 'one rejection clears the pair (and empties the contact)');
});

test('withRejectionIdentity stamps each finding with the signature + fields the renderer echoes back', () => {
  const staged = job.stageAggregate({
    '+15551234567': {
      family: [{ name: 'Sarah', relationship: 'wife', models: ['fake'], sources: [] }],
      birthdays: [{ person: 'Sarah', date: 'March 3', models: ['fake'], sources: [] }],
    },
  }, job.buildContactIndex(CONTACTS), { providerCount: 1 });

  const stamped = job.withRejectionIdentity(staged);

  for (const f of stamped[0].findings) {
    assert.ok(f.rejection.signature, 'every finding carries a signature');
    // Re-hashing the forwarded fields (what the reject IPC sends) lands on the same signature, so the
    // write path and the filter path can never disagree.
    assert.strictEqual(rejectionSignature(f.rejection.fields), f.rejection.signature);
  }
  // Stamping is snapshot-only: the staged/checkpointed findings stay derivation-free.
  assert.ok(!('rejection' in staged[0].findings[0]));
});

test('start: a persisted rejection drops the match from the review view AND from rehydrate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-reject-'));
  const checkpointPath = path.join(dir, 'assistant-scan.json');
  // Reject Sarah's family match up front; the run must never surface it.
  const rejections = [{ signature: 'person:p1|wife|sarah' }];

  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [TOMMY],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    listRejections: () => rejections,
    forwardWrite: makeFakeBridge().forwardWrite,
    checkpointPath,
  });

  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const snap = j.getState();

  // Sarah keeps her birthday only; Tommy's family match is untouched. Rejected family match is gone.
  const sarah = snap.contacts.find((c) => c.personId === 'p1');
  assert.deepStrictEqual(sarah.findings.map((f) => f.kind), ['birthday']);
  assert.strictEqual(snap.reviewCount, 2); // Sarah birthday + Tommy family (was 3)

  // Relaunch: a fresh instance rehydrates the checkpoint and re-applies the SAME rejection.
  const relaunched = job.createAssistantJob({ listRejections: () => rejections, checkpointPath });
  assert.strictEqual(relaunched.rehydrate(), true);
  const resumed = relaunched.getState();
  const sarahAfter = resumed.contacts.find((c) => c.personId === 'p1');
  assert.deepStrictEqual(sarahAfter.findings.map((f) => f.kind), ['birthday']);
  assert.strictEqual(resumed.reviewCount, 2);
});

// ── apply dispatch mapping ────────────────────────────────────────────────────────────────────────
test('planApply: matched contact → update(birthday) + addRelationships(family)', () => {
  const findingById = new Map([
    ['f-bday', { id: 'f-bday', kind: 'birthday', person: 'Sarah', md: '3-3', date: 'March 3' }],
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Sarah', relationship: 'wife', birthday: 'March 3' }],
  ]);
  const payload = { contacts: [{ handle: 'h', personId: 'p1', acceptedFindingIds: ['f-bday', 'f-fam'] }] };

  const { intents } = job.planApply(findingById, payload);

  const update = intents.find((i) => i.op === 'update');
  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.ok(update, 'birthday → update intent');
  assert.deepStrictEqual(update.input.birthday, { month: 3, day: 3, year: null });
  assert.strictEqual(update.input.id, 'p1');
  assert.ok(rel, 'family → addRelationships intent');
  assert.strictEqual(rel.input.relationships[0].relationship, 'wife');
  assert.deepStrictEqual(rel.input.relationships[0].birthday, { month: 3, day: 3, year: null });
});

// ── the reviewer-supplied relationship birthday (Assistant family rows) ───────────────────────────
test('planApply: a reviewer-supplied birthday fills a family row that had none', () => {
  // The ordinary case, and the reason the feature exists: the model almost never extracts a
  // relative's birthday, so the review row is the only place the triple can come from.
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Alex', relationship: 'sister' }],
  ]);

  const { intents, invalid } = job.planApply(findingById, {
    contacts: [{
      handle: 'h', personId: 'p1', acceptedFindingIds: ['f-fam'],
      birthdayOverrides: { 'f-fam': { month: 3, day: 2, year: 1988 } },
    }],
  });

  assert.strictEqual(invalid.length, 0);
  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.deepStrictEqual(rel.input.relationships[0].birthday, { month: 3, day: 2, year: 1988 });
});

test('planApply: a supplied birthday with no year writes a null year, not a missing field', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Alex', relationship: 'sister' }],
  ]);

  const { intents } = job.planApply(findingById, {
    contacts: [{
      handle: 'h', personId: 'p1', acceptedFindingIds: ['f-fam'],
      birthdayOverrides: { 'f-fam': { month: 3, day: 2, year: null } },
    }],
  });

  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.deepStrictEqual(rel.input.relationships[0].birthday, { month: 3, day: 2, year: null });
});

test('planApply: a supplied birthday overrides the one the model extracted', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Sarah', relationship: 'wife', birthday: 'March 3' }],
  ]);

  const { intents } = job.planApply(findingById, {
    contacts: [{
      handle: 'h', personId: 'p1', acceptedFindingIds: ['f-fam'],
      birthdayOverrides: { 'f-fam': { month: 7, day: 14, year: null } },
    }],
  });

  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.deepStrictEqual(rel.input.relationships[0].birthday, { month: 7, day: 14, year: null });
});

test('planApply: an unusable override falls back to the finding rather than failing the write', () => {
  // The birthday is the OPTIONAL half of a family write, so a malformed one (a stale renderer, a
  // replayed payload) must not cost the reviewer the relationship they actually accepted.
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Sarah', relationship: 'wife', birthday: 'March 3' }],
    ['f-bare', { id: 'f-bare', kind: 'family', name: 'Alex', relationship: 'sister' }],
  ]);

  const kept = job.planApply(findingById, {
    contacts: [{
      handle: 'h', personId: 'p1', acceptedFindingIds: ['f-fam'],
      birthdayOverrides: { 'f-fam': { month: 13, day: 40 } },
    }],
  });
  const none = job.planApply(findingById, {
    contacts: [{
      handle: 'h', personId: 'p1', acceptedFindingIds: ['f-bare'],
      birthdayOverrides: { 'f-bare': { month: 'x', day: null } },
    }],
  });

  assert.strictEqual(kept.invalid.length, 0);
  assert.deepStrictEqual(
    kept.intents.find((i) => i.op === 'addRelationships').input.relationships[0].birthday,
    { month: 3, day: 3, year: null },
  );
  assert.strictEqual(
    none.intents.find((i) => i.op === 'addRelationships').input.relationships[0].birthday,
    undefined,
  );
});

test('planApply: no birthdayOverrides writes exactly what it always did', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Alex', relationship: 'sister' }],
  ]);

  const { intents } = job.planApply(findingById, {
    contacts: [{ handle: 'h', personId: 'p1', acceptedFindingIds: ['f-fam'] }],
  });

  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.deepStrictEqual(rel.input.relationships[0], { name: 'Alex', relationship: 'sister', source: 'assistant' });
});

test('normalizeRelationshipBirthday bounds a supplied date without a DOM', () => {
  const ok = job.normalizeRelationshipBirthday({ month: 3, day: 2, year: 1988 });
  const noYear = job.normalizeRelationshipBirthday({ month: 3, day: 2 });
  const emptyYear = job.normalizeRelationshipBirthday({ month: 3, day: 2, year: '' });
  const refused = [
    job.normalizeRelationshipBirthday(null),
    job.normalizeRelationshipBirthday({ month: 13, day: 1 }),
    job.normalizeRelationshipBirthday({ month: 1, day: 32 }),
    job.normalizeRelationshipBirthday({ month: 1, day: 1, year: 1800 }),
    job.normalizeRelationshipBirthday({ month: 1, day: 1, year: new Date().getFullYear() + 1 }),
  ];

  assert.deepStrictEqual(ok, { month: 3, day: 2, year: 1988 });
  assert.deepStrictEqual(noYear, { month: 3, day: 2, year: null });
  assert.deepStrictEqual(emptyYear, { month: 3, day: 2, year: null });
  assert.deepStrictEqual(refused, [null, null, null, null, null]);
});

test('planApply: create-as-new emits a create intent first, children thread the new id', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Kid', relationship: 'son' }],
  ]);
  const payload = { contacts: [{ handle: 'h', personId: null, createAsNew: true, newPerson: { name: 'New Person', phone: '5551112222' }, acceptedFindingIds: ['f-fam'] }] };

  const { intents } = job.planApply(findingById, payload);

  assert.strictEqual(intents[0].op, 'create');
  assert.strictEqual(intents[0].resolveId, true);
  assert.strictEqual(intents[0].input.name, 'New Person');
  assert.strictEqual(intents[1].op, 'addRelationships');
  assert.strictEqual(intents[1].input.id, null); // filled from the create result at execution time
});

test('planApply: create-as-new with no name marks its findings invalid', () => {
  const findingById = new Map([['f', { id: 'f', kind: 'family', name: 'X', relationship: 'son' }]]);
  const payload = { contacts: [{ handle: 'h', personId: null, createAsNew: true, newPerson: {}, acceptedFindingIds: ['f'] }] };

  const { intents, invalid } = job.planApply(findingById, payload);

  assert.strictEqual(intents.length, 0);
  assert.strictEqual(invalid[0].status, 'invalid');
});

test('planApply: a relationshipOverride applies the reviewer\'s choice, not the model\'s original', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'James', relationship: 'husband' }],
  ]);
  const payload = {
    contacts: [{
      handle: 'h',
      personId: 'p1',
      acceptedFindingIds: ['f-fam'],
      relationshipOverrides: { 'f-fam': 'brother' },
    }],
  };

  const { intents } = job.planApply(findingById, payload);

  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.strictEqual(rel.input.relationships[0].relationship, 'brother');
  assert.strictEqual(rel.input.relationships[0].name, 'James');
});

test('planApply: an override is normalized to the guard\'s lowercased vocabulary form', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Joyce', relationship: 'mom' }],
  ]);
  const payload = {
    contacts: [{
      handle: 'h',
      personId: 'p1',
      acceptedFindingIds: ['f-fam'],
      relationshipOverrides: { 'f-fam': '  Mother ' },
    }],
  };

  const { intents } = job.planApply(findingById, payload);

  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.strictEqual(rel.input.relationships[0].relationship, 'mother');
});

test('planApply: an empty/absent override keeps the model\'s original relationship', () => {
  const findingById = new Map([
    ['f-fam', { id: 'f-fam', kind: 'family', name: 'Sarah', relationship: 'wife' }],
  ]);
  const payload = {
    contacts: [{
      handle: 'h',
      personId: 'p1',
      acceptedFindingIds: ['f-fam'],
      relationshipOverrides: { 'f-fam': '   ' }, // whitespace-only → ignored
    }],
  };

  const { intents } = job.planApply(findingById, payload);

  const rel = intents.find((i) => i.op === 'addRelationships');
  assert.strictEqual(rel.input.relationships[0].relationship, 'wife');
});

// ── state machine: start → ready (review mode) ────────────────────────────────────────────────────
test('start (review mode): idle→scanning→extracting→ready, stages all findings, nothing written', async () => {
  const bridge = makeFakeBridge();
  const states = [];
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [TOMMY],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
    emit: (snap) => states.push(snap.state),
  });

  const result = await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });

  assert.deepStrictEqual(result, { ok: true, state: 'ready', autoApplied: null });
  // Transition ordering: scanning strictly before extracting strictly before ready.
  assert.ok(states.indexOf('scanning') >= 0);
  assert.ok(states.indexOf('scanning') < states.indexOf('extracting'));
  assert.ok(states.indexOf('extracting') < states.lastIndexOf('ready'));
  const snap = j.getState();
  assert.strictEqual(snap.state, 'ready');
  assert.strictEqual(snap.counts.total, 2);
  assert.strictEqual(snap.reviewCount, 3); // Sarah family+birthday + Tommy family
  assert.strictEqual(bridge.calls.length, 0, 'review mode writes nothing pre-confirm');
});

// ── the CALENDAR source, end to end through the real job ─────────────────────────────────────────
// The pure mining rules are covered in calendarBirthdays.test.js; what these pin is the wiring —
// that a mined birthday reaches the review list with the right provenance, that it does so with no
// messages at all, and that it survives the checkpoint re-derivation on relaunch.
const CAL_PEOPLE = [{ id: 'p1', name: 'Sarah Chen', hidden: false, birthdayMonth: null, birthdayDay: null }];
const CAL_EVENTS = [
  { title: 'Sarah Chens birthday', occurredAt: Date.UTC(2024, 2, 2), allDay: true, eventType: null },
  { title: 'Sarah Chens birthday', occurredAt: Date.UTC(2025, 2, 2), allDay: true, eventType: null },
];

test('start: a recurring calendar birthday reaches the review list, badged as calendar evidence', async () => {
  const j = job.createAssistantJob({
    scanImessage: () => [],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    listCalendarEvents: () => CAL_EVENTS,
    listPeopleForBirthdays: () => CAL_PEOPLE,
    forwardWrite: makeFakeBridge().forwardWrite,
  });

  await j.start({ provider: 'fake', scope: 'all', reviewMode: 'review' });
  const snap = j.getState();
  const sarah = snap.contacts.find((c) => c.personId === 'p1');

  assert.ok(sarah, 'a contact the messages never mentioned still gets a card');
  assert.strictEqual(sarah.findings.length, 1);
  assert.strictEqual(sarah.findings[0].kind, 'birthday');
  assert.strictEqual(sarah.findings[0].date, 'March 2');
  assert.deepStrictEqual(sarah.findings[0].sourceKinds, ['calendar']);
});

test('start: a calendar birthday is CONFIRMED, so it is never labelled a bare date mention', async () => {
  // The gate every birthday row passes through: `hasBirthdayCue` over the evidence text. A calendar
  // title IS birthday language, so this should hold naturally — but a row that failed it would render
  // as "Date mentioned" and be excluded from auto-apply, which would be silently wrong.
  const j = job.createAssistantJob({
    scanImessage: () => [],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    listCalendarEvents: () => CAL_EVENTS,
    listPeopleForBirthdays: () => CAL_PEOPLE,
    forwardWrite: makeFakeBridge().forwardWrite,
  });

  await j.start({ provider: 'fake', scope: 'all', reviewMode: 'review' });
  const finding = j.getState().contacts.find((c) => c.personId === 'p1').findings[0];

  assert.strictEqual(finding.birthdayConfirmed, true);
  assert.strictEqual(finding.subjectName, 'Sarah Chen');
});

test('start: a calendar birthday lands on the SAME card as that person\'s message findings', async () => {
  // Reusing the handle the message scan already resolved is what keeps one person to one card,
  // instead of splitting them across a `person:<id>` card and a phone-number card.
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    listCalendarEvents: () => [
      { title: 'Sarah Chens birthday', occurredAt: Date.UTC(2024, 6, 4), allDay: true },
      { title: 'Sarah Chens birthday', occurredAt: Date.UTC(2025, 6, 4), allDay: true },
    ],
    listPeopleForBirthdays: () => CAL_PEOPLE,
    forwardWrite: makeFakeBridge().forwardWrite,
  });

  await j.start({ provider: 'fake', scope: 'all', reviewMode: 'review' });
  const cards = j.getState().contacts.filter((c) => c.personId === 'p1');

  assert.strictEqual(cards.length, 1, 'one person, one card');
  assert.strictEqual(cards[0].handle, SARAH.handle);
});

test('start: a recurring calendar birthday beats a message that names a DIFFERENT day', async () => {
  // Two rows asserting two different birthdays for one person is worse than either alone. The
  // calendar's evidence — the same title on the same month-day across years — is the date itself.
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    listCalendarEvents: () => CAL_EVENTS,
    listPeopleForBirthdays: () => CAL_PEOPLE,
    forwardWrite: makeFakeBridge().forwardWrite,
  });

  await j.start({ provider: 'fake', scope: 'all', reviewMode: 'review' });
  const birthdays = j.getState().contacts
    .find((c) => c.personId === 'p1').findings.filter((f) => f.kind === 'birthday');

  assert.strictEqual(birthdays.length, 1);
  assert.strictEqual(birthdays[0].date, 'March 2', 'the calendar\'s date, not the message\'s March 3');
  assert.deepStrictEqual(birthdays[0].sourceKinds, ['calendar']);
});

test('start: a calendar birthday survives the checkpoint re-derivation on relaunch', async () => {
  // The re-derivation replays every unsettled birthday through the same date-presence guard a message
  // goes through. A finding evidenced only by a bare title carries no date and would vanish here.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-cal-'));
  const checkpointPath = path.join(dir, 'assistant-scan.json');
  const j = job.createAssistantJob({
    scanImessage: () => [],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    listCalendarEvents: () => CAL_EVENTS,
    listPeopleForBirthdays: () => CAL_PEOPLE,
    forwardWrite: makeFakeBridge().forwardWrite,
    checkpointPath,
  });
  await j.start({ provider: 'fake', scope: 'all', reviewMode: 'review' });

  // Relaunch reads the checkpoint alone — no calendar reader is injected, exactly as a cold start
  // before the next scan.
  const relaunched = job.createAssistantJob({ checkpointPath });
  const rehydrated = relaunched.rehydrate();
  const finding = relaunched.getState().contacts.find((c) => c.personId === 'p1').findings[0];

  assert.strictEqual(rehydrated, true);
  assert.strictEqual(finding.date, 'March 2');
  assert.strictEqual(finding.birthdayConfirmed, true);
});

test('start: a rejected calendar birthday stays rejected across a rescan', async () => {
  const make = (rejections) => job.createAssistantJob({
    scanImessage: () => [],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    listCalendarEvents: () => CAL_EVENTS,
    listPeopleForBirthdays: () => CAL_PEOPLE,
    listRejections: () => rejections,
    forwardWrite: makeFakeBridge().forwardWrite,
  });
  const first = make([]);
  await first.start({ provider: 'fake', scope: 'all', reviewMode: 'review' });
  const contact = first.getState().contacts.find((c) => c.personId === 'p1');
  // Exactly what the reject IPC sends: the identity main itself stamped on the finding.
  const fields = contact.findings[0].rejection.fields;

  const rescan = make([{ signature: rejectionSignature(fields) }]);
  await rescan.start({ provider: 'fake', scope: 'all', reviewMode: 'review' });

  assert.strictEqual(rescan.getState().reviewCount, 0);
});

test('start: no calendar reader at all leaves the run exactly as it was', async () => {
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [TOMMY],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    forwardWrite: makeFakeBridge().forwardWrite,
  });

  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });

  assert.strictEqual(j.getState().reviewCount, 3);
});

// ── owner identity: prompt plumbing + deterministic self-guard ───────────────────────────────────
const RYAN_SELF = {
  id: '9001',
  source: 'imessage',
  text: 'Ryan is my brother',
  handle: '+15551230000',
  date: '2025-02-02',
  is_from_me: 0,
};

/** A provider that records the `identity` option it was handed, then emits an owner-subject finding. */
function makeIdentityProbeProvider(seen) {
  return {
    id: 'probe',
    isAvailable: async () => ({ available: true }),
    async extract(candidates, { identity } = {}) {
      seen.identity = identity;
      return candidates.map((c) => ({
        id: c.id,
        ok: true,
        extraction: { family: [{ name: 'Ryan', relationship: 'brother' }], birthdays: [] },
      }));
    },
  };
}

test('start: owner identity reaches the provider prompt AND the self-guard drops owner-subject findings', async () => {
  const seen = {};
  const j = job.createAssistantJob({
    scanImessage: () => [RYAN_SELF],
    scanWhatsapp: () => [],
    getProvider: () => makeIdentityProbeProvider(seen),
    listContacts: () => CONTACTS,
    getOwnerIdentity: () => ({ displayName: 'Ryan Holmes', handles: ['+1 (555) 999-0000'] }),
    forwardWrite: makeFakeBridge().forwardWrite,
  });

  const result = await j.start({ provider: 'probe', scope: '2y', reviewMode: 'review' });

  assert.strictEqual(result.ok, true);
  // (1) identity is threaded into the provider → the prompt preamble for the real providers.
  assert.strictEqual(seen.identity.displayName, 'Ryan Holmes');
  assert.deepStrictEqual(seen.identity.handles, ['+1 (555) 999-0000']);
  // (2) the only finding's subject IS the owner ("Ryan") → self-guard drops it → nothing staged.
  const snap = j.getState();
  assert.strictEqual(snap.reviewCount, 0, 'owner-subject relationship is never staged');
});

// ── auto-apply routing (incl. WhatsApp-always-review) ─────────────────────────────────────────────
test('start (auto mode): iMessage high-confidence auto-applied; WhatsApp routed to review (M4)', async () => {
  const bridge = makeFakeBridge();
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [TOMMY],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
  });

  const result = await j.start({ provider: 'fake', scope: '2y', reviewMode: 'auto' });

  assert.strictEqual(result.ok, true);
  const snap = j.getState();
  // Sarah's two iMessage findings auto-applied; Tommy's WhatsApp finding left for review.
  assert.strictEqual(snap.autoApplied.applied, 2);
  assert.strictEqual(snap.autoApplied.review, 1);
  assert.strictEqual(snap.reviewCount, 1);
  const tommy = snap.contacts.find((c) => c.handle === TOMMY.handle);
  assert.strictEqual(tommy.findings[0].autoApplied, undefined, 'WhatsApp finding not auto-applied');
  // The bridge saw only Sarah's writes (update + addRelationships), never Tommy's.
  const ops = bridge.calls.map((c) => c.op).sort();
  assert.deepStrictEqual(ops, ['addRelationships', 'update']);
});

// ── apply path: ready → applying → done ───────────────────────────────────────────────────────────
test('apply: accepted findings dispatch to the bridge and surface per-item results, then done', async () => {
  const bridge = makeFakeBridge();
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
  });
  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const snap = j.getState();
  const contact = snap.contacts[0];
  const acceptedFindingIds = contact.findings.map((f) => f.id);

  const applied = await j.apply({ contacts: [{ handle: contact.handle, personId: contact.personId, acceptedFindingIds }] });

  assert.strictEqual(applied.ok, true);
  assert.ok(applied.results.every((r) => r.status === 'applied'));
  assert.strictEqual(j.getState().state, 'done');
});

test('apply: unmatched contact create-as-new creates a person then writes relationships', async () => {
  const bridge = makeFakeBridge();
  const stranger = { ...SARAH, handle: '+15550000000', text: 'my son Max was born on July 4' };
  const j = job.createAssistantJob({
    scanImessage: () => [stranger],
    scanWhatsapp: () => [],
    getProvider: () => ({
      id: 'fake',
      isAvailable: async () => ({ available: true }),
      extract: async (cands) => cands.map((c) => ({ id: c.id, ok: true, extraction: { family: [{ name: 'Max', relationship: 'son', birthday: 'July 4' }], birthdays: [] } })),
    }),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
  });
  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const contact = j.getState().contacts[0];
  assert.strictEqual(contact.matched, false);

  const applied = await j.apply({
    contacts: [{ handle: contact.handle, personId: null, createAsNew: true, newPerson: { name: 'Stranger' }, acceptedFindingIds: contact.findings.map((f) => f.id) }],
  });

  assert.strictEqual(applied.ok, true);
  const ops = bridge.calls.map((c) => c.op);
  assert.strictEqual(ops[0], 'create');
  assert.ok(ops.includes('addRelationships'));
  const relCall = bridge.calls.find((c) => c.op === 'addRelationships');
  assert.strictEqual(relCall.input.id, 'new_1', 'created id threaded into the relationship write');
});

// ── owner-targeted writes: never anchor to the synthetic self id ────────────────────────────────
// A family finding on the "You" card ("Ellie is your daughter", or a sign-off "Rick Holmes is your
// uncle") targets the owner. When the owner card is backed only by the SYNTHETIC profile there is no
// `people` row behind its id, so the write would insert a relationship anchored to nothing: success
// toast, invisible row, data silently lost. That is the bug these two tests pin down.

/** A note-to-self candidate whose family fact lands on the owner's "You" card. */
const OWNER_NOTE = {
  id: '9001',
  source: 'imessage',
  text: 'my daughter Ellie starts school today',
  handle: 'me/unknown',
  date: '2025-09-01',
  is_from_me: 0,
};

function ownerJob({ forwardWrite, selfPersonId }) {
  return job.createAssistantJob({
    scanImessage: () => [OWNER_NOTE],
    scanWhatsapp: () => [],
    getProvider: () => ({
      id: 'fake',
      isAvailable: async () => ({ available: true }),
      extract: async (cands) =>
        cands.map((c) => ({ id: c.id, ok: true, extraction: { family: [{ name: 'Ellie', relationship: 'daughter' }], birthdays: [] } })),
    }),
    listContacts: () => CONTACTS,
    getOwnerIdentity: () => ({ displayName: 'Ryan Holmes', handles: ['+1 (604) 785-2476'], selfPersonId }),
    forwardWrite,
  });
}

test('apply: an owner finding is REFUSED with an actionable reason when no real self person exists', async () => {
  const bridge = makeFakeBridge();
  const j = ownerJob({ forwardWrite: bridge.forwardWrite, selfPersonId: job.SELF_PROFILE_PERSON_ID });
  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const contact = j.getState().contacts[0];
  assert.strictEqual(contact.personId, job.SELF_PROFILE_PERSON_ID, 'the card links to the synthetic self id');

  const applied = await j.apply({
    contacts: [{ handle: contact.handle, personId: contact.personId, acceptedFindingIds: contact.findings.map((f) => f.id) }],
  });

  assert.strictEqual(applied.results.length, 1);
  assert.strictEqual(applied.results[0].status, 'invalid');
  assert.strictEqual(applied.results[0].reason, job.NO_SELF_PERSON_REASON);
  assert.deepStrictEqual(bridge.calls, [], 'nothing is written — no orphan row, no false success');
});

test('apply: an owner finding writes to the DESIGNATED self person row when there is one', async () => {
  const bridge = makeFakeBridge();
  const j = ownerJob({ forwardWrite: bridge.forwardWrite, selfPersonId: 'contact_33BBCB4E' });
  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const contact = j.getState().contacts[0];

  const applied = await j.apply({
    contacts: [{ handle: contact.handle, personId: contact.personId, acceptedFindingIds: contact.findings.map((f) => f.id) }],
  });

  assert.ok(applied.results.every((r) => r.status === 'applied'));
  const rel = bridge.calls.find((c) => c.op === 'addRelationships');
  assert.strictEqual(rel.input.id, 'contact_33BBCB4E', 'anchored to a real people row, not the sentinel');
});

// ── create-once: the staged contact adopts the person a create-as-new made ───────────────────────
// The review list applies ONE suggestion at a time, so an unmatched contact's first Accept creates the
// person and every later Accept on that card must fill it. planApply creates whenever `personId` is
// falsy, so the staged contact has to remember what was created for it.
test('adoptCreatedPeople points the staged contact at the person its create made', () => {
  const staged = [
    { handle: 'h-a', personId: null, matched: false, personName: null, findings: [] },
    { handle: 'h-b', personId: 'p9', matched: true, personName: 'Already There', findings: [] },
  ];
  const payload = {
    contacts: [
      { handle: 'h-a', createAsNew: true, newPerson: { name: ' Stranger ' } },
      { handle: 'h-b', createAsNew: false },
    ],
  };

  const adopted = job.adoptCreatedPeople(staged, payload, { c0: 'new_1', c1: 'new_2' });

  assert.strictEqual(adopted, 1);
  assert.strictEqual(staged[0].personId, 'new_1');
  assert.strictEqual(staged[0].matched, true);
  assert.strictEqual(staged[0].personName, 'Stranger');
  assert.strictEqual(staged[1].personId, 'p9', 'a contact that already has a person is never re-pointed');
});

test('adoptCreatedPeople is inert when nothing was created', () => {
  const staged = [{ handle: 'h', personId: null, matched: false, findings: [] }];

  assert.strictEqual(job.adoptCreatedPeople(staged, { contacts: [{ handle: 'h' }] }, {}), 0);
  assert.strictEqual(job.adoptCreatedPeople(staged, null, null), 0);
  assert.strictEqual(staged[0].personId, null);
});

test('apply: a SECOND accept on a created contact fills that person instead of creating another', async () => {
  const bridge = makeFakeBridge();
  const stranger = { ...SARAH, handle: '+15550000000', text: "my son Max was born on July 4 and my wife Ada's birthday is March 3" };
  const j = job.createAssistantJob({
    scanImessage: () => [stranger],
    scanWhatsapp: () => [],
    getProvider: () => ({
      id: 'fake',
      isAvailable: async () => ({ available: true }),
      extract: async (cands) => cands.map((c) => ({
        id: c.id,
        ok: true,
        extraction: { family: [{ name: 'Max', relationship: 'son' }, { name: 'Ada', relationship: 'wife' }], birthdays: [] },
      })),
    }),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
  });
  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const contact = j.getState().contacts[0];
  assert.strictEqual(contact.matched, false);
  assert.ok(contact.findings.length >= 2, 'the card needs two rows to accept in turn');
  const [first, second] = contact.findings;

  // Row 1's Accept: no person yet, so it creates one.
  await j.apply({
    contacts: [{ handle: contact.handle, personId: null, createAsNew: true, newPerson: { name: 'Stranger' }, acceptedFindingIds: [first.id] }],
  });
  const afterFirst = j.getState().contacts[0];
  assert.strictEqual(afterFirst.personId, 'new_1', 'the staged contact now points at the created person');
  assert.strictEqual(afterFirst.matched, true);

  // Row 2's Accept, sent the way the card does it — reusing the id the first accept produced.
  await j.apply({
    contacts: [{ handle: contact.handle, personId: afterFirst.personId, createAsNew: false, acceptedFindingIds: [second.id] }],
  });

  assert.strictEqual(bridge.created, 1, 'exactly ONE person was ever created for this handle');
  const relCalls = bridge.calls.filter((c) => c.op === 'addRelationships');
  assert.ok(relCalls.every((c) => c.input.id === 'new_1'), 'both rows wrote to the same person');
});

test('apply: a stale create-as-new on an already-created contact cannot make a second person', async () => {
  // Belt-and-braces for a card that was never told about the adoption (a rebuilt card, a reload):
  // planApply keys off `personId`, not the payload's intent, so a payload that still says createAsNew
  // fills the person the earlier accept created.
  const bridge = makeFakeBridge();
  const stranger = { ...SARAH, handle: '+15550000000', text: "my son Max was born on July 4 and my wife Ada's birthday is March 3" };
  const j = job.createAssistantJob({
    scanImessage: () => [stranger],
    scanWhatsapp: () => [],
    getProvider: () => ({
      id: 'fake',
      isAvailable: async () => ({ available: true }),
      extract: async (cands) => cands.map((c) => ({
        id: c.id,
        ok: true,
        extraction: { family: [{ name: 'Max', relationship: 'son' }, { name: 'Ada', relationship: 'wife' }], birthdays: [] },
      })),
    }),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
  });
  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const contact = j.getState().contacts[0];
  const [first, second] = contact.findings;

  await j.apply({
    contacts: [{ handle: contact.handle, personId: null, createAsNew: true, newPerson: { name: 'Stranger' }, acceptedFindingIds: [first.id] }],
  });
  // The stale payload: it still says createAsNew, but the contact now has a person.
  const stale = j.getState().contacts[0];
  await j.apply({
    contacts: [{ handle: contact.handle, personId: stale.personId, createAsNew: true, newPerson: { name: 'Stranger' }, acceptedFindingIds: [second.id] }],
  });

  assert.strictEqual(bridge.created, 1, 'personId wins over a stale createAsNew — no duplicate person');
  const relCalls = bridge.calls.filter((c) => c.op === 'addRelationships');
  assert.ok(relCalls.every((c) => c.input.id === 'new_1'));
});

test('apply: per-contact apply stays in ready until all findings are applied, then done', async () => {
  const bridge = makeFakeBridge();
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [TOMMY],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
  });
  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const contacts = j.getState().contacts;
  const sarah = contacts.find((c) => c.handle === SARAH.handle);
  const tommy = contacts.find((c) => c.handle === TOMMY.handle);

  // Apply only Sarah first — findings remain (Tommy) so the job stays reviewable.
  await j.apply({ contacts: [{ handle: sarah.handle, personId: sarah.personId, acceptedFindingIds: sarah.findings.map((f) => f.id) }] });
  assert.strictEqual(j.getState().state, 'ready');
  assert.strictEqual(j.getState().reviewCount, 1);

  // Apply Tommy — nothing left → done.
  await j.apply({ contacts: [{ handle: tommy.handle, personId: tommy.personId, acceptedFindingIds: tommy.findings.map((f) => f.id) }] });
  assert.strictEqual(j.getState().state, 'done');
});

test('apply: the applying snapshot is labelled "contact" scope, and the scan\'s auto-apply "auto"', async () => {
  // The renderer keys the whole-section "Saving your changes…" takeover off this: right for the scan's
  // own auto-apply pass, wrong for one card's "Apply accepted" (which reports on the card itself).
  const bridge = makeFakeBridge();
  const scopes = [];
  const make = (reviewMode) => job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
    emit: (s) => { if (s.state === 'applying') scopes.push([reviewMode, s.applyScope]); },
  });

  // Auto mode: the run itself applies → 'auto'.
  await make('auto').start({ provider: 'fake', scope: '2y', reviewMode: 'auto' });

  // Review mode: the reviewer applies one card → 'contact'.
  const j = make('review');
  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  const contact = j.getState().contacts[0];
  await j.apply({ contacts: [{ handle: contact.handle, personId: contact.personId, acceptedFindingIds: contact.findings.map((f) => f.id) }] });

  assert.deepStrictEqual(scopes, [['auto', 'auto'], ['review', 'contact']]);
  // The label is only meaningful while applying — it never leaks into a settled snapshot.
  assert.strictEqual(j.getState().applyScope, null);
});

// ── cancel ────────────────────────────────────────────────────────────────────────────────────────
test('cancel: aborting during extraction returns to idle with cancelled:true', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider({ gate }),
    listContacts: () => CONTACTS,
  });

  const started = j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  await new Promise((r) => setImmediate(r)); // let start reach the awaited extract gate
  assert.strictEqual(j.getState().state, 'extracting');
  const cancel = j.cancel();
  release();
  const result = await started;

  assert.deepStrictEqual(cancel, { cancelled: true });
  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(j.getState().state, 'idle');
});

// ── live streaming into the review list (incremental findings) ────────────────────────────────────
/** A provider that streams a guard-shaped extraction on onProgress per candidate (like appleFm/mlx),
 *  carrying `index`/`extraction`/`result` so the job can guard + append each finding live. */
function makeStreamingProvider() {
  return {
    id: 'fake',
    isAvailable: async () => ({ available: true }),
    async extract(candidates, { onProgress } = {}) {
      const results = [];
      candidates.forEach((c, i) => {
        const extraction = extractionFor(c);
        const result = { id: c.id, ok: true, extraction };
        results.push(result);
        if (onProgress) onProgress({ processed: i + 1, total: candidates.length, index: i, id: c.id, extraction, result });
      });
      return results;
    },
  };
}

test('start: findings stream into the live review list DURING extraction (not only at ready)', async () => {
  const snaps = [];
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [TOMMY],
    getProvider: () => makeStreamingProvider(),
    listContacts: () => CONTACTS,
    emit: (snap) => snaps.push(snap),
  });

  await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });

  // At least one snapshot emitted WHILE extracting already carried staged contacts (live append).
  const liveExtracting = snaps.filter((s) => s.state === 'extracting' && Array.isArray(s.contacts) && s.contacts.length > 0);
  assert.ok(liveExtracting.length > 0, 'live findings appear during extraction');
  // By the last extracting snapshot the list holds both discovered contacts (de-duped, stable order).
  const lastExtracting = [...snaps].reverse().find((s) => s.state === 'extracting');
  const handles = new Set(lastExtracting.contacts.map((c) => c.handle));
  assert.ok(handles.has(SARAH.handle) && handles.has(TOMMY.handle), 'both contacts present live');
  // The authoritative end-of-pass result is unchanged (final source of truth).
  assert.strictEqual(j.getState().reviewCount, 3);
});

test('cancel mid-stream keeps the already-found results staged (does not wipe the list)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH, TOMMY],
    scanWhatsapp: () => [],
    getProvider: () => ({
      id: 'fake',
      isAvailable: async () => ({ available: true }),
      async extract(candidates, { onProgress, signal } = {}) {
        // Stream the FIRST finding, then park on the gate so the test can cancel mid-stream.
        const c0 = candidates[0];
        const ex0 = extractionFor(c0);
        if (onProgress) onProgress({ processed: 1, total: candidates.length, index: 0, id: c0.id, extraction: ex0, result: { id: c0.id, ok: true, extraction: ex0 } });
        await gate;
        if (signal && signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
        return candidates.map((c) => ({ id: c.id, ok: true, extraction: extractionFor(c) }));
      },
    }),
    listContacts: () => CONTACTS,
  });

  const started = j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  await new Promise((r) => setImmediate(r)); // let the first finding stream in + park on the gate
  const midStaged = j.getState().contacts;
  assert.ok(midStaged.length >= 1, 'a finding was staged live before cancel');

  const cancel = j.cancel();
  release();
  const result = await started;

  assert.deepStrictEqual(cancel, { cancelled: true });
  assert.strictEqual(result.cancelled, true);
  const snap = j.getState();
  assert.strictEqual(snap.state, 'idle');
  assert.ok(snap.contacts.length >= 1, 'cancel keeps whatever was already found visible');
});

// ── pause / resume (feed-loop suspend) ────────────────────────────────────────────────────────────
/** A provider that mirrors the real feed loop: it suspends BETWEEN candidates while `pause.isPaused()`
 *  (awaiting `pause.wait()`), aborts on `signal`, and parks on a test-controlled gate after each
 *  candidate so the test can deterministically interleave pause/resume/cancel mid-stream. */
function makeManualProvider() {
  let resolvers = [];
  const gate = () => new Promise((res) => { resolvers.push(res); });
  const advance = () => { const pending = resolvers; resolvers = []; for (const r of pending) r(); };
  const provider = {
    id: 'fake',
    isAvailable: async () => ({ available: true }),
    async extract(candidates, { onProgress, signal, pause } = {}) {
      const results = [];
      for (let i = 0; i < candidates.length; i += 1) {
        while (pause && pause.isPaused && pause.isPaused() && !(signal && signal.aborted)) {
          await pause.wait();
        }
        if (signal && signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
        const c = candidates[i];
        const extraction = extractionFor(c);
        const result = { id: c.id, ok: true, extraction };
        results.push(result);
        if (onProgress) onProgress({ processed: i + 1, total: candidates.length, index: i, id: c.id, extraction, result });
        await gate(); // wait for the test to advance to the next candidate
      }
      return results;
    },
  };
  return { provider, advance };
}

const tick = () => new Promise((r) => setImmediate(r));

test('pause: holds in `paused`, keeps findings; resume continues without losing them', async () => {
  const { provider, advance } = makeManualProvider();
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH, TOMMY],
    scanWhatsapp: () => [],
    getProvider: () => provider,
    listContacts: () => CONTACTS,
  });

  const started = j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  await tick(); // SARAH streamed in, loop parked on the inter-candidate gate
  assert.strictEqual(j.getState().state, 'extracting');

  const paused = j.pause();
  assert.deepStrictEqual(paused, { paused: true });
  assert.strictEqual(j.getState().state, 'paused');
  advance(); // let the loop reach the next candidate — it must PARK at the pause gate, not process it
  await tick();
  const pausedSnap = j.getState();
  assert.strictEqual(pausedSnap.state, 'paused');
  assert.ok(pausedSnap.contacts.length >= 1, 'already-found results stay staged while paused');
  const processedWhilePaused = pausedSnap.counts.processed;

  // Nothing advances while paused, even given time.
  await tick();
  assert.strictEqual(j.getState().counts.processed, processedWhilePaused);

  const resumed = j.resume();
  assert.deepStrictEqual(resumed, { resumed: true });
  assert.strictEqual(j.getState().state, 'extracting');
  await tick(); // TOMMY now streams in
  advance(); // let the loop finish
  const result = await started;

  assert.strictEqual(result.ok, true);
  assert.strictEqual(j.getState().state, 'ready');
  assert.strictEqual(j.getState().reviewCount, 3); // nothing lost: Sarah family+birthday + Tommy family
});

test('pause: is a no-op unless extracting; resume is a no-op unless paused', async () => {
  const j = job.createAssistantJob({ scanImessage: () => [], scanWhatsapp: () => [] });

  assert.deepStrictEqual(j.pause(), { paused: false }); // idle
  assert.deepStrictEqual(j.resume(), { resumed: false });
});

test('cancel works from paused: lands idle, keeps found results, no restart', async () => {
  const { provider, advance } = makeManualProvider();
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH, TOMMY],
    scanWhatsapp: () => [],
    getProvider: () => provider,
    listContacts: () => CONTACTS,
  });

  const started = j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
  await tick(); // SARAH streamed in
  j.pause();
  advance(); // loop parks at the pause gate (mid-stream)
  await tick();
  assert.strictEqual(j.getState().state, 'paused');
  const foundWhilePaused = j.getState().contacts.length;
  assert.ok(foundWhilePaused >= 1);

  const cancel = j.cancel(); // must work from paused
  const result = await started;

  assert.deepStrictEqual(cancel, { cancelled: true });
  assert.strictEqual(result.cancelled, true);
  const snap = j.getState();
  assert.strictEqual(snap.state, 'idle');
  assert.ok(snap.contacts.length >= 1, 'cancel from paused keeps whatever was already found visible');
});

// ── empty scan ──────────────────────────────────────────────────────────────────────────────────
test('start: no candidates yields an empty ready result (no provider call)', async () => {
  let extractCalls = 0;
  const j = job.createAssistantJob({
    scanImessage: () => [],
    scanWhatsapp: () => [],
    getProvider: () => ({ isAvailable: async () => ({ available: true }), extract: async () => { extractCalls += 1; return []; } }),
  });

  const result = await j.start({ provider: 'fake', scope: '2y' });

  assert.strictEqual(result.state, 'ready');
  assert.strictEqual(extractCalls, 0);
  assert.strictEqual(j.getState().contacts.length, 0);
});

// ── checkpoint / resume across a "relaunch" ───────────────────────────────────────────────────────
test('checkpoint: a completed scan survives a relaunch via the userData checkpoint', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-job-'));
  const checkpointPath = path.join(dir, 'assistant-scan.json');
  try {
    const first = job.createAssistantJob({
      scanImessage: () => [SARAH],
      scanWhatsapp: () => [],
      getProvider: () => makeFakeProvider(),
      listContacts: () => CONTACTS,
      checkpointPath,
    });
    await first.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });
    assert.ok(fs.existsSync(checkpointPath), 'checkpoint written on ready');

    // Simulate a relaunch: a brand-new job instance rehydrates the completed scan.
    const relaunched = job.createAssistantJob({ checkpointPath });
    const resumed = relaunched.rehydrate();

    assert.strictEqual(resumed, true);
    const snap = relaunched.getState();
    assert.strictEqual(snap.state, 'ready');
    assert.strictEqual(snap.contacts.length, 1);

    // Clearing drops the on-disk checkpoint (privacy + no stale resume).
    relaunched.clear();
    assert.strictEqual(fs.existsSync(checkpointPath), false);
    assert.strictEqual(relaunched.getState().state, 'idle');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rehydrate: a stale checkpoint owner card is re-resolved to the current profile on relaunch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-job-'));
  const checkpointPath = path.join(dir, 'assistant-scan.json');
  try {
    // Hand-write a checkpoint exactly like a pre-fix scan persisted: a settled `ready` scan whose owner
    // card is a bare `me/unknown` (no name / personId / photo / isOwner). This reproduces the reported
    // bug where a relaunch rehydrated a stale owner card and kept showing a generic, unlinked "You".
    const staleCheckpoint = {
      v: job.CHECKPOINT_VERSION,
      state: 'ready',
      counts: { scanned: 1, candidates: 1, processed: 1, total: 1 },
      meta: { provider: 'apple-fm', scope: 'all', reviewMode: 'review', providerCount: 1, startedAt: 1, finishedAt: 2 },
      autoApplied: null,
      staged: [
        {
          handle: 'me/unknown',
          personId: null,
          personName: null,
          photoUri: undefined,
          matched: false,
          findings: [{ id: 'f1', kind: 'family', name: 'Dad', relationship: 'father', models: ['fake'], sources: [] }],
        },
      ],
    };
    fs.writeFileSync(checkpointPath, JSON.stringify(staleCheckpoint));

    // Relaunch with the profile now available (the desktop DB has the synced settings) — same shape
    // main.js getOwnerIdentity yields from appdb.getUserProfile().
    const relaunched = job.createAssistantJob({
      checkpointPath,
      listContacts: () => CONTACTS,
      getOwnerIdentity: () => ({
        displayName: 'Ryan Holmes',
        handles: ['+1 (604) 785-2476', 'ryanh@loi.vc'],
        photoUri: 'data:image/jpeg;base64,PROFILE',
        selfPersonId: job.SELF_PROFILE_PERSON_ID,
      }),
    });
    const resumed = relaunched.rehydrate();

    assert.strictEqual(resumed, true);
    const owner = relaunched.getState().contacts[0];
    assert.strictEqual(owner.isOwner, true, 'the rehydrated owner card is now flagged isOwner');
    assert.strictEqual(owner.personName, 'Ryan Holmes', 'shows the real profile name, not a bare "You"');
    assert.strictEqual(owner.personId, job.SELF_PROFILE_PERSON_ID, 'links to the self/"You" person');
    assert.strictEqual(owner.photoUri, 'data:image/jpeg;base64,PROFILE', 'shows the profile avatar');
    assert.strictEqual(owner.matched, true);
    assert.strictEqual(owner.findings.length, 1, 'findings survive the re-resolution');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rehydrate: a checkpoint written before birthdayConfirmed existed is re-derived AND re-saved', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-job-'));
  const checkpointPath = path.join(dir, 'assistant-scan.json');
  try {
    // The shape actually found on disk: a settled scan from BEFORE makeFinding learned to compute
    // birthdayConfirmed/subjectName, so those fields are simply absent — which is why the review card
    // read "Date mentioned · December 30" for the user's real birthday. CHECKPOINT_VERSION guards the
    // envelope, not the finding, so this rehydrates rather than being discarded.
    const staleCheckpoint = {
      v: job.CHECKPOINT_VERSION,
      state: 'ready',
      counts: { scanned: 1, candidates: 1, processed: 1, total: 1 },
      meta: { provider: 'apple-fm', scope: 'all', reviewMode: 'review', providerCount: 1, startedAt: 1, finishedAt: 2 },
      autoApplied: null,
      staged: [{
        handle: '+12145364007',
        personId: 'p-jeff',
        personName: 'Jeff Rosenthal',
        matched: true,
        findings: [{
          kind: 'birthday',
          models: ['apple-fm'],
          sources: [{ id: '176965', source: 'imessage', date: '2024-10-25', is_from_me: 1, snippet: OUTBOUND_CHEATER_BIRTHDAY, text: OUTBOUND_CHEATER_BIRTHDAY }],
          sourceKinds: ['imessage'],
          bothModelsAgreed: false,
          id: '+12145364007::birthday::cheater|12-30',
          person: 'cheater',
          date: 'December 30',
          md: '12-30',
          highConfidence: true,
          autoEligible: true,
          defaultAccept: true,
        }],
      }],
    };
    fs.writeFileSync(checkpointPath, JSON.stringify(staleCheckpoint));

    const relaunched = job.createAssistantJob({
      checkpointPath,
      listContacts: () => [],
      getOwnerIdentity: () => ({ displayName: 'Ryan Holmes', handles: [], selfPersonId: 'self-person-1' }),
    });
    assert.strictEqual(relaunched.rehydrate(), true);

    const contacts = relaunched.getState().contacts;
    assert.deepStrictEqual(contacts.map((c) => c.handle), ['me/unknown'], 'it was never Jeff’s birthday');
    const finding = contacts[0].findings[0];
    assert.strictEqual(finding.birthdayConfirmed, true, 'no longer undefined');
    assert.strictEqual(finding.ownerBirthday, true);
    assert.strictEqual(contacts[0].personId, 'self-person-1');

    // The corrected staging is written back, so the on-disk copy stops being stale and the next
    // launch (and anyone inspecting the file) sees the fixed classification.
    const onDisk = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
    assert.strictEqual(onDisk.staged[0].handle, 'me/unknown');
    assert.strictEqual(onDisk.staged[0].findings[0].birthdayConfirmed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('start: a hard iMessage read failure surfaces as error, not a silent empty result (#1)', async () => {
  const states = [];
  let extractCalls = 0;
  const j = job.createAssistantJob({
    scanImessage: () => { throw new Error('Could not open the Messages database (chat.db): SQLITE_CANTOPEN'); },
    scanWhatsapp: () => [], // WhatsApp yields nothing → the run is empty AND the primary source failed
    getProvider: () => ({ isAvailable: async () => ({ available: true }), extract: async () => { extractCalls += 1; return []; } }),
    listContacts: () => CONTACTS,
    emit: (snap) => states.push(snap.state),
  });

  const result = await j.start({ provider: 'fake', scope: '2y' });

  assert.strictEqual(result.ok, false);
  assert.match(result.error, /Couldn’t read your Messages/);
  assert.strictEqual(j.getState().state, 'error');
  assert.match(j.getState().error, /Messages database/);
  assert.strictEqual(extractCalls, 0, 'never reaches extraction when the scan failed');
  assert.ok(!states.includes('ready'), 'a failed scan must not masquerade as a ready empty result');
});

test('start: an iMessage failure is non-fatal when WhatsApp still yields candidates (#1)', async () => {
  const bridge = makeFakeBridge();
  const j = job.createAssistantJob({
    scanImessage: () => { throw new Error('chat.db locked'); },
    scanWhatsapp: () => [TOMMY], // still have something to work with → proceed, don't error out
    getProvider: () => makeFakeProvider(),
    listContacts: () => CONTACTS,
    forwardWrite: bridge.forwardWrite,
  });

  const result = await j.start({ provider: 'fake', scope: '2y', reviewMode: 'review' });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(j.getState().state, 'ready');
});

test('start: an unavailable provider transitions to error', async () => {
  const j = job.createAssistantJob({
    scanImessage: () => [SARAH],
    scanWhatsapp: () => [],
    getProvider: () => makeFakeProvider({ available: false }),
    listContacts: () => CONTACTS,
  });

  const result = await j.start({ provider: 'fake', scope: '2y' });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(j.getState().state, 'error');
});
