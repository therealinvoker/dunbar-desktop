'use strict';

// AUTO-APPLY of answers a friend texted back in reply to an Assistant Request.
//
// A reply used to become a SUGGESTION the user had to Accept before anything was written, and the
// closing acknowledgement fired off the back of that Accept. Both halves now happen on their own: an
// answer that clears the confidence gates is written immediately, and the thank-you follows from the
// write. What the user gets instead of a review step is an UNDO on every automatic write — recorded in
// the auto-apply ledger (lib/appdb assistant_auto_applied) and surfaced on the "Recently updated" row.
//
// WHAT GUARDS THIS. Nothing in here judges whether an answer is any good, and that is deliberate: the
// judging already happened, upstream and unchanged, in `extractInfoAnswers` (lib/infoAnswerExtract).
// A model's address/birthday must be GROUNDED in the reply text; an email/phone must pass format
// validation; anything that fails is dropped with a reason and never becomes a proposal. So the famous
// bad case — a friend replying "2" to something unrelated — arrives here as NO PROPOSAL AT ALL, which
// is why it writes nothing and says nothing. Those gates are now the only thing between a reply and the
// user's address book, so this module must never be given a "just apply it anyway" path.
//
// Kept separate from main.js, with every side effect injected, so exactly that property is testable
// without Electron, a database, or a model.

// ── The auto-path address guard ────────────────────────────────────────────────────────────────────
// One extra brake that exists ONLY here, on the automatic path. `isPlausibleAddress` upstream asks for
// four characters and two letters — enough to reject the bare "2" it was written for, but "sure thing"
// clears it. That was survivable while a human accepted every suggestion; it is not survivable now that
// clearing the gates means the value is WRITTEN and the friend is TOLD we saved it.
//
// This is deliberately additive. `isPlausibleAddress` and the manual review path are untouched, so a
// value this rejects still reaches the user as an ordinary suggestion they can accept — nothing is
// lost, it just never happens silently. Rejecting too much is therefore cheap (one manual accept) and
// accepting too much is not (a wrong address written and a friend thanked for it), so this leans
// toward rejecting when unsure.
//
// Birthdays are untouched: their own validator already requires a real month/day, which prose cannot
// accidentally satisfy.

// ── The AI final-confirmation gate ──────────────────────────────────────────────────────────────
// The FUZZY, prose-derived fields whose automatic thank-you requires an explicit AI sign-off. These
// are the fields a chatty reply can accidentally satisfy — a mailing address ("22k usd in August…")
// or a birthday scraped from a sentence — and, crucially, the ONLY fields the deterministic regex
// fallback can produce with NO model involvement. Before Dunbar writes one of these to a friend's
// record and TEXTS THEM a thank-you, the `confirm` seam (an independent model pass) must return true.
//
// email / phone are deliberately NOT here: they are UNIVERSAL, format-validated shapes (a real
// address@domain / a 10–15 digit number), so a regex match is trustworthy on its own and doesn't need
// a second model opinion. Keeping them off the gate also means an email-only reply still auto-applies
// with no model round-trip.
const CONFIRM_FIELDS = new Set(['mailing_address', 'birthday']);

/** A place-shaped trailing token: a region abbreviation (BC, CA, NW) or a capitalized name (Canada). */
function looksLikePlaceToken(part) {
  const s = String(part || '').trim();
  if (!s) return false;
  if (/^[A-Z]{2,3}$/.test(s)) return true; // BC, CA, UK, NSW
  return /^\p{Lu}\p{L}+$/u.test(s); // Canada, France, Whistler
}

/**
 * Does this free-text value carry an actual address-like SIGNAL, as opposed to being a sentence that
 * happens to be long enough? Used only to decide whether an address may be applied AUTOMATICALLY.
 *
 * Accepts on any of:
 *   - a DIGIT anywhere — a street number or a postal code, which conversational replies rarely carry;
 *   - THREE OR MORE comma-separated parts — "Vancouver, BC, Canada", the city/region/country shape;
 *   - TWO parts whose last is place-shaped — "Vancouver, BC", "Paris, France".
 * Everything else — "sure thing", "sounds good", "yes, sure" — is refused.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isAutoApplicableAddress(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return false;
  if (/\d/.test(s)) return true;
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 3) return true;
  if (parts.length === 2 && looksLikePlaceToken(parts[parts.length - 1])) return true;
  return false;
}

/**
 * Which of a proposal's fields may be written automatically. Only `mailing_address` is examined; every
 * other field is governed entirely by the upstream gates, unchanged.
 * @returns {{auto:string[], deferred:string[]}} field names to apply now, and to leave for review
 */
function partitionAutoApplicable(answers) {
  const auto = [];
  const deferred = [];
  for (const field of Object.keys(answers || {})) {
    if (field === 'mailing_address' && !isAutoApplicableAddress(answers[field])) deferred.push(field);
    else auto.push(field);
  }
  return { auto, deferred };
}

/**
 * A copy of `proposal` carrying only `fields` — used to hand the review surface exactly the answers the
 * auto path declined, without also re-offering the ones it just wrote.
 */
function reduceProposalToFields(proposal, fields) {
  const answers = {};
  const fieldSignatures = {};
  for (const field of fields) {
    answers[field] = proposal.answers[field];
    if (proposal.fieldSignatures && proposal.fieldSignatures[field]) {
      fieldSignatures[field] = proposal.fieldSignatures[field];
    }
  }
  return { ...proposal, fields: [...fields], answers, fieldSignatures };
}

/**
 * Auto-apply what can be applied; return what still needs a human.
 *
 * Per FIELD, not per proposal. Each field is CLAIMED in the ledger under its handled signature before
 * the write, which buys three things at once: a repeated sweep re-deriving the same answer applies
 * nothing, a value the user undid can never come back (the claim is refused for undone rows too), and
 * a corrected answer — which normalizes to a different signature — is still free to apply.
 *
 * Only the TOKEN path is auto-applied. A proposal with no token is a shared vCard or a free-text message
 * with no request behind it: there is no ask of ours for it to be answering, so it passes straight
 * through to review exactly as before.
 *
 * @param {object} o
 * @param {Array<object>} o.proposals  filtered proposals ({ token, personId, answers, fieldSignatures?, reply? })
 * @param {(personId:string)=>Record<string,unknown>} o.currentFields  stored values NOW, for the undo record
 * @param {(token:string, field:string, value:unknown)=>string} o.fieldSignature  signature fallback
 * @param {(signature:string, meta:object)=>boolean} o.claim  ledger claim; false = already applied/undone
 * @param {(signature:string)=>void} o.release  hand a claim back when the write fails
 * @param {(o:{token:string, personId:string, answers:object, replyHandle:string})=>Promise<{ok:boolean}>} o.apply
 *   the real write seam (applyInfoAnswer) — which is also what triggers the acknowledgement
 * @param {(event:object)=>void} [o.onDiag]  NON-PII counts/field-names sink
 * @returns {Promise<{remaining:Array<object>, applied:number}>}
 */
async function autoApplyProposals({
  proposals,
  currentFields,
  fieldSignature,
  claim,
  release,
  apply,
  confirm,
  onDiag,
} = {}) {
  const diag = typeof onDiag === 'function' ? onDiag : () => {};
  const list = Array.isArray(proposals) ? proposals : [];
  const remaining = [];
  let applied = 0;

  for (const proposal of list) {
    const token = proposal && typeof proposal.token === 'string' ? proposal.token : '';
    const personId = proposal && typeof proposal.personId === 'string' ? proposal.personId : '';
    if (!token || !personId) {
      diag({ event: 'skipped', reason: 'no-token' });
      remaining.push(proposal); // token-less → unchanged: review, then a manual accept
      continue;
    }

    // What is stored RIGHT NOW. Captured before the write because this is the only chance: the apply
    // overwrites the value in place, so if we don't record it here the undo has nothing to restore.
    let current = {};
    try {
      current = (typeof currentFields === 'function' && currentFields(personId)) || {};
    } catch {
      current = {};
    }

    // Split off anything the auto-path guard won't write unattended. Deferred fields are NOT claimed —
    // they stay eligible for a manual accept, and for a later pass if a better answer arrives.
    const { auto, deferred } = partitionAutoApplicable((proposal && proposal.answers) || {});

    // AI FINAL-CONFIRMATION gate (automatic path only). For the fuzzy prose fields, an independent
    // model pass must sign off BEFORE we write + thank; a field it doesn't confirm is moved to manual
    // review, exactly like a deferred one — nothing is lost, it just never happens silently. Runs only
    // when a `confirm` seam is supplied (so existing callers/tests without one are unchanged); when the
    // model can't be reached the seam itself returns false, so an unconfirmable value defers.
    const replyText = (proposal && proposal.reply && proposal.reply.text) || '';
    const unconfirmed = [];
    const confirmedAuto = [];
    for (const field of auto) {
      if (typeof confirm === 'function' && CONFIRM_FIELDS.has(field)) {
        let ok = false;
        try {
          ok = Boolean(await confirm(field, proposal.answers[field], replyText));
        } catch {
          ok = false;
        }
        if (!ok) {
          unconfirmed.push(field);
          continue;
        }
      }
      confirmedAuto.push(field);
    }

    // Everything the auto-path won't write unattended — plausibility-deferred OR AI-unconfirmed — goes
    // to review as ONE partial proposal (merged so a person never gets two review rows for one reply).
    const toReview = [...deferred, ...unconfirmed];
    if (toReview.length) {
      diag({ event: 'deferred', fields: deferred, unconfirmed });
      remaining.push(reduceProposalToFields(proposal, toReview));
    }

    const signatures = (proposal && proposal.fieldSignatures) || {};
    const answers = {};
    const claimed = [];
    for (const field of confirmedAuto) {
      const value = proposal.answers[field];
      const signature = signatures[field] || fieldSignature(token, field, value);
      if (!claim(signature, { token, field, personId, prior: current[field] })) continue;
      answers[field] = value;
      claimed.push(signature);
    }

    if (!claimed.length) {
      // Either every field was written on an earlier pass / deliberately undone, or everything here was
      // deferred/unconfirmed to review just above. Nothing to write, and nothing more to surface.
      diag({ event: 'skipped', reason: toReview.length ? 'all-deferred' : 'already-applied' });
      continue;
    }

    let res = null;
    try {
      res = await apply({ token, personId, answers, replyHandle: (proposal.reply && proposal.reply.handle) || '' });
    } catch (err) {
      res = { ok: false, error: err && err.message ? err.message : String(err) };
    }

    if (!res || res.ok !== true) {
      // Hand every claim back so the answer is retryable, and leave the proposal for a manual accept —
      // a bridge that wasn't ready shouldn't cost the user the answer.
      for (const signature of claimed) release(signature);
      diag({ event: 'failed', fields: Object.keys(answers), error: (res && res.error) || 'unknown' });
      remaining.push(proposal);
      continue;
    }

    applied += 1;
    diag({ event: 'applied', fields: Object.keys(answers) });
  }

  return { remaining, applied };
}

module.exports = { autoApplyProposals, isAutoApplicableAddress, partitionAutoApplicable, CONFIRM_FIELDS };
