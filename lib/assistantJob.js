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
//   1. scanning   — run BOTH candidate producers (iMessage + WhatsApp), bounded ONLY by the user's
//                   scope (time window → `since`; default 2 years). There is no per-source count cap:
//                   every keyword-matched message in scope becomes a candidate.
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
const calendarBirthdays = require('./calendarBirthdays');
const relationshipEquivalence = require('./relationshipEquivalence');
const household = require('./assistantHousehold');
const personSearch = require('./personSearch');
const {
  findingRejectionFields,
  findingRejectionSignature,
  isRejectedFinding,
} = require('./assistantRejections');

// The wire version of the checkpoint envelope — bump if the staged shape changes incompatibly.
const CHECKPOINT_VERSION = 1;

// The reserved person id for the USER's own self/"You" card. dunbar-app builds a SYNTHETIC self person
// from the profile settings (user_display_name / user_profile_image) rather than a real `people` row —
// it reuses the "You" circle column's reserved key (see dunbar-app SELF_COLUMN_KEY / SELF_PROFILE_PERSON_ID).
// The desktop mirrors that id here so an owner review card whose profile has no matching self-contact
// row still LINKS to the user's self profile (a stable, non-null personId) — which both reads as "You"
// and, crucially, keeps apply on the fill-existing path so it can NEVER spawn a duplicate new person.
const SELF_PROFILE_PERSON_ID = 'you';

// Shown when an owner-targeted finding is accepted but the "You" card is still the synthetic profile
// (no designated self `people` row), so there is nothing writable to attach it to.
const NO_SELF_PERSON_REASON = 'set up your own card first — open Profile and pick the contact that’s you';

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
// The handle form for a finding whose source resolved the person DIRECTLY, with no phone/email in
// hand — today only the calendar miner. See normalizeHandleKey.
const PERSON_HANDLE_PREFIX = 'person:';

/**
 * Normalize a raw handle (an iMessage handle, an email, or WhatsApp digits) into the SAME key space
 * the app's `contact_points.normalized_key` uses: emails lowercased/trimmed; phones reduced to their
 * last-10 digits (mirrors appdb's BACKFILL_CONTACT_POINTS_SQL `substr(..., -10)`). Returns a prefixed
 * key (`email:` / `phone:`) so a 10-digit-looking email local part can't collide with a phone, or
 * `null` when nothing usable (e.g. the "me/unknown" sentinel or a too-short number).
 *
 * `person:<id>` is a fourth, DIRECT form: a source that already knows exactly whose finding this is and
 * has no messaging handle to offer. The calendar miner resolves a birthday's subject to a person by
 * NAME, so it can address that person straight away instead of routing through an identity the calendar
 * never had. It passes through verbatim and `buildContactIndex` indexes every person under it.
 * @param {string} handle
 * @returns {string|null}
 */
function normalizeHandleKey(handle) {
  if (handle == null) return null;
  const raw = String(handle).trim();
  if (!raw || raw === 'me/unknown') return null;
  if (raw.startsWith(PERSON_HANDLE_PREFIX)) {
    return raw.length > PERSON_HANDLE_PREFIX.length ? raw : null;
  }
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
    // Every person is addressable by id, so a source that resolved the person itself (the calendar
    // miner) can stage against them even when they have no phone or email at all.
    const byId = { personId: c.personId, name: c.name };
    if (c.photoUri) byId.photoUri = c.photoUri;
    index.set(`${PERSON_HANDLE_PREFIX}${c.personId}`, byId);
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

/**
 * Every VISIBLE person the contact index holds, as the lean `{ personId, name }` roster the name
 * matcher wants. buildContactIndex registers each contact under `person:<id>` in ADDITION to their
 * handles, so that one key family is the whole roster with no duplicates and no second DB read.
 * @param {Map<string,{personId:string,name:string}>} index
 * @returns {Array<{personId:string,name:string}>}
 */
function peopleFromIndex(index) {
  const people = [];
  if (!index) return people;
  for (const [key, person] of index) {
    if (key.startsWith(PERSON_HANDLE_PREFIX) && person && person.personId) {
      people.push({ personId: person.personId, name: person.name || '' });
    }
  }
  return people;
}

/**
 * WHO is this family finding about — as a person record rather than a string — when that can be
 * established without guessing? Sets at most one of two fields on the finding, and they are NOT the
 * same claim:
 *
 *   • `subjectPersonId` — CERTAIN. The finding is a sign-off ("Uncle Rick." from Rick Holmes): the
 *     subject IS the party who sent the message, and the pipeline has been holding that thread's
 *     handle since aggregate(). No name was matched to arrive at it, so accepting LINKS on the
 *     strength of the identity the evidence already carried (see planApply). This is the whole bug:
 *     "Rick Holmes · uncle" landed on the You card as free text while a visible `Rick Holmes` person
 *     record — the one whose thread produced the finding — sat right there unused.
 *
 *   • `nameMatchPersonId` — INFERRED. Nothing identified the subject, but their NAME is the name of
 *     exactly one visible person. That is good enough to OFFER (the review row pre-selects it in the
 *     friend picker, where the reviewer sees "links X … and adds this contact to X's card" and can
 *     type over it) and NOT good enough to write unattended, so planApply ignores it and auto-apply
 *     keeps writing free text. Ambiguity — two or more people with that name, which this database has
 *     in quantity — sets nothing at all.
 *
 * Both are withheld when the relationship has no app label ('in-law'), because a link is stored in the
 * app's ten-label vocabulary and one that isn't in it can't be linked at all (planApply refuses it):
 * offering a link there would turn a perfectly writable free-text row into an unacceptable one.
 * Neither may point at the CARD'S OWN person — nobody is their own relative.
 *
 * @param {object} finding      the staged family finding (mutated in place)
 * @param {object} slot         the aggregate() slot it came from (carries `subjectHandles`)
 * @param {{index:Map, nameIndex:Map, nameOf:(id:string)=>string, cardPersonId:string|null}} ctx
 */
function resolveFindingSubject(finding, slot, { index, nameIndex, nameOf, cardPersonId }) {
  if (!finding || finding.kind !== 'family') return;
  // A link is filed under the app's own label; no label, no link. Checked FIRST so neither field is
  // ever set on a row the link path would then refuse.
  if (!relationshipEquivalence.appRelationshipLabel(finding.relationship)) return;
  const blocked = cardPersonId ? new Set([String(cardPersonId)]) : new Set();

  // CERTAIN: the sign-off's own thread(s). Two threads that resolve to two DIFFERENT people would mean
  // the same "<name> is your <rel>" was signed by two contacts, so neither is the subject — the
  // ambiguity is resolved by refusing, exactly as the name matcher does.
  const handles = Array.isArray(slot && slot.subjectHandles) ? slot.subjectHandles : [];
  if (handles.length) {
    const ids = new Set();
    let subject = null;
    for (const h of handles) {
      const p = resolvePerson(h, index);
      if (!p || blocked.has(p.personId)) continue;
      ids.add(p.personId);
      if (!subject) subject = p;
    }
    if (ids.size === 1 && subject) {
      finding.subjectPersonId = subject.personId;
      finding.subjectPersonName = subject.name || finding.name;
      return;
    }
  }

  // INFERRED: exactly one visible person carries this name.
  const hit = personSearch.resolveUniquePersonByName(nameIndex, finding.name, {
    exclude: blocked,
    nameOf,
  });
  if (hit && hit.personId) {
    finding.nameMatchPersonId = hit.personId;
    finding.nameMatchPersonName = hit.name;
  }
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
 *   1. The DESIGNATED self person — `owner.selfPersonId`, the `people` row the user explicitly picked
 *      as themselves in Settings ▸ Profile (`settings.user_self_person_id`), already validated by the
 *      caller to exist and be visible. It outranks everything because it is the user's own statement
 *      of which row is them, and it is the only one guaranteed WRITABLE. Nothing here matches on
 *      names, so the mail-derived junk rows that carry the owner's name can't be mistaken for it.
 *   2. A self-CONTACT people row — one of the owner's OWN handles matching a person in the contact
 *      index (the user imported themselves as a contact but never designated them). Also a real
 *      personId + stored photo, surfaced via the existing avatar path.
 *   3. The user's synthetic self PROFILE — when neither of the above resolved but the user HAS a
 *      profile (a display name, a handle, or a profile photo). dunbar-app stores this profile in
 *      `settings` (user_display_name / user_profile_image), NOT as a `people` row. We fall back to the
 *      reserved SELF_PROFILE_PERSON_ID + the profile photo threaded on `owner`, so the card still
 *      links to "You" (a stable, non-null personId → apply never "creates a new person") and shows the
 *      user's avatar. This id is DISPLAY-ONLY — see the guard in executeApply, which refuses to write
 *      against it rather than orphaning the row.
 *   4. Unknown owner (no profile at all, e.g. a bare `me/unknown` note-to-self) → no self link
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
  const designated = String((owner && owner.selfPersonId) || '').trim();
  const isRealDesignation = Boolean(designated) && designated !== SELF_PROFILE_PERSON_ID;
  let resolvedPersonId = null;
  if (isRealDesignation) resolvedPersonId = designated;
  else if (personId) resolvedPersonId = personId;
  else if (hasProfile) resolvedPersonId = designated || SELF_PROFILE_PERSON_ID;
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
/** The distinct source kinds ('imessage'|'whatsapp'|'calendar') a finding is grounded in. */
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
 * A reviewer-supplied relationship birthday, validated into `{ month, day, year|null }`, or null.
 *
 * The main-side backstop for `resolveFindingBirthday` in the review layer: same bounds, arrived at
 * without a DOM, so a stale renderer or a replayed payload can't put a month 13 on a relationship row.
 * A year is optional and only bounded when present.
 */
function normalizeRelationshipBirthday(value) {
  if (!value || typeof value !== 'object') return null;
  const month = Number(value.month);
  const day = Number(value.day);
  if (!Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (value.year == null || value.year === '') return { month, day, year: null };
  const year = Number(value.year);
  if (!Number.isInteger(year) || year < 1900 || year > new Date().getFullYear()) return null;
  return { month, day, year };
}

/**
 * Turn one aggregated family/birthday slot into a review FINDING enriched with confidence flags.
 * @param {'family'|'birthday'} kind
 * @param {string} handle
 * @param {object} slot
 * @param {number} providerCount
 * @param {{owner?: {displayName?:string,handles?:string[]}|null}} [opts]  the account owner, so a
 *   birthday subject that is the USER's own name is not surfaced as if it named somebody else
 */
function makeFinding(kind, handle, slot, providerCount, { owner = null } = {}) {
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
    // Carried straight through from aggregate: this row says "<name> is related to the CARD'S PERSON
    // as <relationship>" in the owner direction — i.e. "Rick Holmes is your uncle" on the You card —
    // rather than naming a relative OF that person. Same write shape either way; the flag only lets
    // the review layer phrase it correctly.
    if (slot.ownerRelation) base.ownerRelation = true;
    // The model used a kinship/role word where a name belongs ("the kiddo is born" → child · "kiddo").
    // The relationship is grounded, so the finding is worth showing, but "kiddo" is not a name and must
    // never be written as one: the review row asks for the real name and can't be accepted without it
    // (planApply refuses one anyway — see the family branch there).
    if (slot.namePlaceholder) base.namePlaceholder = true;
  } else {
    // aggregate()'s birthday slot omits the dateKey, so derive it from the canonical "Mon D" date.
    const md = slot.md || guards.dateKey(guards.parseDate(slot.date));
    // A grounded date is NOT automatically a birthday. The model emits a "birthday" finding for ANY
    // date it reads ("coming June 18th", "December 11th after school"), so we only treat it AS a
    // birthday when at least one source message carries explicit birthday language (hasBirthdayCue).
    // Otherwise it's just a date the message mentioned, and the review card labels it as such.
    const cueText = sources.map((s) => (s && (s.text || s.snippet)) || '').join('\n');
    const birthdayConfirmed = guards.hasBirthdayCue(cueText);
    // The model's `person` word is noisy for date mentions ("them", "mom", "cheater"): a pronoun, a
    // bare kinship role, a common noun lifted out of the sentence, or a name the message never
    // contained is not the birthday's subject. The source text and the owner identity are threaded in
    // so the shared helper can apply the full test (see guards.birthdaySubjectName); the live teaser
    // cleans the subject exactly the same way.
    Object.assign(base, {
      id: birthdayFindingId(handle, slot.person, md),
      person: slot.person,
      subjectName: guards.birthdaySubjectName(slot.person, { text: cueText, owner }),
      date: slot.date,
      md,
      birthdayConfirmed,
    });
    // Carried straight through from aggregate: this row is the CARD OWNER's own birthday — the user
    // wrote "my birthday is December 30" to a friend, so it belongs on their You card, not the
    // friend's. There is no subject name to show (it is the user); the review layer reads this flag
    // to phrase the row as the user's own birthday.
    if (slot.ownerBirthday) base.ownerBirthday = true;
  }
  base.highConfidence = isHighConfidence(base, { providerCount });
  base.autoEligible = autoApplyEligible(base, { providerCount });
  // "Confident enough that Dunbar would stand behind it" (M1/§E). The review list no longer pre-ticks
  // anything — every row is an explicit Accept or Reject — so nothing in the UI reads this today; it
  // stays on the finding (and in the checkpoint) as the confidence classification the auto-apply
  // routing and any future prioritisation are derived from.
  base.defaultAccept = base.highConfidence;
  // A "birthday" we can't evidence in the text (just a date the message mentioned) is never
  // auto-applied and never pre-accepted — writing it as a birthday would assert something we don't
  // know. The reviewer can still opt in manually; the card is explicit that it's only a mention.
  if (kind === 'birthday' && !base.birthdayConfirmed) {
    base.autoEligible = false;
    base.defaultAccept = false;
  }
  // Same reasoning for a family row whose "name" is a role word: there is nothing to write until a
  // human supplies the name, so it can never be applied unattended however confident the match is.
  if (kind === 'family' && base.namePlaceholder) {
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

  // The roster, indexed by comparable name ONCE per staging pass rather than per finding — several
  // thousand people against every family row otherwise.
  const roster = peopleFromIndex(index);
  const nameIndex = personSearch.buildNameIndex(roster);
  const nameById = new Map(roster.map((p) => [p.personId, p.name]));
  const nameOf = (id) => nameById.get(id) || '';

  const contacts = [];
  for (const [handle, data] of Object.entries(aggregated || {})) {
    const isOwnerCard = Boolean(owner && handleIsOwner(handle, ownerKeys));
    const cardPersonId = isOwnerCard
      ? (ownerProfile && ownerProfile.personId)
      : (resolvePerson(handle, index) || {}).personId || null;
    const findings = [];
    for (const f of data.family || []) {
      const finding = makeFinding('family', handle, f, providerCount, { owner });
      // The message established that somebody HAS a mother; it never said who she is ("for what it's
      // worth, my mom is pro data centre"). A row for that asks the reviewer to type a third party's
      // name out of their own head — nothing to recognise, nothing to review. So a placeholder that
      // names NOBODY is dropped here rather than shown.
      //
      // A placeholder that does point at one particular person is kept and still asks for the name:
      // "skies · wife" and "kiddo · child" are stand-ins the reviewer can recognise, and resolving
      // them is a matter of naming someone they know rather than inventing a stranger. That is the
      // whole distinction — it turns on the NAME having a referent, never on the relationship.
      if (finding.namePlaceholder && guards.namesNobody(finding.name)) continue;
      // WHO the relative is, as a person record, when that is knowable without guessing. Runs after
      // the placeholder drop so a role word ("kiddo") is never matched against the roster.
      if (!finding.namePlaceholder) {
        resolveFindingSubject(finding, f, { index, nameIndex, nameOf, cardPersonId });
      }
      findings.push(finding);
    }
    for (const b of data.birthdays || []) {
      const finding = makeFinding('birthday', handle, b, providerCount, { owner });
      // A date the message merely MENTIONED is not a birthday, and a row that says so is still a row
      // whose Accept writes a birthday — the label was honest but the action was not. The reviewer's
      // call: only suggest dates the message actually calls a birthday. The known cost is a real
      // birthday phrased without a birthday word ("Dec 30. Same as my dad"), which is binned with the
      // rest; the owner-birthday path already captures that particular date from the messages that do
      // say the word.
      if (!finding.birthdayConfirmed) continue;
      findings.push(finding);
    }
    if (!findings.length) continue;

    // The thread party IS the account owner → stage as the user's own profile so the review card shows
    // their display name (or "You") + avatar rather than "me/unknown". `isOwner` lets the renderer skip
    // the "create as new" affordance (the owner is never a new person) and pick the right label/avatar.
    if (isOwnerCard) {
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

// ── checkpoint re-derivation ───────────────────────────────────────────────────────────────────────
/**
 * Re-derive every UNSETTLED finding of the requested KINDS in an already-staged contact list from its
 * own persisted evidence, by feeding that evidence back through the real guards.aggregate →
 * stageAggregate path. Findings of any other kind are left completely alone. Returns a NEW array
 * (never mutates).
 *
 * WHY THIS EXISTS. A finding's derived fields are computed ONCE, by makeFinding, at scan time — and
 * then frozen into the checkpoint. `CHECKPOINT_VERSION` guards the ENVELOPE's shape, not the finding's,
 * so when makeFinding learned to compute `birthdayConfirmed`/`subjectName` the version stayed at 1 and
 * every checkpoint written before that kept rehydrating verbatim, with those fields simply absent.
 * That is the "birthdayConfirmed is undefined, not false" bug: not a serialization drop and not a bad
 * detector, but a scan that predates the field, kept alive indefinitely because each later apply
 * re-writes the same stale staging back to disk with a fresh `finishedAt`.
 *
 * Bumping the version would have fixed it by DELETING the user's review queue. Re-deriving fixes it
 * without a re-scan, because the checkpoint already stores everything the derivation needs: each
 * finding keeps its full source message text, direction (`is_from_me`), and handle. Running it on
 * every rehydrate (not just once) also means later guard improvements reach an existing checkpoint,
 * which is what makes an old scan's real birthday classify correctly today.
 *
 * FAMILY FINDINGS ARE THE SAME CLASS OF BUG, so they replay the same way. The placeholder rule (a
 * kinship word where a name belongs) and the self-reference guard both landed after the user's
 * current scan was written, so its family rows carry neither: "mom · mom" is offered as if "mom" were
 * a name with Accept enabled, and "Uncle Rick · uncle" still sits on Rick Holmes's own card. Replaying
 * the evidence runs today's guards over it, which drops both — the referent-less placeholders because
 * stageAggregate (the one implementation, shared with fresh staging) refuses to emit them, and the
 * self-loop because guards.aggregate never re-derives it. "Uncle Rick" is a real name, so only the
 * second rule reaches it; "kiddo · child" is a placeholder that DOES name someone, so neither does.
 *
 * SETTLED FINDINGS ARE UNTOUCHABLE: anything with an `applyResult`/`autoApplied` has already been
 * written (or refused), and re-deriving it would either re-offer a completed row or lose its outcome.
 * Those pass through exactly as they are and their evidence is not replayed — and a settled row's id
 * is held back from the replay's output, so a sign-off relationship the user already accepted can't
 * come back beside itself.
 *
 * @param {Array} contacts   staged per-contact objects (from a checkpoint)
 * @param {{index?:Map|null, owner?:object|null, providerCount?:number, kinds?:string[]}} [opts]
 * @returns {Array}
 */
function restageFindings(contacts, {
  index = null, owner = null, providerCount = 1, kinds = ['family', 'birthday'], householdNames = [],
} = {}) {
  const list = Array.isArray(contacts) ? contacts : [];
  if (!list.length) return list;
  const replaying = new Set(kinds);

  const isSettled = (f) => Boolean(f && (f.applyResult || f.autoApplied));
  const records = [];
  for (const c of list) {
    for (const f of (c && c.findings) || []) {
      if (!f || !replaying.has(f.kind) || isSettled(f)) continue;
      // One record per (source, model) so the re-aggregation rebuilds the same models[] the original
      // run did — which is what drives `bothModelsAgreed` and the two-provider confidence bar.
      const models = Array.isArray(f.models) && f.models.length ? f.models : [null];
      const extraction = f.kind === 'family'
        ? { family: [{ name: f.name || '', relationship: f.relationship || '', birthday: f.birthday || null }], birthdays: [] }
        : { family: [], birthdays: [{ person: f.person || '', date: f.date }] };
      for (const s of f.sources || []) {
        const text = (s && (s.text || s.snippet)) || '';
        if (!text) continue;
        for (const model of models) {
          records.push({
            candidate: {
              id: s.id,
              source: s.source,
              handle: c.handle,
              date: s.date === undefined ? null : s.date,
              is_from_me: s.is_from_me === undefined ? null : s.is_from_me,
              text,
            },
            model,
            ok: true,
            extraction,
          });
        }
      }
    }
  }
  if (!records.length) return list;

  // The staged contact already carries the name it resolved to at scan time; prefer it so attribution
  // ("Louise's birthday" on contact Louise) still works even when the contacts read failed just now.
  const resolveName = (handle) => {
    const hit = list.find((c) => c && c.handle === handle);
    if (hit && hit.personName) return hit.personName;
    const p = resolvePerson(handle, index);
    return p ? p.name : null;
  };
  const aggregated = guards.aggregate(records, { resolveName, owner, householdNames });
  // Only the kinds being replayed are adopted, so a birthday-only replay can't pick up the family
  // rows sign-off detection produces from the same messages (and vice versa).
  const scoped = {};
  for (const [handle, data] of Object.entries(aggregated)) {
    const family = replaying.has('family') ? (data.family || []) : [];
    const birthdays = replaying.has('birthday') ? (data.birthdays || []) : [];
    if (family.length || birthdays.length) scoped[handle] = { family, birthdays };
  }
  const restaged = stageAggregate(scoped, index, { providerCount, owner });
  const freshByHandle = new Map(restaged.map((c) => [c.handle, c]));
  // Every id already accounted for by a SETTLED row. The replay re-derives from evidence alone, so it
  // happily reproduces a row the user has already applied; re-adding it would offer a completed
  // suggestion a second time.
  const settledIds = new Set();
  for (const c of list) {
    for (const f of (c && c.findings) || []) if (isSettled(f) && f.id != null) settledIds.add(f.id);
  }

  // The SIGN-OFF PROVENANCE the replay structurally cannot rebuild. A sign-off is detected from the
  // SENDER'S thread, but the finding it produces is filed on the You card — so the replay, which feeds
  // each finding's evidence back under the card's OWN handle, hands `me/unknown` to a detector that
  // refuses to read a sign-off out of the owner's own thread (a note-to-self can't say how you are
  // related to yourself). `ownerRelation` and the subject person it resolved to are therefore carried
  // across from the finding being replaced, keyed on the id the two share. The person id is
  // RE-VALIDATED against the current roster first: a contact deleted since the scan must not be
  // linked to.
  const carryOver = new Map();
  for (const c of list) {
    for (const f of (c && c.findings) || []) {
      if (!f || f.id == null || isSettled(f) || !f.ownerRelation) continue;
      const stillThere = f.subjectPersonId
        && index instanceof Map
        && index.has(`${PERSON_HANDLE_PREFIX}${f.subjectPersonId}`);
      carryOver.set(f.id, {
        ownerRelation: true,
        ...(stillThere
          ? { subjectPersonId: f.subjectPersonId, subjectPersonName: f.subjectPersonName }
          : {}),
      });
    }
  }
  const withProvenance = (f) => {
    const carried = f && f.id != null ? carryOver.get(f.id) : null;
    return carried ? { ...f, ...carried } : f;
  };

  const out = [];
  const seen = new Set();
  for (const c of list) {
    seen.add(c && c.handle);
    const kept = ((c && c.findings) || []).filter((f) => !replaying.has(f.kind) || isSettled(f));
    const fresh = freshByHandle.get(c && c.handle);
    const added = fresh
      ? fresh.findings.filter((f) => !settledIds.has(f.id)).map(withProvenance)
      : [];
    const findings = [...kept, ...added];
    if (findings.length) out.push({ ...c, findings });
  }
  // A handle the replay produced that the list didn't have — in practice the You card, when the
  // user's own birthday (or a sign-off naming how a contact is related to them) was found in a thread
  // that had no owner card of its own.
  for (const c of restaged) {
    if (seen.has(c.handle)) continue;
    const findings = c.findings.filter((f) => !settledIds.has(f.id)).map(withProvenance);
    if (findings.length) out.push({ ...c, findings });
  }
  return out;
}

/** Re-derive only the BIRTHDAY findings — the original, narrower form of {@link restageFindings}. */
function restageBirthdays(contacts, opts = {}) {
  return restageFindings(contacts, { ...opts, kinds: ['birthday'] });
}

// ── suppression against what the person card already knows ─────────────────────────────────────────
/**
 * Drop every UNSETTLED finding whose fact is ALREADY on the target person's card, and annotate the
 * birthday findings that CONFLICT with one. Returns a NEW array (never mutates); contacts left with
 * no findings are dropped, exactly as the rejection filter does.
 *
 * WHY. `start()` clears the staging list and `stageAggregate` builds every finding from the model's
 * extraction plus a handle→person index — it never reads the person's existing relationships. So a
 * scan re-proposes everything the reviewer has already accepted, and it re-proposes it in the MODEL's
 * words rather than the reviewer's: Grace Carter's card says "Rufus · son" and "Clinton · husband"
 * only because the reviewer fixed the dropdown on two findings that read "· child", and the next scan
 * offers both as "· child" again. Across the queue that is every already-applied finding resurrecting,
 * which is why re-scanning was not a safe thing to do.
 *
 * Equivalence is decided in the person card's OWN gender-neutral vocabulary (see
 * lib/relationshipEquivalence), so a stored "son" answers a proposed "child". A relative the card has
 * never heard of still surfaces — the match is scoped to one person and keyed on the relative's name.
 *
 * BIRTHDAYS split three ways rather than two, because "already set" is not one situation:
 *   • the stored birthday IS this date        → nothing to add and nothing to replace: drop the row.
 *   • the stored birthday is a DIFFERENT date → keep it, and stamp `existingBirthday` so the review
 *     card can offer to overwrite. Without that the write is fill-empty-only and Accept answers
 *     "skipped — already set", which is correct and completely opaque.
 *   • no stored birthday                      → the ordinary fill path, untouched.
 *
 * @param {Array} contacts
 * @param {{relationships?:{has:Function}|null, birthdays?:Map<string,{month:number,day:number,key:string}>|null}} known
 * @returns {Array}
 */
function suppressKnownFindings(contacts, known) {
  const list = Array.isArray(contacts) ? contacts : [];
  const relationships = (known && known.relationships) || null;
  const birthdays = (known && known.birthdays instanceof Map) ? known.birthdays : null;
  if (!relationships && !birthdays) return list;

  const out = [];
  for (const c of list) {
    const personId = c && c.personId;
    const findings = (c && c.findings) || [];
    const kept = [];
    let changed = false;
    for (const f of findings) {
      // A settled row records an OUTCOME, not a suggestion — and the write it describes is usually the
      // very reason the card now carries the fact. It is never suppressed.
      if (!personId || !f || f.applyResult || f.autoApplied) { kept.push(f); continue; }
      if (f.kind === 'family') {
        if (relationships && relationships.has(personId, f.name, f.relationship)) { changed = true; continue; }
        kept.push(f);
      } else if (f.kind === 'birthday') {
        const stored = birthdays ? birthdays.get(personId) : null;
        if (!stored) { kept.push(f); continue; }
        if (stored.key === f.md) { changed = true; continue; }
        changed = changed || f.existingBirthday == null;
        kept.push({ ...f, existingBirthday: { month: stored.month, day: stored.day } });
      } else {
        kept.push(f);
      }
    }
    if (kept.length) out.push(changed ? { ...c, findings: kept } : c);
  }
  return out;
}

// ── per-match rejections (desktop-local suppression) ───────────────────────────────────────────────
/**
 * Drop every finding whose signature is in `rejected` (the reviewer marked it "not related"), and drop
 * any contact left with no findings. The finding signature is computed with the SAME shared scheme the
 * appdb WRITE path uses (lib/assistantRejections), so a rejection stored at write time reliably matches
 * here at read/aggregate time — keeping a rejected match off the current view, off rehydrate, and off
 * every future scan. Matching covers the LEGACY (pre-v2) signature form too, so rejections stored
 * before the granularity fix keep suppressing what they always suppressed. Returns a NEW array (never
 * mutates the input) so callers can compare/replace.
 * @param {Array} contacts   staged per-contact objects (from stageAggregate / a checkpoint)
 * @param {Set<string>} rejected  the loaded rejection signatures
 * @returns {Array}
 */
function filterRejectedContacts(contacts, rejected) {
  if (!rejected || rejected.size === 0) return Array.isArray(contacts) ? contacts : [];
  const out = [];
  for (const c of contacts || []) {
    const kept = (c.findings || []).filter((f) => !isRejectedFinding(rejected, c, f));
    if (kept.length) out.push({ ...c, findings: kept });
  }
  return out;
}

/**
 * Stamp every finding with the rejection identity main computed for it — `{ signature, fields }` from
 * the ONE shared scheme (lib/assistantRejections). The renderer echoes `fields` straight back on the
 * reject IPC (so it never mirrors the signature logic) and uses `signature` to recognise two rows that
 * are the SAME recommendation, so it can render them once and reject them in one click. Applied to the
 * snapshot only — returns NEW objects so the staged/checkpointed data stays derivation-free.
 * @param {Array} contacts
 * @returns {Array}
 */
function withRejectionIdentity(contacts) {
  return (Array.isArray(contacts) ? contacts : []).map((c) => ({
    ...c,
    findings: (c.findings || []).map((f) => ({
      ...f,
      rejection: { signature: findingRejectionSignature(c, f), fields: findingRejectionFields(c, f) },
    })),
  }));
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
 * "them"/"mom" word). An unconfirmed date is not teased at all — it is no longer staged either, so
 * announcing it would promise a review row that never appears. `opts.sourceText` is used ONLY to
 * classify; it is never surfaced (privacy is preserved).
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

  // A birthday the guard attributed to the USER (they wrote "my birthday is December 30" to this
  // contact) is teased as theirs — it reached this channel only because the words say "birthday", so
  // it never needs the cue test the contact branch below does.
  const ownerBirthdays = Array.isArray(guarded.ownerBirthdays) ? guarded.ownerBirthdays : [];
  const ob = ownerBirthdays.find((x) => x && x.date);
  if (ob) return { text: `🎂 Your birthday · ${ob.date}`, kind: 'birthday' };

  const b = birthdays.find((x) => x && x.date);
  if (b) {
    // Only call it a birthday when the words actually say so — and a date the words DON'T call a
    // birthday is no longer staged at all (see stageAggregate), so teasing it would advertise a row
    // that never arrives.
    if (guards.hasBirthdayCue(sourceText)) {
      const subject = guards.birthdaySubjectName(b.person, { text: sourceText });
      const who = subject ? `${subject}’s birthday` : 'Birthday';
      return { text: `🎂 ${who} · ${b.date}`, kind: 'birthday' };
    }
    return null;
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
 *       nameOverrides?: { [findingId]: string },         // user-edited relative NAME → overrides the model
 *       birthdayOverrides?: { [findingId]: {month,day,year?} }, // user-supplied relative BIRTHDAY
 *       linkOverrides?: { [findingId]: string },         // relative LINKED to this existing person id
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
    // Per-finding NAME overrides, same shape: the reviewer corrected the relative's name in the card
    // (a misspelling, a nickname, or — for a `namePlaceholder` finding — the name the message never had).
    const nameOverrides = (c.nameOverrides && typeof c.nameOverrides === 'object')
      ? c.nameOverrides : {};
    // Per-finding BIRTHDAY overrides for a family row: `{ month, day, year|null }` the reviewer typed
    // into the card. A family finding rarely carries a birthday of its own (only when a message
    // happened to state the relative's), so this is usually the only way the triple gets filled.
    const birthdayOverrides = (c.birthdayOverrides && typeof c.birthdayOverrides === 'object')
      ? c.birthdayOverrides : {};
    // Per-finding LINK targets: the reviewer picked an EXISTING person for this relative instead of
    // typing a name, so the row is written through the bridge's link path (a reciprocal pair) rather
    // than as free text. Finding id → the related person's id.
    const linkOverrides = (c.linkOverrides && typeof c.linkOverrides === 'object')
      ? c.linkOverrides : {};
    const contactTag = `c${ci}`; // stable per-contact tag so create→children thread the new id

    const accepted = acceptedIds
      .map((id) => findingById.get(id))
      .filter(Boolean);
    if (!accepted.length) continue;

    // A create happens when — and ONLY when — there is no person to write to. `createAsNew` says what
    // the card intends, but `personId` is the fact: once a contact HAS a person (including one an
    // earlier accept on the same card created and the job adopted), a payload that still carries
    // createAsNew must fill that person, never make a second one. This is the last line of defence
    // behind the renderer's own single-create guarantees.
    const needsCreate = !c.personId;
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
        // The reviewer may also have corrected the relative's NAME. For a `namePlaceholder` finding
        // that correction is REQUIRED: the model's "name" is a role word ("kiddo"), and recording a
        // relative called "kiddo" is exactly the write this flag exists to prevent. The card disables
        // Accept until a name is typed; this is the backstop for any payload that gets here anyway
        // (a stale renderer, a replayed request), and it refuses rather than writing the role word.
        const nameOverride = nameOverrides[f.id];
        const name = (nameOverride != null && String(nameOverride).trim())
          ? String(nameOverride).trim()
          : f.name;
        // Two ways this row can still lack a name: nothing was supplied for a `namePlaceholder`
        // finding, or what WAS supplied is itself a role word ("baby" typed in place of "kiddo").
        // Both would record a relative who isn't a person, so both are refused here as well as in the
        // card — this is the one check that runs on the value actually about to be written.
        const suppliedName = nameOverride != null ? String(nameOverride).trim() : '';
        // A LINK names the relative by picking their existing person record, which is stronger
        // evidence than any word list: the placeholder vocabulary is there to stop "kiddo" becoming a
        // relative, and a row in `people` is not that. So a linked row satisfies the name requirement
        // and is exempt from the role-word refusal — a friend genuinely stored as "Mom" is a person.
        // WHO to link to. The reviewer's picker wins whenever the card SPOKE — including when it says
        // "no link" with an empty string, which is how typing a name over a pre-selected friend
        // retracts the offer. Only a payload that stays silent on this finding (an older renderer, or
        // the auto-apply pass, which has no card) falls back to the finding's own certain subject.
        //
        // `subjectPersonId` is the sign-off case and ONLY that: the subject is the contact whose
        // thread produced the finding, so the identity was never inferred from the name and linking is
        // not a guess. `nameMatchPersonId` — a name that happens to match one person — is deliberately
        // NOT consulted here: it is an offer for a human to confirm in the picker, never an unattended
        // write.
        const hasLinkChoice = Object.prototype.hasOwnProperty.call(linkOverrides, f.id);
        const linkTarget = hasLinkChoice
          ? String(linkOverrides[f.id] || '').trim()
          : String(f.subjectPersonId || '').trim();
        const linked = Boolean(linkTarget) && linkTarget !== SELF_PROFILE_PERSON_ID;
        if (!linked && ((f.namePlaceholder && !suppliedName) || (suppliedName && guards.isPlaceholderName(suppliedName)))) {
          invalid.push({ findingId: f.id, status: 'invalid', reason: 'a real name is required for this relative' });
          continue;
        }
        // Nobody is their own relative — the same refusal repository.linkRelationship makes, answered
        // here so the reviewer gets a reason instead of a write that lands nowhere.
        if (linked && c.personId && linkTarget === c.personId) {
          invalid.push({ findingId: f.id, status: 'invalid', reason: 'a person cannot be their own relative' });
          continue;
        }
        // A LINKED pair is stored in the app's own ten-label vocabulary rather than the review row's
        // richer gendered one. repository.linkRelationship derives the OTHER card's row from this
        // label, and it only reverses those ten — "wife" written verbatim would put an uninformative
        // "Other" on the linked person's card, which is precisely the half of the write that linking
        // exists to produce. A relationship with no app label (an in-law) can't be linked at all.
        const appLabel = linked ? relationshipEquivalence.appRelationshipLabel(relationship) : null;
        if (linked && !appLabel) {
          invalid.push({
            findingId: f.id,
            status: 'invalid',
            reason: `“${relationship}” can’t be linked — save it as a name instead`,
          });
          continue;
        }
        const item = { name, relationship: linked ? appLabel : relationship, source: 'assistant' };
        if (linked) {
          item.relatedPersonId = linkTarget;
        } else {
          // The reviewer's typed birthday wins over the model's: they are looking at the relative's
          // name while they type it, and a supplied date is a deliberate act where the extracted one is
          // an inference. Validated here as well as in the card, so a stale or replayed payload can't
          // write a month 13 — an unusable override falls back to the finding rather than failing the
          // relationship, since the birthday is the optional half of this write.
          // A LINKED relative has a card of their own, and their birthday belongs on it, so the link
          // path takes no birthday (the bridge ignores one too).
          const bd = normalizeRelationshipBirthday(birthdayOverrides[f.id]) || parseFindingBirthday(f);
          if (bd) item.birthday = { month: bd.month, day: bd.day, year: bd.year != null ? bd.year : null };
        }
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

/**
 * Record the person a `create` intent just made ONTO the staged contact it was made for, so nothing
 * ever creates that person twice.
 *
 * The review list applies ONE row at a time, so an unmatched contact's first Accept creates the person
 * and every later Accept on the same card must write to it. The card holds its own write target for
 * the current session, but the STAGED contact is the durable copy: it is what the next snapshot, the
 * next apply's `planApply` (which creates whenever `personId` is falsy) and the on-disk checkpoint all
 * read. Without this, reloading the chrome — or simply pressing Accept on a card rebuilt from the
 * snapshot — would create a second person from the same handle.
 *
 * `createdIds` is keyed by planApply's per-contact tag (`c0`, `c1`, …), which is the payload contact's
 * index, so the payload is how we get back to the staged contact (by handle). Only adopts onto a
 * contact that has no person yet — an already-resolved contact is never re-pointed.
 *
 * @param {Array} staged            the job's staged contacts (mutated in place)
 * @param {object} payload          the apply payload that produced `createdIds`
 * @param {Object<string,string>} createdIds  contactTag → newly created personId
 * @returns {number} how many staged contacts adopted a created person
 */
function adoptCreatedPeople(staged, payload, createdIds) {
  const payloadContacts = (payload && Array.isArray(payload.contacts)) ? payload.contacts : [];
  let adopted = 0;
  for (let ci = 0; ci < payloadContacts.length; ci += 1) {
    const personId = createdIds ? createdIds[`c${ci}`] : null;
    if (!personId) continue;
    const c = payloadContacts[ci] || {};
    const target = (Array.isArray(staged) ? staged : []).find((s) => s && s.handle === c.handle);
    if (!target || target.personId) continue;
    target.personId = personId;
    target.matched = true;
    if (c.newPerson && c.newPerson.name) target.personName = String(c.newPerson.name).trim();
    adopted += 1;
  }
  return adopted;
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

// 'paused' is an ACTIVE state: a job holds mid-extraction (feed loop suspended, helper alive), so a
// new run can't start over it and cancel/clear still tear it down.
const ACTIVE_RUN_STATES = Object.freeze(['scanning', 'extracting', 'paused', 'applying']);
const RUN_IN_PROGRESS_ERROR = 'a Discover job is already running';

/**
 * PURE: the ONE answer to "may a new Discover run start from this state?" — `null` when it may, else
 * the refusal to hand straight back to the caller. Both start()'s own guard and the IPC handler's
 * pre-check read this, so they cannot drift apart and admit a call (from `paused`, say) that start()
 * then refuses where nobody can see it.
 */
function startRefusal(state) {
  return ACTIVE_RUN_STATES.includes(state) ? { ok: false, error: RUN_IN_PROGRESS_ERROR, state } : null;
}

/**
 * Create the Assistant background job. All external effects are injected so the whole state machine is
 * unit-testable under `node --test` with no Electron, no native addons, and synthetic candidates:
 *
 * @param {object} [deps]
 * @param {(o:object)=>Array} [deps.scanImessage]   iMessage producer (default: lib/chatdbCandidates)
 * @param {(o:object)=>Array} [deps.scanWhatsapp]   WhatsApp producer (default: lib/whatsappCandidates)
 * @param {(o:object)=>Array} [deps.scanMail]       Apple Mail producer (default: lib/mailCandidates)
 * @param {(id:string,config:object)=>object} [deps.getProvider]  provider factory (default WS-D registry)
 * @param {()=>Array} [deps.listContacts]           app contacts for handle→person (default: [])
 * @param {(op:string,input:object)=>Promise} [deps.forwardWrite]  WS-C write bridge (default: error)
 * @param {(snapshot:object)=>void} [deps.emit]     progress emitter (default: no-op)
 * @param {string|null} [deps.checkpointPath]       userData checkpoint file (default: null → disabled)
 * @param {()=>number} [deps.now]                   clock (default Date.now)
 * @param {number} [deps.cap]                       per-source candidate cap (default Infinity → no
 *                                                   cap: scan every keyword match within the scope)
 */
function createAssistantJob(deps = {}) {
  const {
    scanImessage = (o) => require('./chatdbCandidates').scanCandidates(o),
    scanWhatsapp = (o) => require('./whatsappCandidates').scanCandidates(o),
    // Apple Mail (`~/Library/Mail`) body miner — best-effort + review-only, exactly like WhatsApp: a
    // read failure never fails the run (iMessage stays the PRIMARY source). See lib/mailCandidates.
    scanMail = (o) => require('./mailCandidates').scanCandidates(o),
    getProvider = (id, config) => require('./modelProviders').getProvider(id, config),
    listContacts = () => [],
    // The CALENDAR source: every birthday-titled event this device has imported, plus every person to
    // resolve a title's subject against. Both default to empty so a run with no calendar connected (and
    // every existing test) behaves exactly as before. See lib/calendarBirthdays for the mining rules.
    listCalendarEvents = () => [],
    listPeopleForBirthdays = () => [],
    // Per-match rejections (desktop-local): `[{ signature, ... }]`. Loaded once per run/rehydrate and
    // turned into a Set of signatures used to DROP any finding the reviewer marked "not related", so a
    // rejection persists across the current view, rehydrate, and future scans. Default → none.
    listRejections = () => [],
    // Every relationship row already on a person's card (`[{ personId, name, relationship }]`), so
    // staging can suppress a family finding the card already answers. Default → none, which restores
    // the pre-suppression behaviour exactly.
    listRelationships = () => [],
    // Resolve the account owner's identity (display name + owned handles) so the extractor + guards
    // know WHO the user is and never label the owner as a contact's relative. Default → unknown owner
    // (the self-guard stays inert). main.js wires this to the synced `settings` profile fields.
    getOwnerIdentity = () => ({ displayName: '', handles: [] }),
    forwardWrite = async () => ({ ok: false, error: 'write bridge unavailable' }),
    emit = () => {},
    checkpointPath = null,
    now = () => Date.now(),
    // No per-source count cap by default: every keyword-matched message within the chosen scope
    // becomes a candidate. (Was 800/source; removed so "All messages" truly scans everything.)
    cap = Infinity,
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
  // WHICH flow owns the current 'applying' state: 'auto' (the scan's own auto-apply pass, part of the
  // run) or 'contact' (the reviewer pressed "Apply accepted" on ONE card). The renderer reads this to
  // decide whether the whole section shows a "Saving your changes…" takeover — right for the scan,
  // wrong for a single card, which must show its progress on the card and leave the list alone.
  let applyScope = null;

  // Throttle: emit at most ~1%/5-item granularity during extraction so a large run doesn't
  // flood IPC. The first and last ticks always emit (via the state transitions around extract()).
  let lastEmitProcessed = -1;

  const ACTIVE = new Set(ACTIVE_RUN_STATES);
  const isRunning = () => ACTIVE.has(state);

  // Set by startDetached() for the span of one run: called the moment the run is committed to the long
  // model pass, so the IPC ACK can resolve there instead of waiting out the whole scan.
  let notifyUnderway = null;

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

  /** The owner's household (spouse + children), read off their OWN relationship rows — see
   *  lib/assistantHousehold for why it is derived rather than stored a second time. Best-effort: a
   *  read hiccup, or a user who hasn't designated their own card, degrades to "unknown household",
   *  which leaves the backstop inert and the subject rules doing all the work on their own. */
  function currentHouseholdNames(ownerIdentity) {
    try {
      return household.householdNames(
        listRelationships() || [],
        ownerIdentity && ownerIdentity.selfPersonId,
      );
    } catch {
      return [];
    }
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

  /**
   * What the person cards ALREADY hold, read once per run/rehydrate (like the rejection set) so the
   * live repaint and the authoritative end-of-pass suppress against exactly the same snapshot rather
   * than re-querying per repaint. Best-effort: a read hiccup degrades to "nothing known", which is
   * the old behaviour, never a failed scan.
   */
  function loadKnownFacts() {
    let relationships = null;
    try {
      relationships = relationshipEquivalence.buildRelationshipIndex(listRelationships() || []);
    } catch {
      relationships = null;
    }
    const birthdays = new Map();
    try {
      for (const p of listPeopleForBirthdays() || []) {
        if (!p || !p.id || p.birthdayMonth == null || p.birthdayDay == null) continue;
        const month = Number(p.birthdayMonth);
        const day = Number(p.birthdayDay);
        if (!Number.isInteger(month) || !Number.isInteger(day)) continue;
        birthdays.set(p.id, { month, day, key: `${month}-${day}` });
      }
    } catch {
      birthdays.clear();
    }
    return { relationships, birthdays };
  }

  /**
   * The ONE aggregate → stage → filter path, shared by the live in-flight repaint and the authoritative
   * end-of-pass. Keeping it in one place is what guarantees a live row and its final counterpart are the
   * same row: same guards, same rejection filter, same birthday-conflict precedence, same suppression
   * of what the person card already knows.
   */
  function stageRecords(records, index, ownerIdentity, providerCount, rejected, known, householdNames = []) {
    const aggregated = guards.aggregate(records, {
      resolveName: (handle) => {
        const p = resolvePerson(handle, index);
        return p ? p.name : null;
      },
      owner: ownerIdentity,
      householdNames,
    });
    const contacts = stageAggregate(aggregated, index, { providerCount, owner: ownerIdentity });
    return suppressKnownFindings(
      filterRejectedContacts(calendarBirthdays.resolveBirthdayConflicts(contacts), rejected),
      known,
    );
  }

  /**
   * Mine this device's calendar for confirmed birthdays and shape them as pipeline records, so they
   * pass through the SAME guards.aggregate → stageAggregate path a message does rather than around it.
   * Best-effort: a calendar read hiccup degrades to "no calendar findings", never fails the scan.
   *
   * `handleFor` keeps a calendar birthday on the card the messages already built for that person: the
   * miner knows the person id, so if this run's candidates carry a handle that resolves to them, the
   * finding is filed under it and the two sources land on one card. Everyone else gets `person:<id>`.
   */
  function calendarBirthdayRecords(index, messageHandles) {
    try {
      const events = listCalendarEvents() || [];
      if (!events.length) return { records: [], drops: null, mined: 0 };
      const people = listPeopleForBirthdays() || [];
      const { findings, drops } = calendarBirthdays.mineCalendarBirthdays({ events, people });
      const byPerson = new Map();
      for (const handle of messageHandles || []) {
        const p = resolvePerson(handle, index);
        if (p && !byPerson.has(p.personId)) byPerson.set(p.personId, handle);
      }
      const records = calendarBirthdays.buildCalendarBirthdayRecords(findings, {
        handleFor: (personId) => byPerson.get(personId) || null,
      });
      return { records, drops, mined: findings.length };
    } catch {
      return { records: [], drops: null, mined: 0 };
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
      // Only meaningful while `state === 'applying'`; null otherwise.
      applyScope: state === 'applying' ? applyScope : null,
      reviewCount: reviewCount(),
      // formatSyncProgress-compatible fields so the renderer can drive a determinate bar directly.
      total: counts.total,
      received: counts.processed,
      percent: counts.total > 0 ? Math.round((counts.processed / counts.total) * 100) : null,
      indeterminate: counts.total === 0 && (state === 'scanning' || state === 'extracting'),
      contacts: withRejectionIdentity(staged),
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
      // The owner card can only offer the reserved synthetic self id when the user has a profile but
      // has NOT designated which contact is them — there is no `people` row behind it, so a write
      // anchored to it lands nowhere and reads back nowhere. Fail the finding EXPLICITLY with an
      // actionable reason instead: the alternative (write it anyway) is the silent-data-loss bug, and
      // minting a self person on the user's behalf would guess at a row we have no business inventing.
      if (intent.input.id === SELF_PROFILE_PERSON_ID) {
        const ids = intent.findingIds || (intent.findingId ? [intent.findingId] : []);
        for (const fid of ids) {
          results.push({ findingId: fid, status: 'invalid', reason: NO_SELF_PERSON_REASON });
          annotate(fid, 'invalid', NO_SELF_PERSON_REASON);
        }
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
    // Point the staged contact at the person we just created for it, so the NEXT accept on that card
    // (this session, after a chrome reload, or from a rehydrated checkpoint) fills that person instead
    // of creating a second one from the same handle.
    adoptCreatedPeople(staged, payload, createdIds);
    return { ok: true, results, createdIds };
  }

  // ── public API ──────────────────────────────────────────────────────────────────────────────────
  const job = {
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
        const before = JSON.stringify(staged);
        try {
          let index = null;
          try { index = buildContactIndex(listContacts()); } catch { index = null; }
          const ownerIdentity = currentOwnerIdentity();
          // Re-derive the findings from their own stored evidence BEFORE the owner card is
          // re-resolved, because the replay can create that card (the user's own birthday, or a
          // sign-off saying how a contact is related to them, lands on "You"). See restageFindings
          // for why this runs every time.
          staged = restageFindings(staged, {
            index,
            owner: ownerIdentity,
            providerCount: (meta && meta.providerCount) || 1,
            householdNames: currentHouseholdNames(ownerIdentity),
          });
          // Idempotent, and re-run here for the same reason the re-derivation is: a checkpoint written
          // before a later scan added calendar evidence can still be holding the message-derived row it
          // now contradicts.
          staged = calendarBirthdays.resolveBirthdayConflicts(staged);
          staged = reresolveOwnerContacts(staged, index, ownerIdentity);
          // LAST, because it is the only step that needs the FINAL personId: the owner card's target
          // is only correct once reresolveOwnerContacts has pointed it at the designated self person.
          staged = suppressKnownFindings(staged, loadKnownFacts());
        } catch { /* leave the rehydrated staging untouched on any failure */ }
        // Persist a re-derivation so the on-disk copy stops being stale: without this the fix would
        // be re-applied from scratch on every launch and an inspection of the file would still show
        // the pre-fix classification.
        if (JSON.stringify(staged) !== before) writeCheckpoint();
        emitSnapshot();
      }
      return loaded;
    },

    /** Current serializable snapshot (state + counts + staged results) for rehydrate on view (re)open. */
    getState() {
      return snapshot();
    },

    /**
     * The owner's household as the chrome needs it at Discover-CLICK time: `{ names, hasSelfPerson }`.
     * Deliberately NOT part of `snapshot()` — that is emitted on every progress tick, and this reads
     * the DB. Answering the pre-scan prompt is the only caller.
     * @returns {{names:string[], hasSelfPerson:boolean}}
     */
    household() {
      const ownerIdentity = currentOwnerIdentity();
      return {
        names: currentHouseholdNames(ownerIdentity),
        hasSelfPerson: Boolean(ownerIdentity && ownerIdentity.selfPersonId),
      };
    },

    /**
     * Start a background Discover run for the selected provider + scope. Returns a terminal result
     * ({ ok:true, state } | { ok:false, error|cancelled }). Progress is delivered via `emit`.
     */
    async start({ provider, config = {}, scope = DEFAULT_SCOPE, reviewMode = 'review', providerCount = 1 } = {}) {
      const refused = startRefusal(state);
      if (refused) return refused;

      controller = new AbortController();
      const { signal } = controller;
      feedGate = createFeedGate();
      staged = [];
      autoApplied = null;
      error = null;
      counts = { scanned: 0, candidates: 0, processed: 0, total: 0 };
      lastEmitProcessed = -1;
      meta = { provider, scope, reviewMode, providerCount, startedAt: now(), finishedAt: null };

      // 1) SCAN — both producers, bounded only by the scope window (no per-source count cap).
      setState('scanning');
      const since = scopeToSince(scope, now());
      let imessage = [];
      let whatsapp = [];
      // iMessage is the PRIMARY source: a hard read failure (e.g. Full Disk Access revoked, a
      // locked/corrupt chat.db) must SURFACE as an error, not be swallowed into an empty "ready"
      // result — that silent path is the "Discover did nothing" bug (#1). A missing chat.db still
      // soft-returns []. WhatsApp is best-effort + review-only (M4), so its failures never fail the run.
      let mail = [];
      let imessageError = null;
      try { imessage = scanImessage({ since, cap }) || []; } catch (err) { imessageError = describeError(err); imessage = []; }
      try { whatsapp = scanWhatsapp({ since, cap }) || []; } catch { whatsapp = []; }
      // Apple Mail: best-effort. The user's own email addresses (from their profile) let the producer
      // set is_from_me for sent mail so the model attributes "my wife…" to the right speaker. A read
      // failure (no store / revoked FDA) is swallowed here — mail is review-only, never fails the run.
      try {
        const mailSelfAddresses = (currentOwnerIdentity().handles || []).filter((h) => String(h).includes('@'));
        mail = scanMail({ since, cap, selfAddresses: mailSelfAddresses }) || [];
      } catch { mail = []; }
      if (signal.aborted) { setState('idle'); return { ok: false, cancelled: true }; }
      const candidates = [...imessage, ...whatsapp, ...mail];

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

      // And what the person cards already hold, for the same reason and with the same lifetime: a
      // suggestion the card already answers is not a finding, it is the previous scan repeating
      // itself over the reviewer's corrections.
      const known = loadKnownFacts();

      // Account-owner identity for prompt context + the deterministic self-guard. Resolved ONCE per
      // run (best-effort: a read hiccup degrades to an unknown owner → self-guard inert, prompts
      // unchanged). Threaded into the provider prompt preamble AND every guard pass below.
      const ownerIdentity = currentOwnerIdentity();

      // Who lives with the user, derived from their own card's spouse/child rows. The suppression
      // backstop behind grammatical binding — see lib/assistantHousehold.
      const householdNames = currentHouseholdNames(ownerIdentity);

      // The CALENDAR source. Mined BEFORE extraction (it is a deterministic pass over stored events, not
      // a model run) so its findings are in the live list from the first repaint, and so a run with no
      // messages at all — no Full Disk Access, an empty chat.db — still surfaces them.
      const calendar = calendarBirthdayRecords(contactIndex, candidates.map((c) => c && c.handle));
      // Why the calendar yielded what it did, for the same reason `cal_last_import_diag` exists: this
      // source refuses far more than it admits BY DESIGN (a one-off party is not a birthday), and
      // "nothing appeared" is otherwise indistinguishable from "nothing ran".
      if (calendar.drops) meta.calendar = { mined: calendar.mined, drops: calendar.drops };

      if (!candidates.length && !calendar.records.length) {
        // Nothing to extract — a valid, empty "ready" result (the review list shows an empty state).
        meta.finishedAt = now();
        staged = [];
        setState('ready');
        writeCheckpoint();
        return { ok: true, state: 'ready' };
      }

      if (!candidates.length) {
        meta.finishedAt = now();
        staged = stageRecords(calendar.records, contactIndex, ownerIdentity, providerCount, rejected, known, householdNames);
        setState('ready');
        writeCheckpoint();
        return { ok: true, state: 'ready' };
      }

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
      // Seeded with the calendar records so a mined birthday is on screen before the model has read its
      // first message, and so a cancel mid-extraction still leaves them staged.
      const liveRecords = [...calendar.records];
      const restageLive = () => {
        staged = stageRecords(liveRecords, contactIndex, ownerIdentity, providerCount, rejected, known, householdNames);
      };
      if (liveRecords.length) restageLive();

      // The run is now committed to the model pass — the only unbounded step. Everything that could
      // still have refused (scan read, provider construction, availability) has already had its say,
      // so this is where startDetached()'s caller gets its "yes, it started" and stops waiting.
      if (notifyUnderway) notifyUnderway();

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
                    contactHandle: cand.handle,
                    owner: ownerIdentity,
                  });
                  // Pass the source text so the teaser can tell a real birthday from a mere date-in-text
                  // (hasBirthdayCue); it's used ONLY to classify and is never surfaced in the teaser.
                  teaser = buildTeaser(guarded, {
                    contactName: person ? person.name : null,
                    sourceText: cand.text || '',
                  });
                  const guardedAny = guarded && ((guarded.family && guarded.family.length)
                    || (guarded.birthdays && guarded.birthdays.length)
                    || (guarded.ownerBirthdays && guarded.ownerBirthdays.length));
                  if (guardedAny) {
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
      // The calendar's records are deterministic, not model output, so they join the authoritative pass
      // as peers of the message records rather than being merged in afterwards.
      records.push(...calendar.records);

      // 4) RESOLVE handles → people. Reuse the up-front index when it built cleanly; otherwise
      // re-derive it here (this preserves the original throw-on-failure behavior). Built BEFORE
      // aggregate so sender-aware attribution can resolve a handle to the contact's name (letting
      // third-person "Louise's husband" attach to the contact named Louise).
      const index = contactIndex || buildContactIndex(listContacts());
      // Filter out the reviewer's persisted per-match rejections before this becomes the source of
      // truth — so rejected matches are excluded from the review view AND from any auto-apply payload.
      staged = stageRecords(records, index, ownerIdentity, providerCount, rejected, known, householdNames);

      // 5) ROUTE — auto-apply the high-confidence remainder in auto mode, else stage all for review.
      if (reviewMode === 'auto') {
        // The scan's OWN auto-apply pass — a whole-run phase, so the global progress panel is right here.
        applyScope = 'auto';
        setState('applying');
        try {
          await runAutoApply();
        } catch (err) {
          // Auto-apply is best-effort; a bridge hiccup falls back to full review.
          error = null;
          autoApplied = { applied: 0, review: reviewCount(), error: describeError(err) };
        }
        applyScope = null;
      }

      meta.finishedAt = now();
      setState('ready');
      writeCheckpoint();
      return { ok: true, state: 'ready', autoApplied };
    },

    /**
     * start(), but answering only the question the caller (the IPC handler) actually asked: DID IT
     * START? Resolves with `{ ok:true, started:true, state }` once the run is committed to the long
     * model pass — which then continues in the background, streaming through `emit` — and with the
     * run's own `{ ok:false, ... }` when it refuses or fails before that point. So every refusal
     * start() can make reaches the caller, and none of them costs the caller the whole scan.
     */
    startDetached(opts = {}) {
      const refused = startRefusal(state);
      if (refused) return Promise.resolve(refused);
      return new Promise((resolve) => {
        let settled = false;
        const settle = (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        const mine = () => settle({ ok: true, started: true, state });
        notifyUnderway = mine;
        job.start(opts).then(
          (result) => settle(result),
          (err) => settle({ ok: false, error: describeError(err) }),
        ).finally(() => { if (notifyUnderway === mine) notifyUnderway = null; });
      });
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
      // A reviewer-initiated apply is scoped to the row(s) in the payload, NOT the whole section: the
      // renderer keeps the rest of the review list mounted and shows progress on the card itself.
      applyScope = 'contact';
      setState('applying');
      let result;
      try {
        result = await executeApply(payload || { contacts: [] }, { auto: false });
      } catch (err) {
        applyScope = null;
        error = describeError(err);
        setState('error');
        return { ok: false, error };
      }
      applyScope = null;
      meta.finishedAt = now();
      // Per-row Accept means apply() is called once per suggestion the reviewer takes. Stay in `ready`
      // (refreshing the checkpoint so applied items aren't re-offered on relaunch) while any finding
      // still needs review; only settle to `done` — and drop the checkpoint — once nothing remains.
      if (reviewCount() > 0) {
        setState('ready');
        writeCheckpoint();
      } else {
        setState('done');
        dropCheckpoint(); // staging done — drop the on-disk copy (privacy + no stale resume)
      }
      return { ok: true, results: result.results, contacts: withRejectionIdentity(staged) };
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
      applyScope = null;
      counts = { scanned: 0, candidates: 0, processed: 0, total: 0 };
      meta = { provider: null, scope: null, reviewMode: 'review', providerCount: 1, startedAt: null, finishedAt: null };
      dropCheckpoint();
      setState('idle');
      return { ok: true };
    },
  };
  return job;
}

module.exports = {
  CHECKPOINT_VERSION,
  SELF_PROFILE_PERSON_ID,
  NO_SELF_PERSON_REASON,
  DEFAULT_SCOPE,
  SCOPE_YEARS,
  ACTIVE_RUN_STATES,
  RUN_IN_PROGRESS_ERROR,
  startRefusal,
  scopeToSince,
  normalizeHandleKey,
  buildContactIndex,
  resolvePerson,
  peopleFromIndex,
  resolveFindingSubject,
  handleIsOwner,
  resolveOwnerProfile,
  reresolveOwnerContacts,
  findingSourceKinds,
  isHighConfidence,
  autoApplyEligible,
  parseFindingBirthday,
  normalizeRelationshipBirthday,
  familyFindingId,
  birthdayFindingId,
  makeFinding,
  stageAggregate,
  restageFindings,
  restageBirthdays,
  suppressKnownFindings,
  filterRejectedContacts,
  withRejectionIdentity,
  buildTeaser,
  planApply,
  adoptCreatedPeople,
  createFeedGate,
  createAssistantJob,
};
