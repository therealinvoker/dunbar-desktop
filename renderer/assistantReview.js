// Pure decision logic for the desktop Assistant "Review what Dunbar found" list.
//
// Every review row offers exactly two options — Accept and Reject — and each one applies (or
// suppresses) just that row, immediately. When a row's write succeeds the job snapshot keeps the
// contact (its findings now carry an `applyResult` / were `autoApplied`). This module owns the
// SIDE-EFFECT-FREE decisions the renderer needs so a resolved row/card can "melt away" and the repaint
// path can't resurrect it:
//   - is ONE finding already applied/handled?
//   - does a contact still have ANYTHING left to apply (→ keep its card)?
//   - is a contact FULLY applied (→ melt it out + drop it from the rebuilt list)?
//   - the review LIST membership = only contacts with something still to review.
//   - which of a contact's findings are the SAME recommendation (→ one row, one accept, one reject).
//   - whose card a contact's HEADER opens, if anyone's (→ the friend-detail drawer).
//   - WHO a row's Accept writes to (the matched person, or the person the FIRST accept creates).
//   - WHAT a row's Accept writes, for the rows whose label describes only the evidence.
//   - whether a family row's (editable) relative NAME is usable, and whether it overrides the model's.
//   - did a row's write actually resolve (→ melt it) or fail (→ leave it for another try)?
//
// A contact is "fully applied" when it has at least one finding and NONE of its findings are still
// pending (each carries an `applyResult` or was `autoApplied`). A contact with a still-pending finding
// stays visible (partial applies keep the card so the remaining findings can be reviewed).
//
// It is intentionally free of DOM/IPC so it can be unit-tested under `node --test`; renderer.js reads
// these to filter `renderAssistantReview`'s list and to decide whether a just-applied card melts.
//
// UMD shim: attaches to `window.DunbarAssistantReview` in the Electron chrome (loaded via <script>
// before renderer.js) and to `module.exports` under Node for the tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DunbarAssistantReview = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // How long the card-melt animation runs before the melted card is dropped + the list repaints. Kept
  // just above the longest CSS transition (.assistant-contact--melting height/margin/padding = 220ms in
  // styles.css) so the collapse finishes before removal. Under prefers-reduced-motion the renderer skips
  // the wait entirely (the class's transition is disabled).
  const CARD_MELT_MS = 260;

  /** PURE: is this finding already applied or auto-applied (i.e. nothing left to do on it)? Mirrors the
   *  card builder's `applied = finding.applyResult || finding.autoApplied`. */
  function isFindingApplied(finding) {
    return Boolean(finding && (finding.applyResult || finding.autoApplied));
  }

  /** PURE: does the contact still have at least one finding left to apply (not yet applied/handled)?
   *  A contact with no findings has nothing to review, so this is false for it. */
  function contactHasPendingFindings(contact) {
    const findings = contact && Array.isArray(contact.findings) ? contact.findings : [];
    return findings.some((f) => !isFindingApplied(f));
  }

  /** PURE: is the contact FULLY applied — it HAD findings and every one is now applied/handled? These
   *  cards melt away and must be excluded from the rebuilt review list. */
  function isContactFullyApplied(contact) {
    const findings = contact && Array.isArray(contact.findings) ? contact.findings : [];
    return findings.length > 0 && !contactHasPendingFindings(contact);
  }

  /**
   * PURE: the contacts to SHOW in the review list, carrying ONLY the rows still to review.
   *
   * A review queue is outstanding work, so an already-applied finding is not a row — it is a record of
   * one. Dropping the whole contact was never enough: a card in MIXED state (Grace Carter's "Rufus ·
   * child" applied beside a pending row) kept rendering the applied one as a "✓ Applied" line the
   * reviewer can't act on. So the findings are filtered too, and a contact left with none drops out
   * with the fully-applied ones — which is also what keeps a card whose only rows were dropped
   * elsewhere (a placeholder refused at staging) from rendering as an empty card.
   *
   * This governs a FRESH render only. The melt-on-apply animation runs on the mounted row and holds a
   * latch against repaints while it plays, so a row applied in THIS session still fades and collapses;
   * it is simply not rebuilt afterwards.
   *
   * Never mutates the input; preserves order.
   */
  function selectReviewContacts(contacts) {
    const out = [];
    for (const c of Array.isArray(contacts) ? contacts : []) {
      if (!contactHasPendingFindings(c)) continue;
      out.push({ ...c, findings: c.findings.filter((f) => !isFindingApplied(f)) });
    }
    return out;
  }

  /** PURE: the key that says "these findings are the SAME recommendation". Main stamps every staged
   *  finding with the authoritative rejection signature it computed (lib/assistantRejections — one
   *  signature per distinct recommendation as the reviewer sees it), so we group by that rather than
   *  re-deriving the rule here. Findings from an older payload with no stamp fall back to their own id
   *  (i.e. no grouping). Applied-ness is part of the key so a handled finding is never folded into a
   *  pending one — that would hide a row the reviewer still has to act on. */
  function findingGroupKey(finding) {
    const signature = finding && finding.rejection && finding.rejection.signature;
    const identity = signature || (finding && finding.id) || '';
    return `${isFindingApplied(finding) ? 'handled' : 'open'}|${identity}`;
  }

  /** PURE: collapse a contact's findings into one entry per RECOMMENDATION, preserving first-seen
   *  order. A contact routinely carries two findings that render identically (e.g. two "Date mentioned
   *  · December 11" rows differing only in the model's hidden `person` word and which message they came
   *  from): they assert the same thing, they write the same thing, and they share one rejection
   *  signature — so the list shows them once. Each group keeps ALL its finding ids so accepting the row
   *  applies every member (leaving none stranded as "still pending"), plus `extras` = how many further
   *  source messages it stands for, so the card can say so rather than silently dropping evidence.
   *  @returns {Array<{ key:string, finding:object, findings:object[], ids:string[], extras:number }>} */
  function groupFindings(findings) {
    const groups = [];
    const byKey = new Map();
    for (const finding of Array.isArray(findings) ? findings : []) {
      if (!finding) continue;
      const key = findingGroupKey(finding);
      let group = byKey.get(key);
      if (!group) {
        group = { key, finding, findings: [], ids: [], extras: 0 };
        byKey.set(key, group);
        groups.push(group);
      }
      group.findings.push(finding);
      if (finding.id != null) group.ids.push(finding.id);
      group.extras = group.findings.length - 1;
    }
    return groups;
  }

  /** PURE: the "· and 1 more message" tail for a grouped row's source line ('' when there's nothing
   *  extra to disclose). */
  function describeExtraSources(extras) {
    const n = Number(extras) || 0;
    if (n <= 0) return '';
    return n === 1 ? 'and 1 more message' : `and ${n} more messages`;
  }

  // ── the card header: whose card does it open? ──────────────────────────────────────────────────
  /** The reserved synthetic id the job stamps on an OWNER card when the user has not designated their
   *  own contact (lib/assistantJob SELF_PROFILE_PERSON_ID / dunbar-app SELF_COLUMN_KEY). No `people`
   *  row stands behind it, so a drawer opened on it lands on "Person not found." */
  const SELF_SENTINEL_PERSON_ID = 'you';

  /**
   * PURE: the person a review card's HEADER opens, or null when the header is inert.
   *
   * A card is only a door to a person when there IS one. An unmatched contact ("New person — Accept
   * will create") has nothing to open until its first Accept creates the person, and an owner card
   * whose user never designated their own contact carries the display-only sentinel above rather than
   * a real row. A DESIGNATED owner does open: the app's own "You" circle column already routes that
   * id through `/person/[id]`, and the drawer renders the ordinary card — /profile is the settings
   * editor, a different screen answering a different question.
   */
  function reviewHeaderPersonId(contact) {
    const personId = String((contact && contact.personId) || '').trim();
    if (!personId || personId === SELF_SENTINEL_PERSON_ID) return null;
    return personId;
  }

  // ── the editable relative NAME on a family row ─────────────────────────────────────────────────
  /**
   * PURE: is this a word that can never be a person's name — a kinship/role word or a pronoun?
   * `words` is the guard's own vocabulary (KINSHIP_ROLE_STOP ∪ PRONOUN_STOP), handed to the renderer
   * over the preload bridge as `window.dunbar.assistantPlaceholderNames` because the sandboxed page
   * can't require lib/. Matching (trim, lowercase, tolerate a leading determiner, fold "mother in
   * law" onto "mother-in-law") mirrors assistantGuards.isPlaceholderName exactly;
   * assistantReview.test.js walks the whole vocabulary through both implementations so they can't
   * drift.
   */
  function isPlaceholderName(name, words) {
    const set = words instanceof Set ? words : new Set(Array.isArray(words) ? words : []);
    const n = String(name == null ? '' : name).trim().toLowerCase();
    if (!n) return false;
    const normalized = n
      .replace(/[\u2010-\u2015]/g, '-')
      .replace(/\s*-\s*/g, '-')
      .replace(/([a-z])\s+in[\s-]+law\b/g, '$1-in-law')
      .replace(/^(?:my|our|your|the|a)\s+/, '');
    return set.has(n) || set.has(normalized);
  }

  /**
   * PURE: did the reviewer CORRECT this suggestion before accepting it, rather than take it as
   * offered? True when the accept payload carries any name or relationship override — the planner has
   * already decided that "override" means "actually different from the model's", so an untouched row
   * answers false.
   *
   * WHY THE CALLER CARES. Accepting writes the corrected version but changes nothing about
   * EXTRACTION. The next full scan reads the same message, the model produces the same
   * "kiddo · child", staging starts from an empty list (a scan discards the previous run's applied
   * records) and never consults the relationship now sitting on the contact's card. So the
   * corrected-away suggestion comes back — and for a placeholder name it comes back unacceptable,
   * asking for a name the reviewer already supplied. An edited accept is therefore TWO facts, and this
   * predicate is what tells the caller the second one applies: the suggestion AS PHRASED was wrong.
   *
   * A LINK is deliberately NOT its own signal here, and reads through the name override instead.
   * Picking a person the model named DIFFERENTLY ("kiddo · child" → the friend Rufus) is the same
   * defect class as retyping the name: the phrasing was wrong and will recur, so it earns a
   * rejection — and it gets one, because the planner records the picked person's name as an override.
   * Picking a person the model named CORRECTLY ("Sewari · girlfriend" → the friend Sewari) corrected
   * nothing; it enriched a right answer into a link. Suppressing that would be recording a rejection
   * for a suggestion that was true, and the next scan already suppresses it as something the card
   * now knows (suppressKnownFindings).
   */
  function acceptCorrectedSuggestion(payload) {
    const c = payload && Array.isArray(payload.contacts) ? payload.contacts[0] : null;
    if (!c) return false;
    const any = (m) => Boolean(m && typeof m === 'object' && Object.keys(m).length > 0);
    return any(c.nameOverrides) || any(c.relationshipOverrides);
  }

  /**
   * PURE: the state of a family row's editable name, from whatever is currently in the field.
   *
   * `blocked` is why the row can't be accepted yet: 'empty' (nothing typed — the normal state of a
   * `namePlaceholder` row, whose field starts blank because the model's "kiddo" is not a name and must
   * not be offered as a default) or 'placeholder' (what was typed is itself a role word, so accepting
   * would record a relative called "mom"). `changed` drives whether an override is sent at all — the
   * untouched model name is written the way it always was, exactly as the relationship dropdown does.
   *
   * @param {{name?:string}} finding
   * @param {string|null} typed  the field's current value
   * @param {string[]|Set<string>} words  the placeholder vocabulary
   * @returns {{ name:string, model:string, valid:boolean, changed:boolean,
   *             blocked:'empty'|'placeholder'|null }}
   */
  function resolveFindingName(finding, typed, words) {
    const model = String((finding && finding.name) || '').trim();
    const name = String(typed == null ? '' : typed).trim();
    if (!name) return { name: '', model, valid: false, changed: false, blocked: 'empty' };
    const changed = name !== model;
    if (isPlaceholderName(name, words)) return { name, model, valid: false, changed, blocked: 'placeholder' };
    return { name, model, valid: true, changed, blocked: null };
  }

  /**
   * PURE: WHO a family row's relative is — the one question the row's name field used to answer
   * alone. It now has two possible answers, and this folds them into the single state the note, the
   * Accept button and the planner all read:
   *
   *   • LINKED   — the reviewer picked an EXISTING person from the friend picker. The relative's
   *     identity is that person record, so the row is valid regardless of what the field says, and
   *     accepting writes a reciprocal LINK rather than a free-text row.
   *   • TYPED    — no pick; the field's text decides, exactly as before ({@link resolveFindingName}).
   *
   * A link is exempt from the placeholder-name refusal on purpose: that vocabulary exists to stop
   * "kiddo" being recorded as a relative, and a row in `people` is not a role word — a friend
   * genuinely stored as "Mom" is a person. The ONE thing a link can still be blocked on is pointing
   * at the contact THEMSELVES, which repository.linkRelationship refuses outright.
   *
   * @param {object} finding
   * @param {{ typed?:string|null, link?:{personId?:string,name?:string}|null,
   *           words?:string[]|Set<string>, contactPersonId?:string|null }} [opts]
   * @returns {{ name:string, model:string, valid:boolean, changed:boolean, linked:boolean,
   *             personId:string|null, blocked:'empty'|'placeholder'|'self'|null }}
   */
  function resolveRelativeIdentity(finding, {
    typed = null, link = null, words = [], contactPersonId = null,
  } = {}) {
    const personId = link && link.personId ? String(link.personId) : '';
    if (!personId) {
      return { ...resolveFindingName(finding, typed, words), linked: false, personId: null };
    }
    const model = String((finding && finding.name) || '').trim();
    const name = String((link && link.name) || '').trim();
    const base = { name, model, changed: name !== model, linked: true, personId };
    if (contactPersonId && personId === String(contactPersonId)) {
      return { ...base, valid: false, blocked: 'self' };
    }
    return { ...base, valid: true, blocked: null };
  }

  /**
   * PURE: the friend a family row should open with ALREADY PICKED in its picker, or null to open as a
   * plain name field. Staging resolves two kinds of answer (see assistantJob.resolveFindingSubject)
   * and both are pre-selected here, for the same reason: a link is a two-sided write, and the row that
   * is about to make one should say so before it is accepted rather than after.
   *
   *   • `subjectPersonId` — the sign-off case. The subject IS the contact whose thread produced the
   *     finding, so accepting links with or without the card (planApply falls back to it). Showing the
   *     pick keeps the card honest about the write it is queuing.
   *   • `nameMatchPersonId` — the name matched exactly one visible person. Nothing links this one
   *     unattended; the pre-selection IS the whole mechanism, and typing over it retracts the offer.
   *
   * @param {object} finding
   * @returns {{personId:string, name:string}|null}
   */
  function suggestedRelativeLink(finding) {
    if (!finding || finding.kind !== 'family') return null;
    const personId = String(finding.subjectPersonId || finding.nameMatchPersonId || '').trim();
    if (!personId) return null;
    const name = String(
      (finding.subjectPersonId ? finding.subjectPersonName : finding.nameMatchPersonName) || finding.name || '',
    ).trim();
    if (!name) return null;
    return { personId, name };
  }

  /** Days in each month, indexed 1-12. February is the LONG one deliberately — see below. */
  const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  /** The earliest year a person on this list could plausibly have been born in. */
  const MIN_BIRTH_YEAR = 1900;

  /**
   * PURE: the state of a family row's OPTIONAL birthday fields, from whatever is currently in them.
   *
   * A family finding already writes a `birthday_month/day/year` triple, but until now nothing could
   * SUPPLY one from the review row — the model only fills it when a message happened to state the
   * relative's birthday, which is rare. This is what lets a family recommendation be COMPLETED rather
   * than merely corrected.
   *
   * OPTIONAL is the load-bearing word, and it is why 'empty' is a distinct state from 'invalid': an
   * untouched row is `{ valid:true, birthday:null }` and Accept stays enabled, writing the relationship
   * with no birthday exactly as it always did. Only a PARTIALLY or wrongly filled row is invalid, and
   * only then does it block — silently discarding a half-typed date would be worse than saying so.
   *
   * A YEAR is optional even when a month and day are given (the same shape `addRelationship` takes:
   * `{ month, day, year: null }`), because "March 2nd, year unknown" is the common case for a
   * relative. Feb 29 is accepted with no year — a leap-day birthday is real, and there is no year to
   * validate it against — and validated properly when a year makes it decidable.
   *
   * @param {{month?:string|number|null, day?:string|number|null, year?:string|number|null}} fields
   * @returns {{ birthday:{month:number,day:number,year:number|null}|null, valid:boolean,
   *             blocked:'partial'|'range'|'day'|'year'|null }}
   */
  function resolveFindingBirthday(fields) {
    const f = fields || {};
    const raw = (v) => String(v == null ? '' : v).trim();
    const monthText = raw(f.month);
    const dayText = raw(f.day);
    const yearText = raw(f.year);

    if (!monthText && !dayText && !yearText) return { birthday: null, valid: true, blocked: null };
    // A year on its own is not a birthday, and neither is half a date.
    if (!monthText || !dayText) return { birthday: null, valid: false, blocked: 'partial' };

    const month = Number(monthText);
    const day = Number(dayText);
    if (!Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12 || day < 1) {
      return { birthday: null, valid: false, blocked: 'range' };
    }

    let year = null;
    if (yearText) {
      const parsed = Number(yearText);
      const thisYear = new Date().getFullYear();
      if (!Number.isInteger(parsed) || parsed < MIN_BIRTH_YEAR || parsed > thisYear) {
        return { birthday: null, valid: false, blocked: 'year' };
      }
      year = parsed;
    }

    // Feb 29 with no year is legal: the relative genuinely has a leap-day birthday and there is
    // nothing to check it against. With a year, the actual calendar decides.
    const leap = year != null && (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0));
    const maxDay = month === 2 && year != null && !leap ? 28 : DAYS_IN_MONTH[month];
    if (day > maxDay) return { birthday: null, valid: false, blocked: 'day' };

    return { birthday: { month, day, year }, valid: true, blocked: null };
  }

  /** Month names for {@link formatBirthday}, indexed 1-12. */
  const MONTH_NAMES = ['', 'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

  /**
   * PURE: a canonical "Mon D" birthday string back into `{ month, day }`, so a family finding that DOES
   * carry a date can seed the row's fields rather than showing them blank next to it.
   */
  function parseBirthdayText(text) {
    const m = /^\s*([A-Za-z]+)\s+(\d{1,2})\s*$/.exec(String(text == null ? '' : text));
    if (!m) return null;
    const month = MONTH_NAMES.findIndex((n) => n.toLowerCase() === m[1].toLowerCase());
    const day = Number(m[2]);
    if (month < 1 || !Number.isInteger(day) || day < 1 || day > DAYS_IN_MONTH[month]) return null;
    return { month, day };
  }

  /** PURE: a resolved birthday as "March 2" / "March 2, 1988". */
  function formatBirthday(birthday) {
    if (!birthday) return '';
    const base = `${MONTH_NAMES[birthday.month] || birthday.month} ${birthday.day}`;
    return birthday.year ? `${base}, ${birthday.year}` : base;
  }

  /** PURE: why a family row's birthday fields are blocking Accept, phrased for the reviewer. */
  function describeBirthdayPrompt(birthday) {
    switch (birthday && birthday.blocked) {
      case 'partial': return 'Enter both a month and a day, or clear the birthday';
      case 'range': return 'Enter a month 1–12 and a day';
      case 'day': return 'That day doesn’t exist in that month';
      case 'year': return `Enter a year between ${MIN_BIRTH_YEAR} and ${new Date().getFullYear()}`;
      default: return '';
    }
  }

  /**
   * PURE: what accepting this row WRITES, as a verb clause — for the rows whose own label doesn't
   * already say it. '' means the label is self-explanatory, or that there is nothing to write yet.
   *
   * An unconfirmed birthday reads "Date mentioned · December 30" (the message merely referenced a
   * date; nothing in it says "birthday"), but accepting it writes that date onto the person's birthday
   * field exactly as a confirmed one does — planApply's `f.kind === 'birthday'` branch never consults
   * `birthdayConfirmed`. A confirmed birthday already reads "<Name>'s birthday · Mon D" and says
   * nothing new by repeating itself.
   *
   * A family row states the name and relationship but not where they land: the write adds a FAMILY
   * ENTRY on this contact's own card (repository.addRelationship — a free-text relationship row), it
   * does not create a separate contact for the relative. "saves Alex as their sister" says that
   * without over-claiming. It reads off the LIVE name and relationship, so it tracks the field and the
   * dropdown as they're edited.
   *
   * Returned WITHOUT the "Accept" subject so the one clause serves both consumers: the card prefixes
   * it ("Accept sets this as their birthday") and the Accept button's aria-label appends it to the
   * finding description ("Accept Date mentioned · December 30 — sets this as their birthday").
   *
   * @param {{kind?:string, birthdayConfirmed?:boolean, relationship?:string}} finding
   * @param {{owner?:boolean, name?:string|null, relationship?:string|null}} [opts]
   *        `owner` — the card is the account holder's own ("your", not "their").
   * @returns {string}
   */
  function describeWriteConsequence(finding, {
    owner = false, name = null, relationship = null, birthday = null, replace = false, linked = false,
    linkLabel = null,
  } = {}) {
    if (!finding) return '';
    // A birthday the person ALREADY has (a different one) can only be written by overwriting it, and
    // the reviewer has opted in. Naming both dates is the point: this is the one row on the list that
    // destroys something.
    if (finding.kind === 'birthday' && replace && finding.existingBirthday) {
      const from = formatBirthday(finding.existingBirthday);
      const whose = owner ? 'your' : 'their';
      return `replaces ${whose} birthday — ${from} becomes ${finding.date}`;
    }
    if (finding.kind === 'family') {
      const who = String(name == null ? '' : name).trim();
      const rel = String(relationship == null ? (finding.relationship || '') : relationship)
        .trim().toLowerCase();
      if (!who || !rel) return '';
      // A LINK is a two-sided write and must say so: the reviewer is not just labelling this card,
      // they are also putting the inverse relationship on the other person's card. A birthday has no
      // place in it — the linked relative has a card of their own to carry one. The label named here
      // is the one a link is STORED as (see relationshipEquivalence.appRelationshipLabel), which is
      // not always the word in the dropdown: "wife" is filed under Partner/Spouse, because that is
      // the vocabulary the reciprocal row is derived from.
      if (linked) {
        if (!linkLabel) return `can’t link a ${rel} — save ${who} as a name instead`;
        return owner
          ? `links ${who} as your ${linkLabel}, and adds you to their card`
          : `links ${who} as their ${linkLabel}, and adds this contact to ${who}’s card`;
      }
      const clause = owner ? `saves ${who} as your ${rel}` : `saves ${who} as their ${rel}`;
      const bd = birthday && birthday.birthday;
      return bd ? `${clause}, born ${formatBirthday(bd)}` : clause;
    }
    if (finding.kind !== 'birthday' || finding.birthdayConfirmed) return '';
    return owner ? 'sets this as your birthday' : 'sets this as their birthday';
  }

  /**
   * PURE: the label of the "replace" tick-box on a birthday row the person already has a DIFFERENT
   * date for, or '' when the row has nothing to replace.
   *
   * Only ever offered for a real conflict. A finding whose date the person already has is suppressed
   * upstream (lib/assistantJob.suppressKnownFindings) — there is nothing to replace it WITH — and a
   * person with no birthday takes the ordinary fill-empty write.
   */
  function describeReplaceLabel(finding) {
    const existing = finding && finding.kind === 'birthday' ? finding.existingBirthday : null;
    return existing ? `Replace ${formatBirthday(existing)}` : '';
  }

  /**
   * PURE: the instruction shown while a birthday row is blocked on the replace decision. Accepting
   * without ticking would spend a write the fill-empty-only path is certain to refuse ("skipped —
   * already set"), which is correct and reads as a bug; saying so up front is the honest version.
   */
  function describeReplacePrompt(finding) {
    const existing = finding && finding.existingBirthday;
    if (!existing) return '';
    return `Dunbar already has ${formatBirthday(existing)} — tick Replace to overwrite it`;
  }

  /** PURE: the instruction shown INSTEAD of the consequence while a family row has no usable name.
   *  A row blocked on a SELF link says so instead — the reviewer supplied an identity, it just can't
   *  be this one. */
  function describeNamePrompt(finding, relationship, name) {
    if (name && name.blocked === 'self') return 'Someone can’t be their own relative — pick a different friend';
    const rel = String(relationship == null ? ((finding && finding.relationship) || '') : relationship)
      .trim().toLowerCase();
    return rel ? `Enter the ${rel}’s name to accept` : 'Enter a name to accept';
  }

  /**
   * PURE: the ONE line a row shows under its primary text — never two. A row that can't be accepted
   * shows WHY (and Accept is disabled); otherwise it shows what Accept will write, or nothing when the
   * row's own label already says it. `clause` is the bare verb phrase for the Accept button's
   * aria-label, so the button and the visible line can never disagree.
   *
   * @param {object} finding
   * @param {{ owner?:boolean, name?:object|null, relationship?:string|null }} [opts]
   *        `name` — the resolveFindingName state, or null for a row with no editable name.
   * @returns {{ text:string, clause:string, blocked:boolean }}
   */
  function describeRowNote(finding, {
    owner = false, name = null, relationship = null, birthday = null, replace = false, linkLabel = null,
  } = {}) {
    // The name is asked for FIRST: it is the row's required field, and a row that has neither yet
    // should be told what it must supply before what it may.
    if (name && !name.valid) {
      return { text: describeNamePrompt(finding, relationship, name), clause: '', blocked: true };
    }
    // A relationship outside the app's linkable vocabulary (an in-law) has no reciprocal row to
    // write, so the link is refused here rather than downgraded to something the reviewer didn't ask
    // for. Clearing the pick and typing the name is the way through.
    if (name && name.linked && !linkLabel) {
      return {
        text: `Dunbar can’t link an ${String(relationship || '').trim().toLowerCase() || 'unknown relationship'}`
          + ' — clear the friend and type the name instead',
        clause: '',
        blocked: true,
      };
    }
    if (birthday && !birthday.valid) {
      return { text: describeBirthdayPrompt(birthday), clause: '', blocked: true };
    }
    // Overwriting is never the default, so an untouched conflicting row is blocked rather than
    // silently accepted into a no-op write.
    if (finding && finding.kind === 'birthday' && finding.existingBirthday && !replace) {
      return { text: describeReplacePrompt(finding), clause: '', blocked: true };
    }
    const clause = describeWriteConsequence(finding, {
      owner,
      name: name ? name.name : null,
      relationship,
      birthday,
      replace,
      linked: Boolean(name && name.linked),
      linkLabel,
    });
    return { text: clause ? `Accept ${clause}` : '', clause, blocked: false };
  }

  // ── per-row accept: who does this write go to? ─────────────────────────────────────────────────
  /**
   * The mutable WRITE TARGET for one contact card, created once per card and shared by every row on
   * it. This is the whole answer to "an unmatched contact has no person yet, so the FIRST Accept has
   * to create one and every later Accept must reuse it": the target starts with whatever the snapshot
   * resolved (`personId` for a matched contact, null for an unmatched one) and is `adopt()`ed exactly
   * once, with the id the create returned. `adopt` is a no-op when a person is already known, so no
   * sequence of accepts can ever queue a second create.
   *
   * Not a snapshot of the contact — deliberately a small piece of card-lived state, so it is the ONE
   * place the "who are we writing to" question is answered.
   */
  function createContactTarget(contact) {
    const c = contact || {};
    const target = {
      handle: c.handle || null,
      personId: c.personId || null,
      matched: Boolean(c.matched),
      personName: c.personName || null,
      /** Does the NEXT accept still have to create the person? */
      needsCreate() {
        return !target.personId;
      },
      /** Record the person a create-on-accept just made. Returns true only for the FIRST adoption. */
      adopt(personId, personName) {
        if (!personId || target.personId) return false;
        target.personId = personId;
        target.matched = true;
        if (personName) target.personName = personName;
        return true;
      },
    };
    return target;
  }

  /** PURE: the `newPerson` input for a create-on-accept — the typed name plus the thread's own handle
   *  routed to the right field (an `@` means email, anything else is a phone number). */
  function newPersonFromHandle(handle, name) {
    const h = handle == null ? '' : String(handle);
    const isEmail = /@/.test(h);
    return {
      name: String(name == null ? '' : name).trim(),
      phone: isEmail || !h ? undefined : h,
      email: isEmail ? h : undefined,
    };
  }

  /**
   * PURE: the apply payload for accepting ONE row, or the reason it can't be sent yet.
   *
   * `target` is the card's shared write target (see createContactTarget) — reading `personId` off it
   * rather than off the contact is what makes the second accept on a just-created person target that
   * person instead of creating another. `canCreate` says whether the card offers the "create a new
   * person" affordance at all (unmatched, non-owner); `createName` is what's currently typed in it.
   *
   * @param {object} target
   * @param {{ ids?:string[], canCreate?:boolean, createName?:string|null,
   *           relationship?:string|null, modelRelationship?:string|null,
   *           name?:object|null, birthday?:object|null, finding?:object|null,
   *           replace?:boolean }} row  `name`/`birthday` — the resolveFindingName /
   *          resolveFindingBirthday states for a family row; `finding`/`replace` — the row's finding
   *          and whether the reviewer ticked Replace on a conflicting birthday.
   * @returns {{ ok:true, payload:object, creates:boolean }
   *          |{ ok:false, reason:'empty'|'name'|'target'|'relativeName'|'selfLink'
   *                              |'relativeBirthday'|'replace' }}
   */
  function planRowAccept(target, row = {}) {
    const t = target || {};
    const ids = (Array.isArray(row.ids) ? row.ids : []).filter((id) => id != null && id !== '');
    if (!ids.length) return { ok: false, reason: 'empty' };
    // The card disables Accept while the relative's name is missing or is itself a role word; this is
    // the same answer arrived at without a DOM, so no click, keystroke or stale handler can spend a
    // write on a relative called "kiddo". planApply refuses it a third time, main-side.
    // A pick of the contact themselves is its own refusal: the reviewer HAS named the relative, they
    // just named the one person repository.linkRelationship will not accept.
    if (row.name && !row.name.valid) {
      return { ok: false, reason: row.name.blocked === 'self' ? 'selfLink' : 'relativeName' };
    }
    // A birthday is OPTIONAL, so an empty one resolves valid and never reaches here; this refuses only
    // a half-typed or impossible date, which would otherwise be dropped without the reviewer noticing.
    if (row.birthday && !row.birthday.valid) return { ok: false, reason: 'relativeBirthday' };
    // A conflicting birthday can only be written by overwriting the stored one, and that is never the
    // default. Without the tick the write is certain to come back "skipped — already set", so this
    // refuses it here rather than spending it — the same answer the disabled Accept button gives.
    const replacing = Boolean(row.replace);
    const conflicts = Boolean(row.finding && row.finding.kind === 'birthday' && row.finding.existingBirthday);
    if (conflicts && !replacing) return { ok: false, reason: 'replace' };

    const creates = !t.personId;
    // No person to write to and no way to make one (an owner card whose profile never resolved) —
    // the job would only answer "invalid", so say so here instead of spending a write.
    if (creates && !row.canCreate) return { ok: false, reason: 'target' };
    const newPerson = creates ? newPersonFromHandle(t.handle, row.createName) : null;
    if (creates && !newPerson.name) return { ok: false, reason: 'name' };

    // Only send an override when the reviewer's dropdown actually differs from the model's guess, and
    // key it by EVERY finding this row stands for so a folded-in duplicate is written the same way.
    const relationshipOverrides = {};
    const chosen = String(row.relationship == null ? '' : row.relationship).trim().toLowerCase();
    const model = String(row.modelRelationship == null ? '' : row.modelRelationship).trim().toLowerCase();
    if (chosen && chosen !== model) {
      for (const id of ids) relationshipOverrides[id] = chosen;
    }
    // Same rule for the corrected NAME: an untouched field sends nothing, so the model's own name is
    // written exactly as it always was. A LINK always sends one — the relative's name is now the
    // picked person's, and that is a correction whether or not the reviewer typed it.
    const nameOverrides = {};
    if (row.name && row.name.valid && row.name.changed) {
      for (const id of ids) nameOverrides[id] = row.name.name;
    }
    // The LINK itself: which existing person this relative IS. planApply routes a row carrying one
    // through the bridge's reciprocal-link path instead of writing free text.
    //
    // A FAMILY row always states its answer, including the empty one. planApply falls back to a
    // sign-off finding's own certain subject when a payload says nothing about a finding, which is
    // what makes an unattended apply link; the card, though, has been looked at, so its silence would
    // be indistinguishable from that. Sending '' is the reviewer typing over a pre-selected friend and
    // meaning it — the free-text row they asked for, not the link the finding suggested.
    const linkOverrides = {};
    const linking = Boolean(row.name && row.name.valid && row.name.linked && row.name.personId);
    const family = Boolean(row.finding && row.finding.kind === 'family');
    if (linking || family) {
      for (const id of ids) linkOverrides[id] = linking ? row.name.personId : '';
    }
    // And the same rule again for the birthday: only a date the reviewer actually supplied is sent, so
    // an untouched row writes the relationship with whatever birthday the finding already carried.
    // Never alongside a link — the linked relative's birthday lives on their own card.
    const birthdayOverrides = {};
    if (!linking && row.birthday && row.birthday.valid && row.birthday.birthday) {
      for (const id of ids) birthdayOverrides[id] = row.birthday.birthday;
    }

    const contact = {
      handle: t.handle,
      personId: t.personId || null,
      createAsNew: creates,
      newPerson,
      acceptedFindingIds: ids,
      relationshipOverrides,
      nameOverrides,
      birthdayOverrides,
      linkOverrides,
    };
    // Only sent when the reviewer deliberately ticked Replace, so the write stays fill-empty-only in
    // every other case (planApply reads this as `overwrite: true`).
    if (replacing && conflicts) contact.replaceFindingIds = [...ids];

    return { ok: true, creates, payload: { contacts: [contact] } };
  }

  /**
   * PURE: what happened to ONE row, from the apply IPC's flat `results` list. A row can stand for
   * several findings (see groupFindings), so its outcome is the tally across all of its ids.
   *
   * `resolved` is the melt decision: the row leaves only when something terminal happened to it and
   * nothing came back 'invalid'. A row with an invalid result (a rejected name, a failed write) stays
   * on screen so the reviewer can fix it and press Accept again — melting it would silently lose it.
   *
   * @returns {{ applied:number, skipped:number, invalid:number, total:number, resolved:boolean,
   *             reason:string }}
   */
  function summarizeRowResults(results, ids) {
    const wanted = new Set((Array.isArray(ids) ? ids : []).map((id) => String(id)));
    let applied = 0;
    let skipped = 0;
    let invalid = 0;
    let reason = '';
    for (const r of Array.isArray(results) ? results : []) {
      if (!r || !wanted.has(String(r.findingId))) continue;
      if (r.status === 'applied') applied += 1;
      else if (r.status === 'skipped') skipped += 1;
      else {
        invalid += 1;
        if (!reason && r.reason) reason = String(r.reason);
      }
    }
    const total = applied + skipped + invalid;
    return { applied, skipped, invalid, total, resolved: total > 0 && invalid === 0, reason };
  }

  /**
   * PURE: the sentence to show the user when a Discover start is REFUSED — by the click-time gate or
   * by the job itself. Leads with the refusal's own reason (the job knows why); the state only adds
   * the bit the reason can't say, which is that a paused run is theirs to resume rather than a fault.
   * Never returns '' — a refusal with no explanation is the silent failure this exists to end.
   */
  function startRefusalMessage(refusal) {
    const reason = String((refusal && refusal.error) || '').trim();
    const state = String((refusal && refusal.state) || '').trim();
    if (state === 'paused') {
      return `Your last scan is paused. Resume or cancel it${reason ? ` (${reason}).` : '.'}`;
    }
    return reason || 'Dunbar couldn’t start the scan.';
  }

  // ── The pre-scan household prompt ─────────────────────────────────────────────────────────────────
  // Asked ONCE, immediately before the first Discover run: who lives with you? A spouse and children
  // are named in every thread beside every kinship word in the language, which is the exact shape that
  // produced "Paola · Mom" on four strangers' cards — so knowing them lets the guard refuse to offer
  // them as anyone else's relative unless the message grammatically binds them (assistantGuards).
  //
  // A BACKSTOP, NOT THE FIX. The binding rules kill those four rows with no household data at all
  // (test/assistantFamilySubject.test.js pins that with the household absent). So this prompt is never
  // allowed to block, delay, or gate a scan — it is skippable, it is asked once, and skipping it is a
  // complete answer.

  /** `settings` key (synced, so the answer follows the user between devices) marking the prompt asked. */
  const HOUSEHOLD_PROMPT_SEEN_KEY = 'assistant_household_prompt_seen';

  /**
   * PURE: should the pre-scan household prompt be shown for this Discover click?
   *
   * Only when all three hold — otherwise asking is either useless or nagging:
   *   • the user has designated their own contact card (`hasSelfPerson`); without one there is nowhere
   *     to write a household to, and the scan itself already refuses to run;
   *   • their household is still empty; somebody who has already named a spouse has answered;
   *   • they have not been asked before (`seen`).
   *
   * @param {{hasSelfPerson?:boolean, household?:string[], seen?:*}} state
   * @returns {boolean}
   */
  function shouldPromptForHousehold(state) {
    const s = state || {};
    if (!s.hasSelfPerson) return false;
    if (Array.isArray(s.household) && s.household.length > 0) return false;
    return !isSeenValue(s.seen);
  }

  /** The settings table stores strings; treat any non-empty, non-'false'/'0' value as "already asked". */
  function isSeenValue(value) {
    if (value === true) return true;
    const raw = String(value == null ? '' : value).trim().toLowerCase();
    return raw !== '' && raw !== 'false' && raw !== '0';
  }

  /**
   * A one-at-a-time latch for a card's per-row Accepts. Every handler acquires it SYNCHRONOUSLY before
   * the first await, so two clicks landing in the same tick can never both reach the write — which is
   * what keeps a rapid double-accept on an unmatched contact from queueing two `create`s. The DOM busy
   * state (disabled buttons, dimmed card) is the visible half of this; the latch is the guarantee.
   */
  function createAcceptLock() {
    let held = false;
    return {
      isHeld: () => held,
      acquire() {
        if (held) return false;
        held = true;
        return true;
      },
      release() {
        held = false;
      },
    };
  }

  return {
    CARD_MELT_MS,
    isFindingApplied,
    contactHasPendingFindings,
    isContactFullyApplied,
    selectReviewContacts,
    findingGroupKey,
    groupFindings,
    describeExtraSources,
    SELF_SENTINEL_PERSON_ID,
    reviewHeaderPersonId,
    isPlaceholderName,
    resolveFindingName,
    resolveRelativeIdentity,
    suggestedRelativeLink,
    resolveFindingBirthday,
    parseBirthdayText,
    formatBirthday,
    acceptCorrectedSuggestion,
    describeWriteConsequence,
    describeNamePrompt,
    describeBirthdayPrompt,
    describeReplaceLabel,
    describeReplacePrompt,
    describeRowNote,
    createContactTarget,
    newPersonFromHandle,
    planRowAccept,
    summarizeRowResults,
    startRefusalMessage,
    HOUSEHOLD_PROMPT_SEEN_KEY,
    shouldPromptForHousehold,
    createAcceptLock,
  };
});
