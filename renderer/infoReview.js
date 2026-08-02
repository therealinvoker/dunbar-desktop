// Pure decision logic for the desktop "Suggested updates" review flow (WS-F, Option A).
//
// The sweep (main `info-textback-sweep` + `info-vcard-sweep`) yields proposals — a friend + the
// field(s) they shared (texted-back answer OR a shared vCard). This module owns the SIDE-EFFECT-FREE
// parts of surfacing them in the desktop chrome:
//   - a STABLE per-proposal signature (token + exact value[s]) so a handled value never resurfaces,
//   - filtering out already-handled proposals + de-duping,
//   - the field-/friend-aware COPY for the persistent review toast, and
//   - the show/hide DECISION (incl. the manual-dismiss latch so ✕ sticks for the same pending set).
//
// It is intentionally free of DOM/IPC so it can be unit-tested under `node --test`. renderer.js wires
// these results to `showToast` / the `#assistant-textback` list; this file decides WHAT to show.
//
// UMD shim: attaches to `window.DunbarInfoReview` in the Electron chrome (loaded via <script> before
// renderer.js) and to `module.exports` under Node for the tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DunbarInfoReview = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // Plain noun per requestable field (for the human sentence + toast copy).
  const INFO_FIELD_NOUN = {
    mailing_address: 'address',
    birthday: 'birthday',
    email: 'email',
    phone: 'phone number',
  };

  /** Serialize one answer value stably for the dedupe signature (birthday → "m/d[/y]"). */
  function serializeAnswer(field, value) {
    if (field === 'birthday' && value && typeof value === 'object') {
      return `${value.month}/${value.day}${value.year != null ? `/${value.year}` : ''}`;
    }
    return String(value == null ? '' : value).trim().toLowerCase();
  }

  /**
   * A stable signature keyed on the request token + the exact extracted value(s): a NEW value
   * resurfaces, the SAME dismissed/applied value does not. vCard proposals have no token → the token
   * segment is empty, which is fine (the value segment still disambiguates).
   */
  function proposalSignature(proposal) {
    const token = String((proposal && proposal.token) || '');
    const answers = (proposal && proposal.answers) || {};
    const parts = Object.keys(answers)
      .sort()
      .map((k) => `${k}=${serializeAnswer(k, answers[k])}`);
    return `${token}::${parts.join(';')}`;
  }

  /** Join a list into "a", "a and b", or "a, b and c". */
  function joinList(items) {
    const a = (items || []).filter(Boolean);
    if (a.length <= 1) return a[0] || '';
    if (a.length === 2) return `${a[0]} and ${a[1]}`;
    return `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
  }

  /** The field nouns present in a proposal (e.g. ["address", "birthday"]). */
  function fieldNouns(proposal) {
    const fields = Array.isArray(proposal && proposal.fields) ? proposal.fields : [];
    return fields.map((f) => INFO_FIELD_NOUN[f] || f).filter(Boolean);
  }

  /** The joined field phrase for the sentence/toast (e.g. "address and birthday"). */
  function fieldsPhrase(proposal) {
    return joinList(fieldNouns(proposal));
  }

  /**
   * The friend's display label. Prefer an enriched `name` (resolved from the desktop mirror), then the
   * reply handle the proposal carries, then a neutral fallback. Never leaks raw reply text.
   */
  function displayName(proposal) {
    const name = String((proposal && proposal.name) || '').trim();
    if (name) return name;
    const handle = String((proposal && proposal.reply && proposal.reply.handle) || '').trim();
    return handle || 'A friend';
  }

  /** Capitalize the first letter of a noun for a title ("address" → "Address"). */
  function capitalize(s) {
    const str = String(s || '');
    return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
  }

  /**
   * Drop falsy + already-handled proposals and de-dupe by signature, so the list + toast reflect only
   * genuinely-pending suggestions.
   * @param {Array} proposals
   * @param {{ dismissed?: Set<string>, signatureOf?: (p:any)=>string }} [opts]
   */
  function pendingReviewProposals(proposals, opts) {
    const options = opts || {};
    const signatureOf = typeof options.signatureOf === 'function' ? options.signatureOf : proposalSignature;
    const dismissed = options.dismissed instanceof Set ? options.dismissed : new Set(options.dismissed || []);
    const seen = new Set();
    const out = [];
    for (const p of Array.isArray(proposals) ? proposals : []) {
      if (!p) continue;
      const sig = signatureOf(p);
      if (dismissed.has(sig) || seen.has(sig)) continue;
      seen.add(sig);
      out.push(p);
    }
    return out;
  }

  /** A stable key for a SET of pending proposals (for the manual-dismiss latch). */
  function proposalsKey(proposals, signatureOf) {
    const sigOf = typeof signatureOf === 'function' ? signatureOf : proposalSignature;
    return (Array.isArray(proposals) ? proposals : [])
      .map(sigOf)
      .sort()
      .join('|');
  }

  /**
   * Field-/friend-aware copy for the aggregated persistent toast. ONE friend with ONE field reads as
   * "Address update from Sam"; one friend with several fields aggregates the fields; several friends
   * aggregate the count. Never stacks N toasts — one toast summarizes the pending set.
   * @param {Array} pending  already filtered/de-duped (one entry per friend proposal)
   * @returns {{ title: string, body: string }}
   */
  function reviewToastCopy(pending) {
    const list = Array.isArray(pending) ? pending : [];
    if (list.length === 1) {
      const p = list[0];
      const name = displayName(p);
      const nouns = fieldNouns(p);
      if (nouns.length === 1) {
        return {
          title: `${capitalize(nouns[0])} update from ${name}`,
          body: 'Tap to review and save it to Dunbar.',
        };
      }
      return {
        title: `Updated info from ${name}`,
        body: `${name} shared their ${joinList(nouns)}. Tap to review.`,
      };
    }
    const n = list.length;
    return {
      title: `${n} suggested updates`,
      body: `${n} friends shared updated info. Tap to review.`,
    };
  }

  /**
   * The full show/hide DECISION for the review toast, given the raw sweep proposals, the handled-set,
   * and the latch key of a set the user manually dismissed.
   *
   * @param {Array} proposals
   * @param {{ dismissed?: Set<string>|string[], suppressedKey?: string, signatureOf?: (p:any)=>string }} [opts]
   * @returns {{ show: boolean, cleared: boolean, key: string, title: string, body: string, pending: Array }}
   *   `cleared:true` means nothing is pending (caller hides the list + dismisses the toast). `show:false`
   *   with `cleared:false` means the pending set was manually dismissed (keep the list, no toast).
   */
  function computeReviewToast(proposals, opts) {
    const options = opts || {};
    const signatureOf = typeof options.signatureOf === 'function' ? options.signatureOf : proposalSignature;
    const pending = pendingReviewProposals(proposals, { dismissed: options.dismissed, signatureOf });
    if (!pending.length) {
      return { show: false, cleared: true, key: '', title: '', body: '', pending };
    }
    const key = proposalsKey(pending, signatureOf);
    const copy = reviewToastCopy(pending);
    const suppressed = Boolean(options.suppressedKey) && options.suppressedKey === key;
    return { show: !suppressed, cleared: false, key, title: copy.title, body: copy.body, pending };
  }

  return {
    INFO_FIELD_NOUN,
    serializeAnswer,
    proposalSignature,
    joinList,
    fieldNouns,
    fieldsPhrase,
    displayName,
    capitalize,
    pendingReviewProposals,
    proposalsKey,
    reviewToastCopy,
    computeReviewToast,
  };
});
