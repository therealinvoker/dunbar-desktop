'use strict';

// ASSISTANT BACKGROUND JOB (WS-E) — the INTEGRATOR that wires the merged WS-A/B/C/D seams into one
// background Discover job + review/apply flow.
//
// This lives in MAIN (as a singleton, created once from main.js) so a long extraction survives the
// user navigating away from the Assistant chrome view (to the app tabs or other chrome views) and
// back. The renderer is a dumb view: it starts a job, subscribes to progress, and re-reads the whole
// state (`getState()`) whenever the view (re)opens — so navigate-away/rehydrate is just "read the
// singleton's current snapshot".
//
// PIPELINE (start → ready):
//   1. scanning   — run BOTH candidate producers (iMessage + WhatsApp), bounded by the user's scope
//                   (time window → `since`; default 2 years) and a hard cap.
//   2. extracting — feed the combined candidates to the SELECTED provider's extract(); results arrive
//                   in INPUT ORDER so we map them back by index (candidate ids can collide across
//                   sources — iMessage ROWID vs WhatsApp Z_PK — so we never key on id here).
//   3. guard + aggregate — per-candidate guardExtraction() then aggregate() into per-contact staging;
//                   each provider-run record is tagged with `model` so aggregate's models[] reflects
//                   agreement (drives the "both models agreed" tag + the two-provider confidence bar).
//   4. resolve    — each candidate handle (phone/email/WhatsApp-JID→phone) → a person via the app's
//                   normalized contact_points key; unmatched → offered as "create as new".
//   5. route      — review mode (default) stages everything for review; auto-apply mode writes the
//                   high-confidence, iMessage-grounded findings immediately (fill-empty-only) and
//                   still surfaces the remainder + ALL WhatsApp findings (M4) for review.
//
// STATE: idle | scanning | extracting | ready | error | applying | done, with counts
// (scanned/candidates/processed/total). Emits an `assistant-progress` snapshot on every transition
// and throttled during extraction. Cancelable via an AbortController. The completed staging is held
// in main memory AND checkpointed to userData so a relaunch can show the last completed scan.
//
// PRIVACY: only guard-passed findings + their evidence message(s) are staged/checkpointed — each
// finding carries the source message text (full, so the reviewer can see exactly what the model
// saw) plus a short snippet. Nothing beyond a finding's own evidence is retained. The checkpoint is
// dropped on apply(done)/clear.

const fs = require('node:fs');
const guards = require('./assistantGuards');
const { findingRejectionSignature } = require('./assistantRejections');

// The wire version of the checkpoint envelope — bump if the staged shape changes incompatibly.
const CHECKPOINT_VERSION = 1;

// The reserved person id for the USER's own self/"You" card. dunbar-app builds a SYNTHETIC self person
// from the profile settings (user_display_name / user_profile_image) rather than a real `people` row —
// it reuses the "You" circle column's reserved key (see dunbar-app SELF_COLUMN_KEY / SELF_PROFILE_PERSON_ID).
// The desktop mirrors that id here so an owner review card whose profile has no matching self-contact
// row still LINKS to the user's self profile (a stable, non-null personId) — which both reads as "You"
// and, crucially, keeps apply on the fill-existing path so it can NEVER spawn a duplicate new person.
const SELF_PROFILE_PERSON_ID = 'you';

// ── scope → time window ─────────────────────────────────────────────────────────────────────────
const SCOPE_YEARS = { '1y': 1, '2y': 2, '5y': 5 };
const DEFAULT_SCOPE = '2y';

/**
 * Turn a scan-scope selector into a lower time bound (a Date) for the producers, or `null` for "all".
 * Unknown/blank scopes fall back to the 2-year default (M5). `now` is injectable for tests.
 * @param {string} scope  '1y' | '2y' | '5y' | 'all'
 * @param {number} [now]  epoch ms
 * @returns {Date|null}
 */
function scopeToSince(scope, now = Date.now()) {
  if (scope === 'all') return null;
  const years = SCOPE_YEARS[scope] || SCOPE_YEARS[DEFAULT_SCOPE];
  const d = new Date(now);
  d.setFullYear(d.getFullYear() - years);
  return d;
}

// ── handle → person matching ─────────────────────────────────────────────────────────────────────
/**
 * Normalize a raw handle (an iMessage handle, an email, or WhatsApp digits) into the SAME key space
 * the app's `contact_points.normalized_key` uses: emails lowercased/trimmed; phones reduced to their
 * last-10 digits (mirrors appdb's BACKFILL_CONTACT_POINTS_SQL `substr(..., -10)`). Returns a prefixed
 * key (`email:` / `phone:`) so a 10-digit-looking email local part can't collide with a phone, or
 * `null` when nothing usable (e.g. the "me/unknown" sentinel or a too-short number).
 * @param {string} handle
 * @returns {string|null}
 */
function normalizeHandleKey(handle) {
  if (handle == null) return null;
  const raw = String(handle).trim();
  if (!raw || raw === 'me/unknown') return null;
  if (raw.includes('@')) {
    const email = raw.toLowerCase();
    return email ? `email:${email}` : null;
  }
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7) return null; // too short to be a real phone number
  return `phone:${digits.slice(-10)}`;
}

/**
 * Build a lookup index from the app's contacts (as returned by appdb.listContactsForSearch:
 * `[{ personId, name, values: string[] }]`) mapping each normalized identity key → { personId, name }.
 * First writer wins on a key collision so a stable, deterministic resolution is chosen.
 * @param {Array<{personId:string,name:string,values?:string[]}>} contacts
 * @returns {Map<string,{personId:string,name:string}>}
 */
function buildContactIndex(contacts) {
  const index = new Map();
  for (const c of contacts || []) {
    if (!c || !c.personId) continue;
    for (const value of c.values || []) {
      const key = normalizeHandleKey(value);
      if (key && !index.has(key)) {
        // Keep the resolved-person shape minimal ({ personId, name }); only attach photoUri when the
        // contact actually has a thumbnail, so callers/tests that resolve a photo-less contact still
        // see the plain shape and the review card falls back to initials.
        const person = { personId: c.personId, name: c.name };
        if (c.photoUri) person.photoUri = c.photoUri;
        index.set(key, person);
      }
    }
  }
  return index;
}

/**
 * Resolve a candidate handle to a person via the index, or `null` when unmatched (→ "create as new").
 * @param {string} handle
 * @param {Map<string,{personId:string,name:string}>} index
 * @returns {{personId:string,name:string}|null}
 */
function resolvePerson(handle, index) {
  const key = normalizeHandleKey(handle);
  if (!key || !index) return null;
  return index.get(key) || null;
}

// ── owner (self) identity ──────────────────────────────────────────────────────────────────────────
/**
 * Whether a contact handle IS the account owner (i.e. the thread party is the user themselves). Two
 * cases count as the owner:
 *   1. the `me/unknown` sentinel the scanners emit when a candidate's counterparty is the user / can't
 *      be determined (a note-to-self, a from-me message with an unresolved recipient); and
 *   2. a handle that normalizes to one of the owner's OWN phone/email keys (a self-contact / "My Card").
 * `ownerKeys` is the pre-normalized Set of the owner's handle keys (see stageAggregate).
 * @param {string} handle
 * @param {Set<string>} ownerKeys
 * @returns {boolean}
 */
function handleIsOwner(handle, ownerKeys) {
  if (handle == null) return false;
  if (String(handle).trim() === 'me/unknown') return true;
  const key = normalizeHandleKey(handle);
  return Boolean(key && ownerKeys && ownerKeys.has(key));
}

/**
 * Resolve the account owner into a review-card profile ({ personId, name, photoUri, matched }).
 *
 * PRECEDENCE (so the owner card shows the user's REAL profile and links to their self/"You" card):
 *   1. A self-CONTACT people row — one of the owner's OWN handles matching a person in the contact
 *      index (the user imported themselves as a contact). This is best: a real personId + stored photo,
 *      surfaced via the existing avatar path.
 *   2. The user's synthetic self PROFILE — when no self-contact row matched but the user HAS a profile
 *      (a display name, a handle, or a profile photo). dunbar-app stores this profile in `settings`
 *      (user_display_name / user_profile_image), NOT as a `people` row, so step 1 can't find it. We
 *      fall back to the reserved SELF_PROFILE_PERSON_ID + the profile photo threaded on `owner`, so the
 *      card still links to "You" (a stable, non-null personId → apply never "creates a new person") and
 *      shows the user's avatar.
 *   3. Unknown owner (no profile at all, e.g. a bare `me/unknown` note-to-self) → no self link
 *      (personId null), preserving the pre-existing safety net.
 *
 * The display name prefers the configured owner display name, then the resolved self-contact name, and
 * finally the literal string "You" so the card is never blank.
 * @param {{displayName?:string,handles?:string[],photoUri?:string|null,selfPersonId?:string|null}} owner
 * @param {Map} index
 * @returns {{personId:string|null,name:string,photoUri:string|null,matched:boolean}}
 */
function resolveOwnerProfile(owner, index) {
  let personId = null;
  let selfName = '';
  let photoUri = null;
  for (const h of (owner && owner.handles) || []) {
    const p = resolvePerson(h, index);
    if (p) {
      personId = p.personId;
      selfName = p.name || '';
      photoUri = p.photoUri || null;
      break;
    }
  }
  const displayName = String((owner && owner.displayName) || '').trim();
  const profilePhoto = (owner && owner.photoUri) || null;
  // A profile "exists" (→ link to the self/You card) once the user has ANY of a display name, a handle,
  // or a profile photo. A truly blank owner (bare `me/unknown`, no profile) stays unlinked.
  const hasProfile = Boolean(displayName || ((owner && owner.handles) || []).length || profilePhoto);
  const selfPersonId = hasProfile ? ((owner && owner.selfPersonId) || SELF_PROFILE_PERSON_ID) : null;
  const resolvedPersonId = personId || selfPersonId;
  return {
    personId: resolvedPersonId,
    name: displayName || selfName || 'You',
    photoUri: photoUri || profilePhoto,
    matched: Boolean(resolvedPersonId),
  };
}

/**
 * Re-resolve the OWNER card(s) inside an already-staged contact list against the CURRENT owner profile
 * + contact index, upgrading each owner card in place (real name + avatar + self-person link + isOwner)
 * while leaving every other contact and all findings untouched. Returns a NEW array (never mutates).
 *
 * WHY: the completed-scan CHECKPOINT persists the staged owner card as it was resolved AT SCAN TIME. A
 * checkpoint written before the user set up their profile — or before owner resolution existed at all
 * (its owner card carries a bare `me/unknown` handle, `personName: null`, no `isOwner`) — would, on a
 * later relaunch, rehydrate that STALE card verbatim and keep showing a generic "You" with no real name,
 * avatar, or self link. Re-resolving on rehydrate upgrades that card to the user's current profile so
 * the fix reaches an existing scan without forcing a re-run. Owner-ness is re-derived from the CURRENT
 * owner keys + the persisted `isOwner`/`me/unknown` sentinel (the same test stageAggregate uses).
 * @param {Array} contacts
 * @param {Map} index
 * @param {{displayName?:string,handles?:string[],photoUri?:string|null,selfPersonId?:string|null}|null} owner
 * @returns {Array}
 */
function reresolveOwnerContacts(contacts, index, owner) {
  if (!Array.isArray(contacts) || !contacts.length || !owner) {
    return Array.isArray(contacts) ? contacts : [];
  }
  const ownerKeys = new Set();
  for (const h of owner.handles || []) {
    const k = normalizeHandleKey(h);
    if (k) ownerKeys.add(k);
  }
  const ownerProfile = resolveOwnerProfile(owner, index);
  return contacts.map((c) => {
    const isOwner = Boolean(c && (c.isOwner || handleIsOwner(c && c.handle, ownerKeys)));
    if (!isOwner) return c;
    return {
      ...c,
      personId: ownerProfile.personId,
      personName: ownerProfile.name,
      photoUri: ownerProfile.photoUri,
      matched: ownerProfile.matched,
      isOwner: true,
    };
  });
}

// ── confidence + routing ─────────────────────────────────────────────────────────────────────────
/** The distinct source kinds ('imessage'|'whatsapp') a finding is grounded in. */
function findingSourceKinds(finding) {
  const kinds = new Set();
  for (const s of (finding && finding.sources) || []) {
    if (s && s.source) kinds.add(s.source);
  }
  return kinds;
}

/**
 * High-confidence classification (M1). A finding that reached staging has ALREADY passed the name/date
 * presence guards (guardExtraction drops everything else), so the only extra bar is provider agreement
 * when TWO providers ran: with `providerCount >= 2`, require the fact to have been found by ≥2 models
 * (both agree). A single-provider run is high-confidence purely on the guards (M1's stated assumption).
 * @param {{models?:string[]}} finding
 * @param {{providerCount?:number}} [opts]
 * @returns {boolean}
 */
function isHighConfidence(finding, { providerCount = 1 } = {}) {
  if (!finding) return false;
  if (providerCount >= 2) return Array.isArray(finding.models) && finding.models.length >= 2;
  return true;
}

/**
 * Whether a finding may be AUTO-APPLIED (auto-apply mode). It must be high-confidence AND grounded in
 * iMessage. Requiring an iMessage source keeps WhatsApp-only findings out of auto-apply (M4: WhatsApp
 * always goes to review in v1); a fact corroborated by BOTH sources is still iMessage-grounded and may
 * auto-apply. (Auto-apply also only targets MATCHED contacts — creating a brand-new person is always a
 * user decision — but that gate lives in the routing step, which has the contact context.)
 * @param {object} finding
 * @param {{providerCount?:number}} [opts]
 * @returns {boolean}
 */
function autoApplyEligible(finding, { providerCount = 1 } = {}) {
  if (!isHighConfidence(finding, { providerCount })) return false;
  return findingSourceKinds(finding).has('imessage');
}

// ── staging (aggregate → review model) ────────────────────────────────────────────────────────────
/** Stable, deterministic finding id (so accept/reject + apply can reference a finding by id). */
function familyFindingId(handle, name, relationship) {
  return `${handle}::family::${String(name).toLowerCase()}|${relationship}`;
}
function birthdayFindingId(handle, person, md) {
  return `${handle}::birthday::${String(person).toLowerCase()}|${md}`;
}

/** Parse a finding's canonical "Mon D" birthday string into { month, day } (or null). */
function parseFindingBirthday(finding) {
  if (!finding) return null;
  // Birthday findings carry an `md` dateKey ("m-d"); family findings carry a canonical "Mon D" string.
  if (finding.md) {
    const [m, d] = String(finding.md).split('-').map((n) => parseInt(n, 10));
    if (Number.isInteger(m) && Number.isInteger(d)) return { month: m, day: d };
  }
  // family findings carry a "Mon D" string in `birthday`; birthday findings carry it in `date`.
  return guards.parseDate(finding.birthday || finding.date);
}

/**
 * Turn one aggregated family/birthday slot into a review FINDING enriched with confidence flags.
 * @param {'family'|'birthday'} kind
 */
function makeFinding(kind, handle, slot, providerCount) {
  const sources = Array.isArray(slot.sources) ? slot.sources : [];
  const models = Array.isArray(slot.models) ? slot.models : [];
  const base = {
    kind,
    models,
    sources,
    sourceKinds: [...findingSourceKinds({ sources })].sort(),
    bothModelsAgreed: models.length >= 2,
  };
  if (kind === 'family') {
    Object.assign(base, {
      id: familyFindingId(handle, slot.name, slot.relationship),
      name: slot.name,
      relationship: slot.relationship,
      birthday: slot.birthday || null,
    });
  } else {
    // aggregate()'s birthday slot omits the dateKey, so derive it from the canonical "Mon D" date.
    const md = slot.md || guards.dateKey(guards.parseDate(slot.date));
    // A grounded date is NOT automatically a birthday. The model emits a "birthday" finding for ANY
    // date it reads ("coming June 18th", "December 11th after school"), so we only treat it AS a
    // birthday when at least one source message carries explicit birthday language (hasBirthdayCue).
    // Otherwise it's just a date the message mentioned, and the review card labels it as such.
    const cueText = sources.map((s) => (s && (s.text || s.snippet)) || '').join('\n');
    const birthdayConfirmed = guards.hasBirthdayCue(cueText);
    // The model's `person` word is noisy for date mentions ("them", "mom"): a pronoun or bare kinship
    // role is not a real name. Only surface it as the birthday's subject when it's an actual given name
    // (shared helper so the live teaser cleans the subject exactly the same way).
    Object.assign(base, {
      id: birthdayFindingId(handle, slot.person, md),
      person: slot.person,
      subjectName: guards.birthdaySubjectName(slot.person),
      date: slot.date,
      md,
      birthdayConfirmed,
    });
  }
  base.highConfidence = isHighConfidence(base, { providerCount });
  base.autoEligible = autoApplyEligible(base, { providerCount });
  base.defaultAccept = base.highConfidence; // smart default-accept (M1/§E)
  // A "birthday" we can't evidence in the text (just a date the message mentioned) is never
  // auto-applied and never pre-accepted — writing it as a birthday would assert something we don't
  // know. The reviewer can still opt in manually; the card is explicit that it's only a mention.
  if (kind === 'birthday' && !base.birthdayConfirmed) {
    base.autoEligible = false;
    base.defaultAccept = false;
  }
  return base;
}

/**
 * Transform aggregate() output ({ handle: { family[], birthdays[] } }) into an array of per-contact
 * staging objects, resolving each handle to a person and enriching every finding with confidence flags.
 * @param {Object<string,{family:Array,birthdays:Array}>} aggregated
 * @param {Map} index
 * @param {{providerCount?:number}} [opts]
 * @returns {Array}
 */
function stageAggregate(aggregated, index, { providerCount = 1, owner = null } = {}) {
  // Pre-compute the owner's normalized handle keys + resolved self-profile ONCE so every contact can be
  // cheaply tested for "is this the account owner?" (see handleIsOwner) and, when it is, rendered as the
  // user's own profile ("You" + their avatar) instead of the raw "me/unknown" sentinel or self-handle.
  const ownerKeys = new Set();
  let ownerProfile = null;
  if (owner) {
    for (const h of owner.handles || []) {
      const k = normalizeHandleKey(h);
      if (k) ownerKeys.add(k);
    }
    ownerProfile = resolveOwnerProfile(owner, index);
  }

  const contacts = [];
  for (const [handle, data] of Object.entries(aggregated || {})) {
    const findings = [];
    for (const f of data.family || []) findings.push(makeFinding('family', handle, f, providerCount));
    for (const b of data.birthdays || []) findings.push(makeFinding('birthday', handle, b, providerCount));
    if (!findings.length) continue;

    // The thread party IS the account owner → stage as the user's own profile so the review card shows
    // their display name (or "You") + avatar rather than "me/unknown". `isOwner` lets the renderer skip
    // the "create as new" affordance (the owner is never a new person) and pick the right label/avatar.
    if (owner && handleIsOwner(handle, ownerKeys)) {
      contacts.push({
        handle,
        personId: ownerProfile.personId,
        personName: ownerProfile.name,
        photoUri: ownerProfile.photoUri,
        matched: ownerProfile.matched,
        isOwner: true,
        findings,
      });
      continue;
    }

    const person = resolvePerson(handle, index);
    contacts.push({
      handle,
      personId: person ? person.personId : null,
      personName: person ? person.name : null,
      // Optional avatar (data: URI) for the matched person, so the review card can show it beside the
      // name; null for unmatched handles or people without a stored photo.
      photoUri: person ? person.photoUri || null : null,
      matched: Boolean(person),
      findings,
    });
  }
  return contacts;
}

// ── per-match rejections (desktop-local suppression) ───────────────────────────────────────────────
/**
 * Drop every finding whose signature is in `rejected` (the reviewer marked it "not related"), and drop
 * any contact left with no findings. The finding signature is computed with the SAME shared scheme the
 * appdb WRITE path uses (lib/assistantRejections), so a rejection stored at write time reliably matches
 * here at read/aggregate time — keeping a rejected match off the current view, off rehydrate, and off
 * every future scan. Returns a NEW array (never mutates the input) so callers can compare/replace.
 * @param {Array} contacts   staged per-contact objects (from stageAggregate / a checkpoint)
 * @param {Set<string>} rejected  the loaded rejection signatures
 * @returns {Array}
 */
function filterRejectedContacts(contacts, rejected) {
  if (!rejected || rejected.size === 0) return Array.isArray(contacts) ? contacts : [];
  const out = [];
  for (const c of contacts || []) {
    const kept = (c.findings || []).filter((f) => !rejected.has(findingRejectionSignature(c, f)));
    if (kept.length) out.push({ ...c, findings: kept });
  }
  return out;
}

// ── live progress teaser ──────────────────────────────────────────────────────────────────────────
/**
 * Build a terse, SINGLE-LINE teaser from a guard-PASSED extraction for one candidate — the "subway
 * flip" content shown live in the progress toast while extraction runs. PURE + unit-tested.
 *
 * PRIVACY: this only ever surfaces the exact fields the review list already shows (a name, a
 * relationship, a "Mon D" date) — NEVER the raw message text/snippet. Callers must pass the output of
 * `guardExtraction()` (so hallucinated names/leaked dates are already dropped); a raw model extraction
 * must never be handed here.
 *
 * Prefers the richer family relationship over a bare birthday, and leads with the resolved contact
 * name when known ("Sara · husband Alex"), else with the finding itself ("Alex · husband"). Returns
 * null when nothing survived the guard.
 *
 * BIRTHDAY vs DATE-IN-TEXT: a guard-passed date is NOT automatically a birthday (the model emits a
 * "birthday" for any date it reads). The teaser only ASSERTS a birthday when the source text carries
 * explicit birthday language (`hasBirthdayCue(opts.sourceText)`) — matching the review card's
 * `birthdayConfirmed` gate — and reuses the cleaned `birthdaySubjectName` (never the raw noisy
 * "them"/"mom" word). An unconfirmed date is teased honestly as "📅 Date mentioned · <date>", never a
 * birthday. `opts.sourceText` is used ONLY to classify; it is never surfaced (privacy is preserved).
 *
 * @param {{family?:Array,birthdays?:Array}} guarded  output of guards.guardExtraction (already cleaned)
 * @param {{ contactName?: string|null, sourceText?: string }} [opts]
 * @returns {{ text:string, kind:'family'|'birthday' }|null}
 */
function buildTeaser(guarded, { contactName = null, sourceText = '' } = {}) {
  if (!guarded || typeof guarded !== 'object') return null;
  const family = Array.isArray(guarded.family) ? guarded.family : [];
  const birthdays = Array.isArray(guarded.birthdays) ? guarded.birthdays : [];

  const lead = contactName ? String(contactName).trim() : '';

  const f = family.find((x) => x && x.name);
  if (f) {
    const rel = f.relationship ? String(f.relationship).trim() : 'family';
    const bday = f.birthday ? ` · ${f.birthday}` : '';
    const text = lead
      ? `${lead} · ${rel} ${f.name}${bday}`
      : `${f.name} · ${rel}${bday}`;
    return { text: `👨‍👩‍👧 ${text}`, kind: 'family' };
  }

  const b = birthdays.find((x) => x && x.date);
  if (b) {
    // Only call it a birthday when the words actually say so; otherwise it's just a date mentioned.
    if (guards.hasBirthdayCue(sourceText)) {
      const subject = guards.birthdaySubjectName(b.person);
      const who = subject ? `${subject}’s birthday` : 'Birthday';
      return { text: `🎂 ${who} · ${b.date}`, kind: 'birthday' };
    }
    return { text: `📅 Date mentioned · ${b.date}`, kind: 'birthday' };
  }

  return null;
}

// ── apply dispatch mapping ────────────────────────────────────────────────────────────────────────
/**
 * PURE apply planner. Given the staged contacts (indexed by finding id) and the renderer's accept
 * payload, produce an ordered list of write INTENTS ({ op, input, findingId, targetKey }) WITHOUT
 * touching the write bridge — so the birthday/relationship/create dispatch mapping is unit-testable.
 *
 * payload shape:
 *   { contacts: [ {
 *       handle,
 *       personId,                     // resolved target person (null → create)
 *       createAsNew?: boolean,        // create a new person from this handle
 *       newPerson?: { name, phone?, email? },
 *       acceptedFindingIds: string[],
 *       replaceFindingIds?: string[], // birthdays the user ticked "replace" (overwrite)
 *       relationshipOverrides?: { [findingId]: string }, // user-edited relationship → overrides the model
 *   } ] }
 *
 * Mapping (per §5): birthday → forwardWrite('update', { id, birthday, overwrite? }); family →
 * forwardWrite('addRelationships', { id, relationships[] }); unmatched "create as new" →
 * forwardWrite('create', {...}) FIRST, then relationships/birthday against the new id.
 *
 * A create intent carries `resolveId:true` so the executor threads the created person's id into the
 * follow-on relationship/birthday intents for that contact.
 *
 * @param {Map<string,object>} findingById
 * @param {object} payload
 * @returns {{ intents:Array, invalid:Array }}
 */
function planApply(findingById, payload) {
  const intents = [];
  const invalid = [];
  const contacts = (payload && Array.isArray(payload.contacts)) ? payload.contacts : [];

  for (let ci = 0; ci < contacts.length; ci += 1) {
    const c = contacts[ci] || {};
    const acceptedIds = Array.isArray(c.acceptedFindingIds) ? c.acceptedFindingIds : [];
    if (!acceptedIds.length) continue;
    const replace = new Set(Array.isArray(c.replaceFindingIds) ? c.replaceFindingIds : []);
    // Per-finding relationship overrides the reviewer edited in the card (finding id → chosen word).
    const relOverrides = (c.relationshipOverrides && typeof c.relationshipOverrides === 'object')
      ? c.relationshipOverrides : {};
    const contactTag = `c${ci}`; // stable per-contact tag so create→children thread the new id

    const accepted = acceptedIds
      .map((id) => findingById.get(id))
      .filter(Boolean);
    if (!accepted.length) continue;

    const needsCreate = Boolean(c.createAsNew) || !c.personId;
    if (needsCreate) {
      const name = c.newPerson && c.newPerson.name ? String(c.newPerson.name).trim() : '';
      if (!name) {
        for (const f of accepted) invalid.push({ findingId: f.id, status: 'invalid', reason: 'a name is required to create a new person' });
        continue;
      }
      intents.push({
        op: 'create',
        resolveId: true,
        contactTag,
        input: {
          name,
          phone: c.newPerson.phone || undefined,
          email: c.newPerson.email || undefined,
        },
      });
    }

    // Batch family findings into ONE addRelationships call; birthdays are per-finding updates.
    const relationships = [];
    const relFindingIds = [];
    for (const f of accepted) {
      if (f.kind === 'family') {
        // The reviewer may edit a finding's relationship in the card before applying; that choice
        // (keyed by finding id) OVERRIDES the model's original. Normalize to the guard's vocabulary
        // form (trimmed + lowercased) so the write matches what relOk/the repository expect.
        const override = relOverrides[f.id];
        const relationship = (override != null && String(override).trim())
          ? String(override).trim().toLowerCase()
          : f.relationship;
        const item = { name: f.name, relationship, source: 'assistant' };
        const bd = parseFindingBirthday(f);
        if (bd) item.birthday = { month: bd.month, day: bd.day, year: null };
        relationships.push(item);
        relFindingIds.push(f.id);
      } else if (f.kind === 'birthday') {
        const bd = parseFindingBirthday(f);
        if (!bd) {
          invalid.push({ findingId: f.id, status: 'invalid', reason: 'unparseable birthday' });
          continue;
        }
        intents.push({
          op: 'update',
          findingId: f.id,
          contactTag,
          input: {
            id: needsCreate ? null : c.personId,
            birthday: { month: bd.month, day: bd.day, year: null },
            overwrite: replace.has(f.id),
          },
        });
      }
    }
    if (relationships.length) {
      intents.push({
        op: 'addRelationships',
        findingIds: relFindingIds,
        contactTag,
        input: { id: needsCreate ? null : c.personId, relationships },
      });
    }
  }

  return { intents, invalid };
}

// ── the job singleton (factory) ───────────────────────────────────────────────────────────────────
function describeError(err) {
  if (!err) return 'unknown error';
  return err.message ? err.message : String(err);
}

/**
 * A cancel-safe PAUSE gate for the extraction feed loop. `pause()` flips the flag; the provider's feed
 * loop suspends BETWEEN candidates by awaiting `wait()` while `isPaused()` is true — keeping the helper
 * child ALIVE (idle) so `resume()` continues instantly with no re-spawn and no lost in-flight results.
 * `release()` wakes waiters WITHOUT unpausing, so a cancel (which aborts the run) can break a loop that
 * is parked on `wait()` without first having to resume it. Mirrors the `aborted`-flag cancel pattern.
 */
function createFeedGate() {
  let paused = false;
  let waiters = [];
  const flush = () => { const pending = waiters; waiters = []; for (const resolve of pending) resolve(); };
  return {
    isPaused: () => paused,
    pause() { paused = true; },
    resume() { paused = false; flush(); },
    release() { flush(); },
    wait() { return new Promise((resolve) => { waiters.push(resolve); }); },
  };
}

/**
 * Create the Assistant background job. All external effects are injected so the whole state machine is
 * unit-testable under `node --test` with no Electron, no native addons, and synthetic candidates:
 *
 * @param {object} [deps]
 * @param {(o:object)=>Array} [deps.scanImessage]   iMessage producer (default: lib/chatdbCandidates)
 * @param {(o:object)=>Array} [deps.scanWhatsapp]   WhatsApp producer (default: lib/whatsappCandidates)
 * @param {(id:string,config:object)=>object} [deps.getProvider]  provider factory (default WS-D registry)
 * @param {()=>Array} [deps.listContacts]           app contacts for handle→person (default: [])
 * @param {(op:string,input:object)=>Promise} [deps.forwardWrite]  WS-C write bridge (default: error)
 * @param {(snapshot:object)=>void} [deps.emit]     progress emitter (default: no-op)
 * @param {string|null} [deps.checkpointPath]       userData checkpoint file (default: null → disabled)
 * @param {()=>number} [deps.now]                   clock (default Date.now)
 * @param {number} [deps.cap]                       per-source candidate cap (default 800)
 */
function createAssistantJob(deps = {}) {
  const {
    scanImessage = (o) => require('./chatdbCandidates').scanCandidates(o),
    scanWhatsapp = (o) => require('./whatsappCandidates').scanCandidates(o),
    getProvider = (id, config) => require('./modelProviders').getProvider(id, config),
    listContacts = () => [],
    // Per-match rejections (desktop-local): `[{ signature, ... }]`. Loaded once per run/rehydrate and
    // turned into a Set of signatures used to DROP any finding the reviewer marked "not related", so a
    // rejection persists across the current view, rehydrate, and future scans. Default → none.
    listRejections = () => [],
    // Resolve the account owner's identity (display name + owned handles) so the extractor + guards
    // know WHO the user is and never label the owner as a contact's relative. Default → unknown owner
    // (the self-guard stays inert). main.js wires this to the synced `settings` profile fields.
    getOwnerIdentity = () => ({ displayName: '', handles: [] }),
    forwardWrite = async () => ({ ok: false, error: 'write bridge unavailable' }),
    emit = () => {},
    checkpointPath = null,
    now = () => Date.now(),
    cap = 800,
    fsImpl = fs,
  } = deps;

  let state = 'idle';
  let counts = { scanned: 0, candidates: 0, processed: 0, total: 0 };
  let staged = []; // per-contact staging objects
  let error = null;
  let controller = null;
  let feedGate = null; // per-run PAUSE gate for the extraction feed loop (see createFeedGate)
  let meta = { provider: null, scope: null, reviewMode: 'review', providerCount: 1, startedAt: null, finishedAt: null };
  let autoApplied = null; // { applied, review } after an auto-apply run

  // Throttle: emit at most ~1%/5-item granularity during extraction so a 800-candidate run doesn't
  // flood IPC. The first and last ticks always emit (via the state transitions around extract()).
  let lastEmitProcessed = -1;

  // 'paused' is an ACTIVE state: a job holds mid-extraction (feed loop suspended, helper alive), so a
  // new run can't start over it and cancel/clear still tear it down.
  const ACTIVE = new Set(['scanning', 'extracting', 'paused', 'applying']);
  const isRunning = () => ACTIVE.has(state);

  /** Read + sanitize the account-owner identity (display name, owned handles, profile avatar, self/"You"
   *  person id) from the injected resolver. Best-effort: any hiccup degrades to an unknown owner (empty
   *  identity → self-guard inert, owner card unlinked). Shared by start() (per-run) and rehydrate()
   *  (so a rehydrated checkpoint's owner card is re-resolved against the CURRENT profile). */
  function currentOwnerIdentity() {
    try {
      const id = getOwnerIdentity();
      if (id && typeof id === 'object') {
        return {
          displayName: String(id.displayName || '').trim(),
          handles: Array.isArray(id.handles) ? id.handles.filter(Boolean).map(String) : [],
          // Carry the user's PROFILE avatar (a CSP-safe data: URI) and self/"You" person id through so
          // resolveOwnerProfile can link the owner card to the synthetic self profile (real name +
          // avatar) even when no self-contact people row matches. Both optional — a caller that omits
          // them degrades to the display-name/initials + reserved SELF_PROFILE_PERSON_ID fallback.
          photoUri: id.photoUri ? String(id.photoUri) : null,
          selfPersonId: id.selfPersonId ? String(id.selfPersonId) : null,
        };
      }
    } catch { /* fall through to the unknown-owner default */ }
    return { displayName: '', handles: [] };
  }

  /** Load the current rejection signatures into a Set (best-effort — a read hiccup degrades to "none
   *  rejected", never throws, so the review list still renders). */
  function loadRejectedSet() {
    try {
      const rows = listRejections() || [];
      return new Set(rows.map((r) => (r && r.signature) || '').filter(Boolean));
    } catch {
      return new Set();
    }
  }

  /** Flat map of finding id → finding across all staged contacts (built lazily for apply). */
  function findingById() {
    const map = new Map();
    for (const c of staged) for (const f of c.findings) map.set(f.id, f);
    return map;
  }

  /** Count findings still needing review (not auto-applied, no terminal apply result yet). */
  function reviewCount() {
    let n = 0;
    for (const c of staged) for (const f of c.findings) if (!f.autoApplied && !f.applyResult) n += 1;
    return n;
  }

  function snapshot() {
    return {
      state,
      counts: { ...counts },
      error,
      provider: meta.provider,
      scope: meta.scope,
      reviewMode: meta.reviewMode,
      providerCount: meta.providerCount,
      startedAt: meta.startedAt,
      finishedAt: meta.finishedAt,
      autoApplied: autoApplied ? { ...autoApplied } : null,
      reviewCount: reviewCount(),
      // formatSyncProgress-compatible fields so the renderer can drive a determinate bar directly.
      total: counts.total,
      received: counts.processed,
      percent: counts.total > 0 ? Math.round((counts.processed / counts.total) * 100) : null,
      indeterminate: counts.total === 0 && (state === 'scanning' || state === 'extracting'),
      contacts: staged,
    };
  }

  function emitSnapshot() {
    try {
      emit(snapshot());
    } catch {
      // A dead renderer must never wedge the job.
    }
  }

  /** Emit the snapshot with EPHEMERAL extras (e.g. a live `teaser`) merged in — not persisted in state
   *  or the checkpoint, so a later rehydrate/getState never carries a stale teaser. */
  function emitSnapshotWith(extra) {
    try {
      emit({ ...snapshot(), ...extra });
    } catch {
      // A dead renderer must never wedge the job.
    }
  }

  function setState(next) {
    state = next;
    emitSnapshot();
  }

  // ── checkpoint (survive a relaunch) ─────────────────────────────────────────────────────────────
  function writeCheckpoint() {
    if (!checkpointPath) return;
    try {
      const body = JSON.stringify({ v: CHECKPOINT_VERSION, state, counts, meta, autoApplied, staged });
      fsImpl.writeFileSync(checkpointPath, body);
    } catch {
      // Best-effort: a failed checkpoint just means no resume offer after a quit.
    }
  }
  function dropCheckpoint() {
    if (!checkpointPath) return;
    try {
      if (fsImpl.existsSync(checkpointPath)) fsImpl.unlinkSync(checkpointPath);
    } catch {
      // ignore
    }
  }
  /** Load a completed (`ready`) scan from disk so a relaunch can show it. Ignores partial/older data. */
  function loadCheckpoint() {
    if (!checkpointPath) return false;
    try {
      if (!fsImpl.existsSync(checkpointPath)) return false;
      const parsed = JSON.parse(fsImpl.readFileSync(checkpointPath, 'utf8'));
      if (!parsed || parsed.v !== CHECKPOINT_VERSION) return false;
      // Only rehydrate a settled scan the user can act on (not an interrupted scanning/extracting run).
      if (parsed.state !== 'ready' && parsed.state !== 'done') return false;
      state = parsed.state;
      counts = parsed.counts || counts;
      meta = parsed.meta || meta;
      autoApplied = parsed.autoApplied || null;
      staged = Array.isArray(parsed.staged) ? parsed.staged : [];
      return true;
    } catch {
      return false;
    }
  }

  // ── auto-apply routing ──────────────────────────────────────────────────────────────────────────
  /**
   * In auto-apply mode, write the high-confidence, iMessage-grounded findings on MATCHED contacts
   * immediately (fill-empty-only), annotate them as auto-applied, and leave the remainder (+ ALL
   * WhatsApp findings, M4) for review. Records an { applied, review } summary for the toast/badge.
   */
  async function runAutoApply() {
    const autoContacts = [];
    for (const c of staged) {
      if (!c.matched || !c.personId) continue; // create-as-new is always a user decision
      // The owner's own thread ("You") can now resolve to a matched self-contact, but auto-writing
      // findings from a note-to-self onto the owner's own person is never desirable — route those to
      // explicit review (this also preserves the pre-owner-resolution behavior, when "me/unknown" was
      // unmatched and thus skipped here).
      if (c.isOwner) continue;
      const acceptedFindingIds = c.findings.filter((f) => f.autoEligible).map((f) => f.id);
      if (acceptedFindingIds.length) {
        autoContacts.push({ handle: c.handle, personId: c.personId, acceptedFindingIds });
      }
    }
    let applied = 0;
    if (autoContacts.length) {
      const result = await executeApply({ contacts: autoContacts }, { auto: true });
      applied = result.results.filter((r) => r.status === 'applied').length;
    }
    autoApplied = { applied, review: reviewCount() };
  }

  // ── apply executor (shared by auto-apply + the explicit apply IPC) ───────────────────────────────
  /**
   * Execute an apply payload against the write bridge, threading created-person ids from `create`
   * intents into their follow-on relationship/birthday intents, and annotating each staged finding
   * with its terminal { status } result. Returns { ok, results, createdIds }.
   */
  async function executeApply(payload, { auto = false } = {}) {
    const byId = findingById();
    const { intents, invalid } = planApply(byId, payload);
    const results = [...invalid];
    const createdIds = {}; // contactTag → created personId
    const annotate = (findingId, status, reason) => {
      const f = byId.get(findingId);
      if (f) {
        f.applyResult = { status, ...(reason ? { reason } : {}) };
        if (auto) f.autoApplied = true;
      }
    };
    for (const r of invalid) annotate(r.findingId, r.status, r.reason);

    for (const intent of intents) {
      // Thread the created person's id into child intents queued (for the same contact) before it existed.
      if ((intent.op === 'update' || intent.op === 'addRelationships') && !intent.input.id) {
        intent.input.id = createdIds[intent.contactTag] || null;
      }
      if ((intent.op === 'update' || intent.op === 'addRelationships') && !intent.input.id) {
        const ids = intent.findingIds || (intent.findingId ? [intent.findingId] : []);
        for (const fid of ids) { results.push({ findingId: fid, status: 'skipped', reason: 'no target person (create failed)' }); annotate(fid, 'skipped', 'no target person'); }
        continue;
      }

      let res;
      try {
        res = await forwardWrite(intent.op, intent.input);
      } catch (err) {
        res = { ok: false, error: describeError(err) };
      }

      if (intent.op === 'create') {
        if (res && res.ok && res.id) createdIds[intent.contactTag] = res.id;
        continue; // create has no finding of its own; its children carry the outcome
      }
      if (!res || !res.ok) {
        const ids = intent.findingIds || (intent.findingId ? [intent.findingId] : []);
        for (const fid of ids) { results.push({ findingId: fid, status: 'invalid', reason: (res && res.error) || 'write failed' }); annotate(fid, 'invalid', (res && res.error) || 'write failed'); }
        continue;
      }

      if (intent.op === 'update') {
        const outcome = (res.fields || []).find((x) => x.field === 'birthday');
        const status = outcome ? outcome.status : 'applied';
        results.push({ findingId: intent.findingId, status });
        annotate(intent.findingId, status, outcome && outcome.reason);
      } else if (intent.op === 'addRelationships') {
        const outcomes = Array.isArray(res.relationships) ? res.relationships : [];
        intent.findingIds.forEach((fid, i) => {
          const o = outcomes[i];
          const status = o ? o.status : 'applied';
          results.push({ findingId: fid, status });
          annotate(fid, status, o && o.reason);
        });
      }
    }
    return { ok: true, results, createdIds };
  }

  // ── public API ──────────────────────────────────────────────────────────────────────────────────
  return {
    /** Rehydrate a completed scan from the userData checkpoint (call once at construction in main).
     *  (Named `rehydrate` to keep it distinct from the pause `resume()` transition below.) */
    rehydrate() {
      const loaded = loadCheckpoint();
      if (loaded) {
        // A checkpoint predates rejections made after it was written (and survives across relaunches),
        // so re-filter the rehydrated staging against the CURRENT rejection set before showing it.
        staged = filterRejectedContacts(staged, loadRejectedSet());
        // Re-resolve the owner card against the CURRENT profile. A checkpoint written before the user
        // set up their profile — or before owner resolution existed (its owner card is a bare
        // `me/unknown` with no name/personId/photo) — would otherwise rehydrate stale and keep showing a
        // generic "You". Upgrading it here surfaces the real name + avatar + self link on relaunch,
        // without forcing a re-scan. Best-effort: a contacts read hiccup leaves the card as-is.
        try {
          let index = null;
          try { index = buildContactIndex(listContacts()); } catch { index = null; }
          staged = reresolveOwnerContacts(staged, index, currentOwnerIdentity());
        } catch { /* leave the rehydrated staging untouched on any failure */ }
        emitSnapshot();
      }
      return loaded;
    },

    /** Current serializable snapshot (state + counts + staged results) for rehydrate on view (re)open. */
    getState() {
      return snapshot();
    },

    /**
     * Start a background Discover run for the selected provider + scope. Returns a terminal result
     * ({ ok:true, state } | { ok:false, error|cancelled }). Progress is delivered via `emit`.
     */
    async start({ provider, config = {}, scope = DEFAULT_SCOPE, reviewMode = 'review', providerCount = 1 } = {}) {
      if (isRunning()) return { ok: false, error: 'a Discover job is already running' };

      controller = new AbortController();
      const { signal } = controller;
      feedGate = createFeedGate();
      staged = [];
      autoApplied = null;
      error = null;
      counts = { scanned: 0, candidates: 0, processed: 0, total: 0 };
      lastEmitProcessed = -1;
      meta = { provider, scope, reviewMode, providerCount, startedAt: now(), finishedAt: null };

      // 1) SCAN — both producers, bounded by the scope window + cap.
      setState('scanning');
      const since = scopeToSince(scope, now());
      let imessage = [];
      let whatsapp = [];
      // iMessage is the PRIMARY source: a hard read failure (e.g. Full Disk Access revoked, a
      // locked/corrupt chat.db) must SURFACE as an error, not be swallowed into an empty "ready"
      // result — that silent path is the "Discover did nothing" bug (#1). A missing chat.db still
      // soft-returns []. WhatsApp is best-effort + review-only (M4), so its failures never fail the run.
      let imessageError = null;
      try { imessage = scanImessage({ since, cap }) || []; } catch (err) { imessageError = describeError(err); imessage = []; }
      try { whatsapp = scanWhatsapp({ since, cap }) || []; } catch { whatsapp = []; }
      if (signal.aborted) { setState('idle'); return { ok: false, cancelled: true }; }
      const candidates = [...imessage, ...whatsapp];

      // Surface a primary-source read failure that produced nothing, rather than showing a misleading
      // "no messages found". (If WhatsApp still yielded candidates we proceed — the run isn't empty.)
      if (imessageError && candidates.length === 0) {
        error = `Couldn’t read your Messages. ${imessageError}`;
        meta.finishedAt = now();
        setState('error');
        return { ok: false, error };
      }
      counts.scanned = candidates.length;
      counts.candidates = candidates.length;
      counts.total = candidates.length;

      if (!candidates.length) {
        // Nothing to extract — a valid, empty "ready" result (the review list shows an empty state).
        meta.finishedAt = now();
        staged = [];
        setState('ready');
        writeCheckpoint();
        return { ok: true, state: 'ready' };
      }

      // Build the handle→person index up front (best-effort) so incremental teasers can lead with the
      // resolved contact name. Reused for staging below when it succeeds; a failure here is non-fatal
      // for teasers (they fall back to the finding's own name), and staging re-derives it
      // authoritatively — preserving the original error behavior on a genuine contacts read failure.
      let contactIndex = null;
      try { contactIndex = buildContactIndex(listContacts()); } catch { contactIndex = null; }

      // Load the reviewer's per-match rejections ONCE for this run so every finding (live + final) is
      // filtered with the SAME set. Computed the same way it was persisted (shared signature scheme),
      // so a rejected match never reappears on this scan.
      const rejected = loadRejectedSet();

      // Account-owner identity for prompt context + the deterministic self-guard. Resolved ONCE per
      // run (best-effort: a read hiccup degrades to an unknown owner → self-guard inert, prompts
      // unchanged). Threaded into the provider prompt preamble AND every guard pass below.
      const ownerIdentity = currentOwnerIdentity();

      // 2) EXTRACT — the selected provider, results in INPUT ORDER.
      setState('extracting');
      let provider_;
      try {
        provider_ = getProvider(provider, config);
      } catch (err) {
        error = describeError(err);
        setState('error');
        return { ok: false, error };
      }
      if (typeof provider_.isAvailable === 'function') {
        let avail;
        try { avail = await provider_.isAvailable(); } catch (err) { avail = { available: false, detail: describeError(err) }; }
        if (!avail || !avail.available) {
          error = (avail && (avail.detail || avail.reason)) || 'the selected model is not available';
          setState('error');
          return { ok: false, error };
        }
      }

      // LIVE staging: accumulate the records that pass the guard as they stream in, and re-aggregate
      // into `staged` so the in-view review list fills DURING extraction (not only at the end). This
      // reuses the authoritative guards.aggregate/stageAggregate, so live findings are de-duped +
      // stably ordered exactly like the final pass (which still overwrites `staged` below as the
      // source of truth). Cancel mid-stream leaves whatever streamed in `staged` visible.
      const liveRecords = [];
      const restageLive = () => {
        const aggregated = guards.aggregate(liveRecords, {
          resolveName: (handle) => {
            const p = resolvePerson(handle, contactIndex);
            return p ? p.name : null;
          },
          owner: ownerIdentity,
        });
        staged = filterRejectedContacts(stageAggregate(aggregated, contactIndex, { providerCount, owner: ownerIdentity }), rejected);
      };

      let results;
      try {
        results = await provider_.extract(candidates, {
          signal,
          pause: feedGate,
          identity: ownerIdentity,
          onProgress: (p) => {
            if (p && Number.isFinite(p.processed)) counts.processed = p.processed;

            // Live "teaser" + live review list: guard THIS candidate's incremental extraction with the
            // SAME guard as the authoritative end-of-pass aggregate (which is unchanged and remains the
            // source of truth). Only guard-PASSED names/relationships/dates are exposed — never raw
            // text. A finding is the interesting event, so emit it even when the count-step throttle
            // wouldn't, and append it to the live review list.
            let teaser = null;
            let liveFinding = false;
            const extraction = p && (p.extraction || (p.result && p.result.extraction));
            if (extraction) {
              const idx = Number.isFinite(p.index) ? p.index : counts.processed - 1;
              const cand = candidates[idx];
              if (cand) {
                try {
                  const person = resolvePerson(cand.handle, contactIndex);
                  // Guard THIS candidate with the SAME sender-aware attribution as the end-of-pass
                  // aggregate, so a first-person mention the USER sent never teases as the contact's.
                  const guarded = guards.guardExtraction(extraction, cand.text || '', {
                    isFromMe: cand.is_from_me,
                    contactName: person ? person.name : null,
                    owner: ownerIdentity,
                  });
                  // Pass the source text so the teaser can tell a real birthday from a mere date-in-text
                  // (hasBirthdayCue); it's used ONLY to classify and is never surfaced in the teaser.
                  teaser = buildTeaser(guarded, {
                    contactName: person ? person.name : null,
                    sourceText: cand.text || '',
                  });
                  if (guarded && ((guarded.family && guarded.family.length) || (guarded.birthdays && guarded.birthdays.length))) {
                    // This candidate yielded a guard-passed finding → fold it into the live review list.
                    liveRecords.push({ candidate: cand, model: provider, ok: true, extraction });
                    restageLive();
                    liveFinding = true;
                  }
                } catch { teaser = null; }
              }
            }
            // A new finding (teaser and/or a live list append) is always worth an immediate emit so the
            // toast flips and the in-view list grows in step; the snapshot carries `contacts: staged`.
            if (teaser || liveFinding) {
              lastEmitProcessed = counts.processed;
              emitSnapshotWith(teaser ? { teaser } : {});
              return;
            }

            const step = Math.max(1, Math.floor(counts.total / 100));
            if (counts.processed - lastEmitProcessed >= step || counts.processed >= counts.total) {
              lastEmitProcessed = counts.processed;
              emitSnapshot();
            }
          },
        });
      } catch (err) {
        if (signal.aborted) { setState('idle'); return { ok: false, cancelled: true }; }
        error = describeError(err);
        setState('error');
        return { ok: false, error };
      }
      if (signal.aborted) { setState('idle'); return { ok: false, cancelled: true }; }

      // 3) GUARD + AGGREGATE — map results back by INDEX (candidate ids collide across sources).
      const list = Array.isArray(results) ? results : [];
      const records = [];
      const n = Math.min(list.length, candidates.length);
      for (let i = 0; i < n; i += 1) {
        const r = list[i] || {};
        records.push({ candidate: candidates[i], model: provider, ok: r.ok, extraction: r.extraction });
      }
      counts.processed = counts.total;

      // 4) RESOLVE handles → people. Reuse the up-front index when it built cleanly; otherwise
      // re-derive it here (this preserves the original throw-on-failure behavior). Built BEFORE
      // aggregate so sender-aware attribution can resolve a handle to the contact's name (letting
      // third-person "Louise's husband" attach to the contact named Louise).
      const index = contactIndex || buildContactIndex(listContacts());
      const aggregated = guards.aggregate(records, {
        resolveName: (handle) => {
          const p = resolvePerson(handle, index);
          return p ? p.name : null;
        },
        owner: ownerIdentity,
      });
      // Filter out the reviewer's persisted per-match rejections before this becomes the source of
      // truth — so rejected matches are excluded from the review view AND from any auto-apply payload.
      staged = filterRejectedContacts(stageAggregate(aggregated, index, { providerCount, owner: ownerIdentity }), rejected);

      // 5) ROUTE — auto-apply the high-confidence remainder in auto mode, else stage all for review.
      if (reviewMode === 'auto') {
        setState('applying');
        try {
          await runAutoApply();
        } catch (err) {
          // Auto-apply is best-effort; a bridge hiccup falls back to full review.
          error = null;
          autoApplied = { applied: 0, review: reviewCount(), error: describeError(err) };
        }
      }

      meta.finishedAt = now();
      setState('ready');
      writeCheckpoint();
      return { ok: true, state: 'ready', autoApplied };
    },

    /**
     * PAUSE an in-flight extraction: suspend feeding new candidates to the model helper WITHOUT
     * discarding work. The helper child stays alive (idle) and everything found so far stays staged +
     * visible; the job holds in `paused`. No-op unless currently extracting. Returns { paused }.
     */
    pause() {
      if (state === 'extracting' && feedGate) {
        feedGate.pause();
        setState('paused');
        return { paused: true };
      }
      return { paused: false };
    },

    /**
     * RESUME a paused extraction: continue feeding candidates from where it left off (the helper was
     * never killed, so nothing re-runs and no findings are lost). No-op unless currently paused.
     * Returns { resumed }.
     */
    resume() {
      if (state === 'paused' && feedGate) {
        feedGate.resume();
        setState('extracting');
        return { resumed: true };
      }
      return { resumed: false };
    },

    /** Cancel an in-flight scan/extraction (works from running AND paused). Returns { cancelled }. */
    cancel() {
      if (controller && isRunning()) {
        controller.abort();
        // Wake a paused feed loop so it observes the abort and breaks (the child is killed EPIPE-safely
        // by the streamer's onAbort). Ordering: abort first so the loop's stop-check is already true.
        if (feedGate) feedGate.release();
        return { cancelled: true };
      }
      return { cancelled: false };
    },

    /**
     * Apply the user's accepted findings via the WS-C write bridge (serialized upstream through the
     * writeQueue). Annotates each staged finding with its terminal { status } and returns the results.
     */
    async apply(payload) {
      if (state !== 'ready') return { ok: false, error: `cannot apply from state '${state}'` };
      // Belt-and-suspenders: exclude any finding rejected since staging from BOTH the review count and
      // the apply payload (executeApply/planApply map ids through `staged` via findingById), so a
      // rejected match can never be written even if it lingered in an already-open card.
      staged = filterRejectedContacts(staged, loadRejectedSet());
      setState('applying');
      let result;
      try {
        result = await executeApply(payload || { contacts: [] }, { auto: false });
      } catch (err) {
        error = describeError(err);
        setState('error');
        return { ok: false, error };
      }
      meta.finishedAt = now();
      // Contact-level "Apply accepted" means apply() can be called once per contact. Stay in `ready`
      // (refreshing the checkpoint so applied items aren't re-offered on relaunch) while any finding
      // still needs review; only settle to `done` — and drop the checkpoint — once nothing remains.
      if (reviewCount() > 0) {
        setState('ready');
        writeCheckpoint();
      } else {
        setState('done');
        dropCheckpoint(); // staging done — drop the on-disk copy (privacy + no stale resume)
      }
      return { ok: true, results: result.results, contacts: staged };
    },

    /** Drop all staged results + the checkpoint and return to idle (explicit clear). */
    clear() {
      if (isRunning() && controller) {
        controller.abort();
        if (feedGate) feedGate.release(); // unstick a paused feed loop so its child is torn down
      }
      staged = [];
      autoApplied = null;
      error = null;
      counts = { scanned: 0, candidates: 0, processed: 0, total: 0 };
      meta = { provider: null, scope: null, reviewMode: 'review', providerCount: 1, startedAt: null, finishedAt: null };
      dropCheckpoint();
      setState('idle');
      return { ok: true };
    },
  };
}

module.exports = {
  CHECKPOINT_VERSION,
  SELF_PROFILE_PERSON_ID,
  DEFAULT_SCOPE,
  SCOPE_YEARS,
  scopeToSince,
  normalizeHandleKey,
  buildContactIndex,
  resolvePerson,
  handleIsOwner,
  resolveOwnerProfile,
  reresolveOwnerContacts,
  findingSourceKinds,
  isHighConfidence,
  autoApplyEligible,
  parseFindingBirthday,
  familyFindingId,
  birthdayFindingId,
  makeFinding,
  stageAggregate,
  filterRejectedContacts,
  buildTeaser,
  planApply,
  createFeedGate,
  createAssistantJob,
};
