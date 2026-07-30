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

test('buildTeaser: a date-range message is teased as "Date mentioned", NOT a birthday (reported bug)', () => {
  const guarded = { family: [], birthdays: [{ person: 'mom', date: 'June 18' }] };
  const sourceText = 'My mom will be coming here around June 18th- July 10th so it works out perfect';

  const teaser = job.buildTeaser(guarded, { sourceText, contactName: 'Kate' });

  assert.ok(teaser.text.includes('Date mentioned · June 18'));
  assert.ok(!teaser.text.toLowerCase().includes('birthday')); // never asserts a birthday
  assert.ok(!teaser.text.includes('🎂'));
  assert.ok(!teaser.text.includes('mom')); // no phantom name from the noisy person word
  assert.ok(!teaser.text.includes('Kate')); // and no phantom "Kate's birthday" from the contact name
});

test('buildTeaser: the "December 11th after school" message is teased as a date, not a birthday', () => {
  const guarded = { family: [], birthdays: [{ person: 'them', date: 'December 11' }] };
  const sourceText = 'Babe December 11th after school - we all go to Vancouver';

  const teaser = job.buildTeaser(guarded, { sourceText });

  assert.ok(teaser.text.includes('Date mentioned · December 11'));
  assert.ok(!teaser.text.toLowerCase().includes('birthday'));
  assert.ok(!teaser.text.includes('them'));
});

test('buildTeaser: a CONFIRMED birthday with a pronoun subject uses the no-name birthday phrasing', () => {
  const guarded = { family: [], birthdays: [{ person: 'them', date: 'June 18' }] };

  const teaser = job.buildTeaser(guarded, { sourceText: 'my birthday is June 18' });

  assert.strictEqual(teaser.kind, 'birthday');
  assert.ok(teaser.text.includes('🎂 Birthday · June 18')); // birthday asserted, but no fake name
  assert.ok(!teaser.text.includes('them')); // the pronoun is never surfaced as a name
});

test('buildTeaser: with no source text a date defaults to "Date mentioned" (never an unevidenced birthday)', () => {
  const guarded = { family: [], birthdays: [{ person: 'Sarah', date: 'March 3' }] };

  const teaser = job.buildTeaser(guarded);

  assert.ok(teaser.text.includes('Date mentioned · March 3'));
  assert.ok(!teaser.text.toLowerCase().includes('birthday'));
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

  assert.deepStrictEqual(guarded, { family: [], birthdays: [] });
  assert.strictEqual(teaser, null);
});

// ── stageAggregate ────────────────────────────────────────────────────────────────────────────────
test('stageAggregate: builds per-contact findings with resolution + confidence flags', () => {
  const aggregated = {
    '+15551234567': {
      family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3', models: ['fake'], sources: [{ id: '1001', source: 'imessage', snippet: 's' }] }],
      birthdays: [{ person: 'Sarah', date: 'March 3', md: '3-3', models: ['fake'], sources: [{ id: '1001', source: 'imessage', snippet: 's' }] }],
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

// ── per-match rejections filter ─────────────────────────────────────────────────────────────────
test('filterRejectedContacts: drops the rejected finding and any contact left empty', () => {
  const aggregated = {
    '+15551234567': {
      family: [{ name: 'Sarah', relationship: 'wife', birthday: 'March 3', models: ['fake'], sources: [{ id: '1001', source: 'imessage', snippet: 's' }] }],
      birthdays: [{ person: 'Sarah', date: 'March 3', md: '3-3', models: ['fake'], sources: [{ id: '1001', source: 'imessage', snippet: 's' }] }],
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
