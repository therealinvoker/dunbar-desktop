// Pure decision logic for the desktop "Suggested updates" review flow (WS-F, Option A).
//
// The sweep (main `info-textback-sweep` + `info-vcard-sweep`) yields proposals — a friend + the
// field(s) they shared (texted-back answer OR a shared vCard). This module owns the SIDE-EFFECT-FREE
// parts of surfacing them in the desktop chrome:
//   - PER-FIELD handled filtering (so an accepted/dismissed value never resurfaces) + de-duping,
//   - the field-/friend-aware COPY for the persistent review toast, and
//   - the show/hide DECISION (incl. the manual-dismiss latch so ✕ sticks for the same pending set).
//
// Handled signatures are STABLE PER FIELD (token + field + normalized value). Main computes them with
// the real `normalizeForGrounding` (lib/infoHandledSignature.js) and stamps each proposal's
// `fieldSignatures` map; this module reads those strings so a MERGED re-sweep (union of fields, a new
// `reply`, or a formatting-only re-extraction) can't change a field's signature and resurface it. When
// the map is absent (defensive; main always stamps it) it degrades to a trimmed/lowercased fallback.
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

  /** Degraded fallback serialization for a field value, used ONLY when a proposal arrives without its
   *  main-computed `fieldSignatures` map. Main normally stamps the stable (normalizeForGrounding)
   *  signature; this keeps de-dupe working (not resurfacing everything) if that map is ever missing. */
  function serializeAnswer(field, value) {
    if (field === 'birthday' && value && typeof value === 'object') {
      return `${value.month}/${value.day}${value.year != null ? `/${value.year}` : ''}`;
    }
    return String(value == null ? '' : value).trim().toLowerCase();
  }

  /**
   * The STABLE handled signature for ONE field of a proposal. Prefers the main-stamped
   * `proposal.fieldSignatures[field]` (token + field + normalizeForGrounding(value)); falls back to a
   * token+field+trimmed-value string only when that map is absent.
   */
  function fieldSignatureOf(proposal, field) {
    const map = proposal && proposal.fieldSignatures;
    if (map && typeof map === 'object' && typeof map[field] === 'string' && map[field]) return map[field];
    const token = String((proposal && proposal.token) || '');
    const value = proposal && proposal.answers ? proposal.answers[field] : null;
    return `${token}::${field}=${serializeAnswer(field, value)}`;
  }

  /** Every per-field handled signature carried by a proposal (one per field with a value). */
  function proposalHandledSignatures(proposal) {
    const fields = Array.isArray(proposal && proposal.fields) ? proposal.fields : [];
    return fields.map((f) => fieldSignatureOf(proposal, f));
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

  /**
   * The possessive form of a name ("Ethan Reid" → "Ethan Reid's"). A name already ending in an s takes
   * the bare apostrophe ("Marcus'"), which reads as intended rather than as a typo.
   */
  function possessive(name) {
    const who = String(name || '').trim();
    if (!who) return '';
    return /s$/i.test(who) ? `${who}’` : `${who}’s`;
  }

  /**
   * WHO shared this, when that isn't the person it's about: `{ personId, name }` for a third-party
   * share, else null. Set by the vCard sweep and absent everywhere else, so a text-back proposal (an
   * answer a friend sent about themselves) always reads as a self-share.
   */
  function sharerOf(proposal) {
    const sharer = proposal && proposal.sharedBy;
    const name = String((sharer && sharer.name) || '').trim();
    return name || '';
  }

  /**
   * The review sentence, split so the caller can style the leading name: `{ lead, rest }`, reading
   * "<lead><rest>".
   *
   * Two shapes, because a shared contact card is not always about the person who sent it:
   *   * SELF-SHARE — "Ethan Reid shared their email — review it."
   *   * THIRD-PARTY — "Ryan Reid shared Ethan Reid's email — review it."
   *
   * The second exists because the first was being shown for both. When Ryan forwarded his brother's
   * card, the row named the SUBJECT and said "their", so it read as though Ethan had sent his own
   * details. Naming both people is the only way the sentence stays true, and it matches what the row
   * already shows: the avatar is the subject's, because the subject's record is what gets written.
   */
  function sharedUpdateSentence(proposal) {
    const subject = displayName(proposal);
    const sharer = sharerOf(proposal);
    const phrase = fieldsPhrase(proposal);
    if (sharer && sharer !== subject) {
      return { lead: sharer, rest: ` shared ${possessive(subject)} ${phrase} — review it.` };
    }
    return { lead: subject, rest: ` shared their ${phrase} — review it.` };
  }

  /** Capitalize the first letter of a noun for a title ("address" → "Address"). */
  function capitalize(s) {
    const str = String(s || '');
    return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
  }

  /**
   * Filter proposals to only genuinely-unresolved FIELDS: drop any field whose handled signature is in
   * the dismissed/applied set (or already seen this pass), and drop a proposal entirely once no fields
   * remain. A proposal that keeps only SOME fields is returned as a reduced clone (only the surviving
   * field(s) + their answers/signatures), so a merged proposal with one handled + one new field shows
   * ONLY the new field. This is what makes an already accepted/dismissed value never resurface while a
   * genuinely new/corrected value still does.
   * @param {Array} proposals
   * @param {{ dismissed?: Set<string>|string[] }} [opts]
   */
  function pendingReviewProposals(proposals, opts) {
    const options = opts || {};
    const dismissed = options.dismissed instanceof Set ? options.dismissed : new Set(options.dismissed || []);
    const seen = new Set();
    const out = [];
    for (const p of Array.isArray(proposals) ? proposals : []) {
      if (!p) continue;
      const fields = Array.isArray(p.fields) ? p.fields : [];
      const surviving = [];
      for (const f of fields) {
        const sig = fieldSignatureOf(p, f);
        if (dismissed.has(sig) || seen.has(sig)) continue;
        seen.add(sig);
        surviving.push(f);
      }
      if (!surviving.length) continue;
      if (surviving.length === fields.length) {
        out.push(p);
        continue;
      }
      // Reduced clone: keep only the surviving field(s) so the row/toast reflect the new value(s) only.
      const answers = {};
      const fieldSignatures = {};
      for (const f of surviving) {
        if (p.answers && f in p.answers) answers[f] = p.answers[f];
        if (p.fieldSignatures && p.fieldSignatures[f]) fieldSignatures[f] = p.fieldSignatures[f];
      }
      out.push({ ...p, fields: surviving, answers, fieldSignatures });
    }
    return out;
  }

  /** A stable key for a SET of pending proposals (for the manual-dismiss latch): the sorted union of
   *  every surviving field's handled signature. Adding a NEW field/value changes the key (so a new
   *  suggestion re-raises a dismissed toast); resolving fields shrinks it. */
  function proposalsKey(proposals) {
    const sigs = [];
    for (const p of Array.isArray(proposals) ? proposals : []) {
      for (const s of proposalHandledSignatures(p)) sigs.push(s);
    }
    return sigs.sort().join('|');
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
    // Group by DISTINCT friend (personId) so several proposals for ONE friend still read as one friend
    // — the count + "N friends" copy must reflect people, not raw proposal rows.
    const byPerson = new Map();
    for (const p of list) {
      const id = String((p && p.personId) || displayName(p));
      if (!byPerson.has(id)) byPerson.set(id, []);
      byPerson.get(id).push(p);
    }
    const groups = [...byPerson.values()];
    if (groups.length === 1) {
      const group = groups[0];
      const name = displayName(group[0]);
      // Union the field nouns across this friend's proposals (address from one token, birthday another).
      const nouns = [];
      for (const p of group) for (const noun of fieldNouns(p)) if (!nouns.includes(noun)) nouns.push(noun);
      // A card someone else forwarded: name the sharer, and say the update is FOR the subject rather
      // than FROM them, so the toast can't imply they sent it themselves.
      const sharer = group.map(sharerOf).find((s) => s && s !== name) || '';
      if (sharer) {
        return {
          title: `Updated info for ${name}`,
          body: `${sharer} shared ${possessive(name)} ${joinList(nouns)}. Tap to review.`,
        };
      }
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
    const n = groups.length;
    return {
      title: `${n} suggested updates`,
      body: `${n} friends shared updated info. Tap to review.`,
    };
  }

  /**
   * The SINGLE distinct person a pending set points at, or null when it spans several people (or none).
   * Drives the review toast's tap target: for one friend, tapping the toast opens THEIR detail drawer
   * (the per-field "Suggested updates" surface) directly — matching the "…from <Name>. Tap to review"
   * copy; for several friends there's no single card to land on, so the caller opens the Assistant list
   * instead. Keyed on `personId` so several proposals for the SAME friend (address from one token,
   * birthday from another) still resolve to that one person.
   * @param {Array} pending  the already-filtered pending proposals (computeReviewToast().pending)
   * @returns {string|null}
   */
  function reviewToastTargetPersonId(pending) {
    const ids = new Set();
    for (const p of Array.isArray(pending) ? pending : []) {
      const id = p && p.personId ? String(p.personId) : '';
      if (id) ids.add(id);
    }
    return ids.size === 1 ? [...ids][0] : null;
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
    const pending = pendingReviewProposals(proposals, { dismissed: options.dismissed });
    if (!pending.length) {
      return { show: false, cleared: true, key: '', title: '', body: '', pending };
    }
    const key = proposalsKey(pending);
    const copy = reviewToastCopy(pending);
    const suppressed = Boolean(options.suppressedKey) && options.suppressedKey === key;
    return { show: !suppressed, cleared: false, key, title: copy.title, body: copy.body, pending };
  }

  /**
   * One line for the "updated friends" list: a friend who RESPONDED and had their details SAVED via the
   * review flow (an accepted suggested-update). Reads "Sam updated their address and birthday"; when no
   * fields are known it degrades to "Sam updated their details". `entry` is proposal-shaped (carries
   * `name`/`reply.handle` for displayName and `fields` for the phrase), so this reuses displayName +
   * fieldsPhrase — no values are ever shown, only which field(s) changed.
   */
  function updatedFriendLine(entry) {
    const name = displayName(entry);
    const phrase = fieldsPhrase(entry);
    return phrase ? `${name} updated their ${phrase}` : `${name} updated their details`;
  }

  /** "1 friend" / "N friends" — the count-aware summary for the "updated friends" link/aria-label. */
  function updatedFriendsSummary(entries) {
    const n = Array.isArray(entries) ? entries.length : 0;
    return `${n} ${n === 1 ? 'friend' : 'friends'}`;
  }

  /** A newest-first copy of the updated-friends entries (by their `at` timestamp; missing → oldest). */
  function sortUpdatedFriendsNewestFirst(entries) {
    return [...(Array.isArray(entries) ? entries : [])].sort(
      (a, b) => (Number(b && b.at) || 0) - (Number(a && a.at) || 0),
    );
  }

  /** The UTC day (YYYY-MM-DD) of a timestamp, or '' when absent — the coarse bucket for de-duping. */
  function dayBucket(at) {
    const ts = Number(at) || 0;
    if (!ts) return '';
    try {
      return new Date(ts).toISOString().slice(0, 10);
    } catch {
      return '';
    }
  }

  /**
   * A collision key for an updated-friend entry so the SAME accept arriving via BOTH the chrome review
   * row (optimistic record) AND the main→chrome `info-update-applied` broadcast doesn't double-count.
   * Keyed on the friend (personId, else the lowercased name), the SORTED field keys, and the day — so a
   * genuine re-update of the same field on a LATER day still counts as a fresh entry.
   */
  function updatedFriendKey(entry) {
    const who = String((entry && entry.personId) || (entry && entry.name) || '').trim().toLowerCase();
    const fields = Array.isArray(entry && entry.fields) ? [...entry.fields].map(String).sort() : [];
    return `${who}::${fields.join(',')}::${dayBucket(entry && entry.at)}`;
  }

  /**
   * Merge one freshly-applied entry into the stored list, de-duping by `updatedFriendKey`: any existing
   * entry with the same key is dropped and the new one is prepended (so the newest timestamp wins and
   * stays at the front). Returns a NEW array; never mutates the input.
   */
  function mergeUpdatedFriend(entries, entry) {
    const list = Array.isArray(entries) ? entries : [];
    if (!entry) return [...list];
    const key = updatedFriendKey(entry);
    return [entry, ...list.filter((e) => updatedFriendKey(e) !== key)];
  }

  return {
    INFO_FIELD_NOUN,
    serializeAnswer,
    fieldSignatureOf,
    proposalHandledSignatures,
    joinList,
    fieldNouns,
    fieldsPhrase,
    displayName,
    possessive,
    sharerOf,
    sharedUpdateSentence,
    capitalize,
    pendingReviewProposals,
    proposalsKey,
    reviewToastCopy,
    reviewToastTargetPersonId,
    computeReviewToast,
    updatedFriendLine,
    updatedFriendsSummary,
    sortUpdatedFriendsNewestFirst,
    updatedFriendKey,
    mergeUpdatedFriend,
  };
});
