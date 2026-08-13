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

    const signatures = (proposal && proposal.fieldSignatures) || {};
    const answers = {};
    const claimed = [];
    for (const field of Object.keys((proposal && proposal.answers) || {})) {
      const value = proposal.answers[field];
      const signature = signatures[field] || fieldSignature(token, field, value);
      if (!claim(signature, { token, field, personId, prior: current[field] })) continue;
      answers[field] = value;
      claimed.push(signature);
    }

    if (!claimed.length) {
      // Every field was written on an earlier pass, or deliberately undone. Nothing to write — and
      // nothing to review either, so this must NOT go back on the review surface.
      diag({ event: 'skipped', reason: 'already-applied' });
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

module.exports = { autoApplyProposals };
