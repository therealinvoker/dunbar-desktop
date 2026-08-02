'use strict';

// Write-back orchestration for "Let Dunbar update my Contacts" (Phase B step 1).
//
// Scope (KEPT TIGHT): push back ONLY name / phone / email / mailing address, stable-id-matched,
// no-conflict-only. It reads people from the desktop appdb that carry a fresh `manual_edited_at` stamp
// for name/phone/email/mailingAddress (newer than a per-person watermark), resolves each person's
// `contacts-id` anchor (the macOS
// ZUNIQUEID stored as a contact_points row), and — for cards whose current value has NOT changed
// externally — pushes only the manually-edited fields through the native bridge (lib/contactsWrite).
//
// Safety model (three-way, deliberately simple for step 1):
//   newValue  = Dunbar's current (manually-edited) value on the people row.
//   baseline  = Dunbar's OLD imported value = the desktop-local stored baseline (from a prior write),
//               else the seeded contact_points primary (cp_<id>_<kind>_primary), which the phone's
//               setContactDetail() leaves at the imported value when the user edits people.phone/email.
//   cardValue = the card's CURRENT value (re-read from the address book).
//   Decision per field:
//     • no newValue                 → skip (never wipe a field).
//     • cardValue == newValue       → already in sync (no write; still lets the watermark advance).
//     • cardValue is empty          → fill it (write; the helper inserts a new labeled value).
//     • baseline && cardValue==base → card is stale/unchanged externally → safe overwrite (write;
//                                      the helper targets the specific labeled value via `previous`).
//     • card differs from BOTH baseline and newValue:
//         – field was MANUALLY edited in Dunbar → the user's explicit instruction WINS → overwrite the
//           current card value (write; `previous` = the current card value so the helper targets it).
//         – field was NOT manually edited        → genuine external change → CONFLICT → "needs review".
//   In practice planPerson only ever considers fields carrying a fresh `manual_edited_at`, so a
//   divergent card on an edited field reconciles to the user's value rather than stalling in review.
//   A person with NO contacts-id anchor is SKIPPED (never guessed by phone/email for a write).
//   Watermark advances only when the card was resolved without a hard FAILURE, so a transient
//   permission/helper failure is retried next run; a genuine conflict is surfaced for step-2 review.
//
// The pure planners (planField/planPerson/selectCandidates) are exported + unit-tested; runWriteback
// is the IO shell with every dependency injected (data source, card reader, write fn, state, clock).

const FIELDS = ['name', 'phone', 'email', 'mailingAddress'];

// The orchestration's field names map 1:1 to the native bridge's field names, EXCEPT `mailingAddress`
// (the appdb/people column + manual-edit key) which the bridge (lib/contactsWrite) calls `address`.
const FIELD_TO_BRIDGE = { name: 'name', phone: 'phone', email: 'email', mailingAddress: 'address' };

/** PURE: parse a `people.manual_edited_at` JSON blob into a `field → epoch-ms` map (mirrors the phone's
 *  repository.parseManualEdits). Tolerates NULL / malformed / non-numeric → {}. */
function parseManualEdits(raw) {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Digits-only phone comparison (last 10 when longer), mirroring the reader's phone match intent. */
function phoneDigits(s) {
  const digits = String(s == null ? '' : s).replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** PURE: field-aware value equality used for the no-conflict compare. */
function valuesEqual(field, a, b) {
  const sa = a == null ? '' : String(a).trim();
  const sb = b == null ? '' : String(b).trim();
  if (field === 'phone') {
    const da = phoneDigits(sa);
    const db = phoneDigits(sb);
    return da !== '' && da === db;
  }
  if (field === 'email') return sa.toLowerCase() === sb.toLowerCase();
  return sa === sb;
}

/** The larger manual-edit stamp among the three handled fields (0 when none). */
function maxHandledStamp(manualEdits) {
  return FIELDS.reduce((m, f) => Math.max(m, manualEdits[f] || 0), 0);
}

/**
 * PURE: decide what to do with ONE field.
 *
 * The three-way no-conflict check protects fields the user did NOT touch in Dunbar from clobbering an
 * external card change. But when the user MANUALLY edited this field in Dunbar with write-back enabled,
 * that's their explicit instruction — so `manualEdited` flips the final "card diverged from both the
 * baseline and the new value" branch from a `conflict` (defer to review) into a `write` that overwrites
 * the current card value (targeted via `previous: cardValue`). Fields WITHOUT a manual edit keep the
 * old behavior and still yield to external changes.
 *
 * @param {'name'|'phone'|'email'|'mailingAddress'} field
 * @param {{ newValue?:string, cardValue?:string, baseline?:string, manualEdited?:boolean }} v
 * @returns {{ action:'skip'|'synced'|'fill'|'write'|'conflict', value?:string, previous?:string }}
 */
function planField(field, { newValue, cardValue, baseline, manualEdited = false } = {}) {
  const nv = newValue == null ? '' : String(newValue).trim();
  if (!nv) return { action: 'skip' };
  const cv = cardValue == null ? '' : String(cardValue).trim();
  const bl = baseline == null ? '' : String(baseline).trim();

  if (valuesEqual(field, cv, nv)) return { action: 'synced', value: nv };
  if (cv === '') return { action: 'fill', value: nv };
  if (bl !== '' && valuesEqual(field, cv, bl)) return { action: 'write', value: nv, previous: bl };
  // Card diverges from BOTH the baseline and the new value. A manually-edited field wins (the user
  // explicitly changed it in Dunbar with write-back on) and overwrites the current card value; an
  // untouched field is a genuine external change → defer to review.
  if (manualEdited) return { action: 'write', value: nv, previous: cv };
  return { action: 'conflict' };
}

/**
 * PURE: plan every handled field for one person against its card. Returns the per-field decisions plus
 * a rolled-up summary: `write` (fields to send to the bridge, with previous), `needsReview` (conflicts),
 * `synced` (already-matching handled fields), and `stamp` (the watermark to advance to on success).
 *
 * @param {{
 *   person: { id:string, name?:string, phone?:string, email?:string, manualEdits:Record<string,number> },
 *   card: { name?:string, phone?:string, email?:string } | null,
 *   baseline?: { name?:string, phone?:string, email?:string },
 *   sinceStamp?: number,   // the person's current watermark.at (only fields stamped AFTER it count)
 * }} args
 */
function planPerson({ person, card, baseline = {}, sinceStamp = 0 }) {
  const manualEdits = person.manualEdits || {};
  const perField = {};
  const write = {};
  const syncedFields = [];
  const conflictFields = [];

  // The card must be readable to make a no-conflict decision; a missing card can't be verified.
  const cardKnown = card && typeof card === 'object';

  for (const field of FIELDS) {
    const stamp = manualEdits[field] || 0;
    // Only fields the user manually edited AFTER the watermark are in scope this run.
    if (!(stamp > sinceStamp)) continue;
    if (!cardKnown) {
      perField[field] = { action: 'skip' };
      continue;
    }
    // Every field that clears the stamp guard above carries a fresh `manual_edited_at` for this run, so
    // it is a deliberate user edit → mark it manual-edited so planField lets it win a card divergence.
    const decision = planField(field, {
      newValue: person[field],
      cardValue: card[field],
      baseline: baseline[field],
      manualEdited: true,
    });
    perField[field] = decision;
    if (decision.action === 'write' || decision.action === 'fill') {
      write[field] = { value: decision.value, ...(decision.previous ? { previous: decision.previous } : {}) };
    } else if (decision.action === 'synced') {
      syncedFields.push(field);
    } else if (decision.action === 'conflict') {
      conflictFields.push(field);
    }
  }

  return {
    perField,
    write, // { field: { value, previous? } } — only the fields to actually push
    writeFields: Object.keys(write),
    syncedFields,
    conflictFields,
    needsReview: conflictFields.length > 0,
    cardKnown: Boolean(cardKnown),
    stamp: maxHandledStamp(manualEdits),
  };
}

/**
 * PURE: from all people + their watermarks, pick the ones with a name/phone/email manual edit newer
 * than their watermark. Splits out those missing a contacts-id anchor (reported, never written).
 *
 * @param {Array<{ id:string, manualEdits:Record<string,number>, contactsId?:string|null }>} people
 * @param {Record<string, { at:number }>} watermarks
 * @returns {{ candidates:Array, noAnchor:Array }}
 */
function selectCandidates(people, watermarks = {}) {
  const candidates = [];
  const noAnchor = [];
  for (const p of people || []) {
    const since = (watermarks[p.id] && Number(watermarks[p.id].at)) || 0;
    const stamp = maxHandledStamp(p.manualEdits || {});
    if (!(stamp > since)) continue; // no fresh handled edit → not in scope
    if (!p.contactsId) {
      noAnchor.push(p);
      continue;
    }
    candidates.push(p);
  }
  return { candidates, noAnchor };
}

/**
 * IO shell: run one write-back pass. Every dependency is injected so it is fully unit-testable without
 * Electron, the appdb, the address book, or the native binary.
 *
 * @param {{
 *   people: Array<{ id, name?, phone?, email?, manualEdits, contactsId }>,   // from collect(appdb)
 *   cardsById: Record<string, { name?, phone?, email? }>,                    // current address-book values by contactId
 *   importedBaselineByPerson?: Record<string, { phone?, email? }>,           // seeded contact_points primaries
 *   state: typeof import('./contactsWritebackState'),                        // watermark + baseline store
 *   writeContact: (fields) => Promise<{ ok:boolean, updated?:string[], code?, error? }>,
 *   log?: (entry) => void,
 * }} deps
 * @returns {Promise<{ updated:number, synced:number, needsReview:number, noAnchor:number, notFound:number, failed:number, considered:number, details:Array }>}
 */
async function runWriteback({ people, cardsById, importedBaselineByPerson = {}, state, writeContact, log }) {
  const watermarks = state.load().watermarks || {};
  const { candidates, noAnchor } = selectCandidates(people, watermarks);

  const result = {
    updated: 0,
    synced: 0,
    needsReview: 0,
    noAnchor: noAnchor.length,
    notFound: 0,
    failed: 0,
    considered: candidates.length,
    details: [],
  };

  for (const person of candidates) {
    const card = cardsById[person.contactsId] || null;
    const storedBaseline = (watermarks[person.id] && watermarks[person.id].baseline) || {};
    const imported = importedBaselineByPerson[person.id] || {};
    // Stored baseline (last written / confirmed) wins over the seeded imported primary.
    const baseline = {
      name: storedBaseline.name, // no imported baseline for name (Dunbar keeps only the display name)
      phone: storedBaseline.phone || imported.phone,
      email: storedBaseline.email || imported.email,
      // No imported/seeded baseline for the mailing address (no contact_points primary for it), so
      // the FIRST address write only lands when the card address is empty (fill) or already matches;
      // any other divergence is a conflict (deferred), never a blind overwrite. Once written, the
      // stored baseline lets a later edit safely overwrite. Composed apples-to-apples: the card's
      // address arrives already formatted by the helper's formatPostalAddress (see readContactsCardsById).
      mailingAddress: storedBaseline.mailingAddress,
    };
    const since = (watermarks[person.id] && Number(watermarks[person.id].at)) || 0;

    const plan = planPerson({ person, card, baseline, sinceStamp: since });

    if (!plan.cardKnown) {
      // Card not readable / not found by its id → cannot verify no-conflict; retry next run.
      result.notFound += 1;
      result.details.push({ personId: person.id, contactsId: person.contactsId, outcome: 'not-found' });
      if (log) log({ personId: person.id, contactsId: person.contactsId, outcome: 'not-found' });
      continue;
    }

    const hasWrites = plan.writeFields.length > 0;
    let wrote = false;
    if (hasWrites) {
      const fields = { contactId: person.contactsId };
      // Map orchestration field names → bridge field names (mailingAddress → address).
      for (const f of plan.writeFields) fields[FIELD_TO_BRIDGE[f] || f] = plan.write[f];
      let res;
      try {
        res = await writeContact(fields);
      } catch (err) {
        res = { ok: false, code: 'exception', error: err && err.message ? err.message : String(err) };
      }
      if (!res || res.ok !== true) {
        // Hard failure → do NOT advance the watermark; retried next run.
        result.failed += 1;
        const detail = { personId: person.id, contactsId: person.contactsId, outcome: 'failed', code: res && res.code, error: res && res.error };
        result.details.push(detail);
        if (log) log(detail);
        continue;
      }
      wrote = true;
    }

    // Success (wrote something) OR nothing to write but the handled fields were already synced/conflict.
    if (wrote) result.updated += 1;
    else if (plan.syncedFields.length > 0 && plan.writeFields.length === 0 && plan.conflictFields.length === 0) {
      result.synced += 1;
    }
    if (plan.needsReview) result.needsReview += 1;

    // Advance the watermark past the handled edits (conflicts are surfaced for step-2 review, not
    // auto-retried) and record the new baseline for the fields we wrote or confirmed in sync.
    const nextBaseline = {};
    for (const f of plan.writeFields) nextBaseline[f] = plan.write[f].value;
    for (const f of plan.syncedFields) nextBaseline[f] = String(person[f]).trim();
    state.advanceWatermark(person.id, plan.stamp, nextBaseline);

    const detail = {
      personId: person.id,
      contactsId: person.contactsId,
      outcome: wrote ? 'updated' : plan.needsReview ? 'needs-review' : 'synced',
      wrote: plan.writeFields,
      conflicts: plan.conflictFields,
    };
    result.details.push(detail);
    if (log) log(detail);
  }

  return result;
}

/**
 * Build the write-back inputs from the live appdb: the people carrying a `manual_edited_at` stamp, each
 * person's `contacts-id` anchor, and the seeded imported phone/email baselines (contact_points
 * primaries). Read-only; returns empty structures on any failure. Used by main.js before runWriteback.
 *
 * When `personId` is provided every query is filtered to that ONE person, so an auto-sync fired on an
 * edit costs a couple of point-lookups instead of scanning the whole people table (~thousands of rows)
 * on every keystroke-save. The selection/no-conflict/watermark logic downstream is identical either
 * way — this just narrows the candidate set to a single row.
 *
 * @param {{ handle: Function }} appdb  the desktop appdb module (uses op:'all' reads)
 * @param {{ personId?: string }} [opts]  when set, scope the collect to a single person
 */
function collect(appdb, { personId } = {}) {
  const q = (sql, params) => {
    try {
      return appdb.handle({ op: 'all', sql, params: params || [] }).rows || [];
    } catch {
      return [];
    }
  };
  const scoped = typeof personId === 'string' && personId !== '';
  // Only people with ANY manual edit recorded are candidates; parse + filter to the handled fields.
  const rows = scoped
    ? q(
        "SELECT id, name, phone, email, mailing_address, manual_edited_at FROM people WHERE id = ? AND manual_edited_at IS NOT NULL AND manual_edited_at <> ''",
        [personId],
      )
    : q(
        "SELECT id, name, phone, email, mailing_address, manual_edited_at FROM people WHERE manual_edited_at IS NOT NULL AND manual_edited_at <> ''",
      );
  const anchors = scoped
    ? q("SELECT person_id, normalized_key FROM contact_points WHERE kind = 'contacts-id' AND person_id = ?", [personId])
    : q("SELECT person_id, normalized_key FROM contact_points WHERE kind = 'contacts-id'");
  const contactsIdByPerson = new Map();
  for (const a of anchors) {
    // First anchor wins; the normalized_key holds the raw ZUNIQUEID (see phone contactsIdKey).
    if (!contactsIdByPerson.has(a.person_id) && a.normalized_key) {
      contactsIdByPerson.set(a.person_id, String(a.normalized_key));
    }
  }
  const primaries = scoped
    ? q(
        "SELECT person_id, kind, value FROM contact_points WHERE (kind = 'phone' OR kind = 'email') AND is_primary = 1 AND person_id = ?",
        [personId],
      )
    : q(
        "SELECT person_id, kind, value FROM contact_points WHERE (kind = 'phone' OR kind = 'email') AND is_primary = 1",
      );
  const importedBaselineByPerson = {};
  for (const p of primaries) {
    const entry = importedBaselineByPerson[p.person_id] || (importedBaselineByPerson[p.person_id] = {});
    if ((p.kind === 'phone' || p.kind === 'email') && p.value != null && String(p.value).trim() !== '') {
      // First primary of each kind wins (deterministic cp_<id>_<kind>_primary seed).
      if (entry[p.kind] == null) entry[p.kind] = String(p.value);
    }
  }
  const people = rows
    .map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone,
      email: r.email,
      // `mailing_address` is the single composed line Dunbar stores (formatDeviceAddress), compared
      // apples-to-apples against the card's composed address. '' when the person has none.
      mailingAddress: r.mailing_address,
      manualEdits: parseManualEdits(r.manual_edited_at),
      contactsId: contactsIdByPerson.get(r.id) || null,
    }))
    .filter((p) => maxHandledStamp(p.manualEdits) > 0);
  return { people, importedBaselineByPerson };
}

module.exports = {
  FIELDS,
  parseManualEdits,
  valuesEqual,
  phoneDigits,
  maxHandledStamp,
  planField,
  planPerson,
  selectCandidates,
  runWriteback,
  collect,
};
