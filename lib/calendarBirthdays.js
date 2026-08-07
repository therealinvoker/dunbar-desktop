'use strict';

// Deterministic BIRTHDAY MINING from calendar events — the pure half of the calendar source for the
// Assistant review list. No DOM, no DB, no clock: everything here is a function of the events and the
// people handed in, so every rule below is unit-tested against the user's real event titles.
//
// The product problem is NOT parsing. "<Name>'s birthday" is a trivially consistent shape. The two
// things that make a naive implementation write WRONG data are:
//
//   1. A PARTY IS NOT A BIRTHDAY. One-off events cluster on weekends because they are parties held
//      NEAR the birthday, not on it ("Chambar brunch Andrea's bday" on a Sunday). Writing that date as
//      a birthday stores the wrong day. The only evidence in a `singleEvents=true` feed that an event
//      is the birthday ITSELF is that the SAME title recurs on the SAME month-day in 2+ distinct years
//      — Google expands a yearly recurrence into one row per year and keeps no RRULE, so the repeat is
//      all that survives of "this happens every year". A single instance is therefore never enough.
//      (Structured rows are exempt — the API itself says what they are, so one instance is
//      conclusive. See {@link isStructuredBirthday} for how narrowly "structured" is read.)
//
//   2. THE ATTENDEE IS NOT THE SUBJECT. "7pm Dinner at Criollo - Sophena's birthday" has five guests;
//      at most one of them is Sophena. Attributing the date to the event's attendees writes four wrong
//      birthdays from one event. So the subject is ALWAYS parsed out of the TITLE and resolved against
//      people by NAME; the attendees an event was stored against are never consulted for attribution.
//
// Everything else is precision plumbing around those two: a title naming a third party ("Mari's son
// bday party") has no usable subject, a bare kinship word ("Mom's birthday") is not a name, a subject
// that matches two people is ambiguous, and all four are DROPPED rather than guessed. That is the same
// bar the message pipeline settled on — only suggest what the source actually says.

const guards = require('./assistantGuards');

/** Milliseconds in a day — the all-day discriminator's modulus (see {@link eventDateParts}). */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Birthday language in an event TITLE. Deliberately narrower than `guards.hasBirthdayCue`: a title is
 * a label, not a sentence, so "born"/"turns 30" (which carry a birthday in prose) are noise here
 * ("Reborn yoga", "Turns out…"), while "birthday"/"bday"/"b-day" are unambiguous.
 */
const TITLE_CUE_RE = /(?<![a-z0-9])(birthdays?|b-?days?)(?![a-z0-9])/i;

/** An age written before the cue — "Stefan's 40th birthday". Stripped so it can't be read as a name. */
const AGE_ORDINAL_RE = /\s*\d{1,3}(?:st|nd|rd|th)\s*$/i;

// Words that can stand in the possessive slot but are never a person: collective/temporal nouns and
// event vocabulary. A possessive alone doesn't make a name ("this week's birthdays", "the team's
// bday lunch"), and unlike a kinship word these aren't in the guards' stop-set. Kinship/role words
// ("mom", "kiddo", "son") come from guards.isPlaceholderName so the two vocabularies can't drift.
const NON_NAME_POSSESSIVES = new Set([
  'today', 'tomorrow', 'tonight', 'yesterday', 'week', 'weekend', 'month', 'year', 'day',
  'everyone', 'everybody', 'someone', 'somebody', 'nobody', 'anyone',
  'team', 'office', 'work', 'school', 'class', 'group', 'club', 'company', 'staff', 'crew',
  'family', 'fam', 'friend', 'friends', 'guys', 'girls', 'boys', 'gang', 'squad',
  'christmas', 'xmas', 'holiday', 'holidays', 'summer', 'winter', 'spring', 'autumn', 'fall',
  'happy', 'surprise', 'joint', 'double', 'annual', 'yearly', 'monthly', 'weekly',
  'birthday', 'birthdays', 'bday', 'bdays', 'party', 'parties', 'dinner', 'lunch', 'brunch',
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
]);

/** Straighten curly quotes so one apostrophe form has to be handled downstream. */
function straighten(text) {
  return String(text == null ? '' : text).replace(/[\u2018\u2019\u02BC]/g, "'");
}

/** Fold case + diacritics and collapse whitespace — the comparison form for every name match. */
function normalizeName(name) {
  return String(name == null ? '' : name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.'’]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** True when a title carries explicit birthday language (the gate before any parsing happens). */
function hasBirthdayTitle(title) {
  return TITLE_CUE_RE.test(straighten(title));
}

/**
 * The name a possessive token is possessive OF, or null when the token isn't one.
 *
 * Three surface forms, and the third is the delicate one: English writes "Sarah's", calendars
 * routinely write "Skylas", and a plural name takes "James'". The apostrophe-less form is
 * indistinguishable from an ordinary word ending in s, so it requires a stem of at least 3 letters —
 * which is exactly what stops "son" in "Mari's son bday party" from being read as the possessive of
 * "so". ("Kids" clears the length bar and is caught a step later by the kinship stop-set.)
 */
function possessiveStem(token) {
  const t = straighten(token).replace(/^[([{"]+/, '').replace(/[.,;:!?)\]}"]+$/, '');
  let m = t.match(/^([A-Za-z][A-Za-z-]*)'s$/i);
  if (m) return m[1];
  m = t.match(/^([A-Za-z][A-Za-z-]*s)'$/i);
  if (m) return m[1];
  m = t.match(/^([A-Za-z][A-Za-z-]{2,})s$/i);
  if (m) return m[1];
  return null;
}

/** A word that can never be the subject of a birthday: a kinship/role word, a pronoun, or a collective. */
function isNonNameWord(word) {
  const n = normalizeName(word);
  if (!n) return true;
  if (NON_NAME_POSSESSIVES.has(n)) return true;
  return guards.isPlaceholderName(n);
}

/** A bare word usable as (part of) a name: alphabetic, and not a stop word. */
function isNameToken(token) {
  const t = straighten(token);
  if (!/^[A-Za-z][A-Za-z'-]*$/.test(t)) return false;
  return !isNonNameWord(t);
}

/**
 * The SUBJECTS a birthday title is about — the people whose birthday it is — or a reason it has none.
 *
 * Anchored on the birthday cue and read RIGHT-TO-LEFT from it, because that is where English puts the
 * subject: whatever is possessive immediately before "birthday" owns it. Anchoring on the cue is also
 * what keeps "Stefan's 40th birthday at Loula's 1608 commercial Drive" attributed to Stefan and not to
 * the restaurant — the venue's possessive is on the far side of the cue and is never looked at.
 *
 * Each subject comes back as an ORDERED candidate list, longest first ("Bridget Tidey", then "Tidey"),
 * so resolution can prefer a full-name match and fall back to the bare given name. The left extension
 * that builds the longer forms is capped and capitalisation-gated, and it over-reaches on purpose
 * ("Dinner Party Sarahs bday" yields "Party Sarah" before "Sarah") — a wrong longer candidate simply
 * matches nobody, whereas dropping the extension would lose every full-name title.
 *
 * @param {string} title
 * @returns {{ subjects: Array<{ candidates: string[], written: string }>, reason: string|null }}
 */
function parseBirthdayTitle(title) {
  const text = straighten(title).trim();
  const cue = text.match(TITLE_CUE_RE);
  if (!cue) return { subjects: [], reason: 'no-birthday-language' };

  const before = text.slice(0, cue.index).replace(AGE_ORDINAL_RE, ' ').trim();
  if (!before) return { subjects: [], reason: 'no-subject' };

  const tokens = before.split(/\s+/).filter(Boolean);
  const last = tokens[tokens.length - 1];
  const stem = possessiveStem(last);
  if (!stem) {
    // "Mari's son bday party" — the word governing the cue names a RELATIVE of the possessor, not the
    // possessor. That third party is nobody we hold, and the possessor is not whose birthday it is.
    if (isNonNameWord(last)) return { subjects: [], reason: 'third-party-subject' };
    return { subjects: [], reason: 'no-possessive' };
  }
  if (isNonNameWord(stem)) return { subjects: [], reason: 'not-a-name' };

  const subjects = [];
  const prefix = [];
  let i = tokens.length - 2;
  while (i >= 0 && prefix.length < 2) {
    const token = straighten(tokens[i]);
    if (!/^[A-Z]/.test(token) || !isNameToken(token)) break;
    prefix.unshift(token);
    i -= 1;
  }
  const candidates = [];
  for (let take = prefix.length; take >= 1; take -= 1) {
    candidates.push([...prefix.slice(prefix.length - take), stem].join(' '));
  }
  candidates.push(stem);
  subjects.push({ candidates, written: candidates[0] });

  // "Anders & Mari's birthday" — a conjunction carries a SECOND subject that shares the possessive.
  if (i >= 0 && /^(?:&|and|\+)$/i.test(straighten(tokens[i]))) {
    const partner = tokens[i - 1];
    if (partner && isNameToken(partner)) {
      subjects.unshift({ candidates: [straighten(partner)], written: straighten(partner) });
    }
  }

  return { subjects, reason: null };
}

/**
 * The calendar month/day an event start denotes — the one place a whole-day event's timezone is
 * decided, and getting it wrong is an off-by-one birthday.
 *
 * Google returns an all-day event as a bare `start.date` ("2023-10-31"), which `Date.parse` reads as
 * UTC MIDNIGHT. Read back in the user's (negative-offset) local zone that is October 30 — the wrong
 * day, silently, for exactly the events that matter most. A timed event is the opposite: "7pm dinner"
 * is 02:00 UTC the NEXT day, so only the local reading is right. The two are told apart by the stored
 * instant itself — an exact multiple of 24h can only have come from a bare date — which needs no
 * schema change and works on rows imported long before any of this existed. `allDay` overrides the
 * heuristic when the caller genuinely knows (the importer does).
 *
 * @param {number} occurredAt  epoch ms
 * @param {{allDay?:boolean|null}} [opts]
 * @returns {{ month:number, day:number, year:number, allDay:boolean }|null}
 */
function eventDateParts(occurredAt, { allDay = null } = {}) {
  const ms = Number(occurredAt);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const whole = allDay == null ? ms % DAY_MS === 0 : Boolean(allDay);
  return whole
    ? { month: d.getUTCMonth() + 1, day: d.getUTCDate(), year: d.getUTCFullYear(), allDay: true }
    : { month: d.getMonth() + 1, day: d.getDate(), year: d.getFullYear(), allDay: false };
}

/**
 * `birthdayProperties.type` values that are NOT a birthday. Google's `eventType: 'birthday'` covers
 * every special annual date synced from Google Contacts — an anniversary, a user-labelled custom date
 * — so the event type alone does not say the event is a birthday.
 *
 * `'self'` is absent deliberately: it IS a birthday, the account owner's own, and the Assistant
 * already has a place for that (the You card). Excluding it here would drop a correct finding.
 */
const NON_BIRTHDAY_SPECIAL_TYPES = new Set(['anniversary', 'custom', 'other']);

/**
 * Whether an event is one the API itself CALLS a birthday — the only evidence strong enough to skip
 * the recurrence test and accept a single instance.
 *
 * Read narrowly, because this is the one path around the party-vs-birthday guard. `eventType` must be
 * `'birthday'`, AND `birthdayProperties.type` must either agree or be absent (an event a user created
 * directly in Calendar carries no `birthdayProperties`, and is still a birthday).
 */
function isStructuredBirthday(event) {
  if (!event || event.eventType !== 'birthday') return false;
  const type = event.birthdayType;
  if (type == null || type === '') return true;
  return !NON_BIRTHDAY_SPECIAL_TYPES.has(String(type).toLowerCase());
}

/** The grouping identity of a recurring event: its title, stripped to comparable words. */
function normalizeTitle(title) {
  return straighten(title).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Collapse a flat event list into one CLAIM per (title, month-day), carrying the distinct YEARS it was
 * seen in. Two rows for the same instance (one per attendee the importer stored it against) collapse
 * into one year, so a five-guest dinner counts once — the count means "how many years", never "how
 * many rows".
 *
 * @param {Array<{title:string, occurredAt:number, allDay?:boolean|null, eventType?:string|null,
 *                birthdayType?:string|null}>} events
 * @returns {Array<{title:string, month:number, day:number, years:number[], structured:boolean}>}
 */
function groupBirthdayEvents(events) {
  const byKey = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || !hasBirthdayTitle(e.title)) continue;
    const parts = eventDateParts(e.occurredAt, { allDay: e.allDay });
    if (!parts) continue;
    const key = `${normalizeTitle(e.title)}\u0000${parts.month}-${parts.day}`;
    let claim = byKey.get(key);
    if (!claim) {
      claim = { title: straighten(e.title).trim(), month: parts.month, day: parts.day, years: new Set(), structured: false };
      byKey.set(key, claim);
    }
    claim.years.add(parts.year);
    if (isStructuredBirthday(e)) claim.structured = true;
  }
  return [...byKey.values()].map((c) => ({ ...c, years: [...c.years].sort((a, b) => a - b) }));
}

/**
 * Index people for name resolution. Two lookups, both excluding hidden rows: the whole name, and the
 * FIRST token of it. A single-token subject is checked against the UNION of both — "Mari" naming one
 * contact called exactly "Mari" while three others are "Mari Smith"/"Mari Henders" is ambiguous, and
 * treating an exact full-name hit as decisive there is how a birthday lands on the wrong person.
 *
 * @param {Array<{id:string,name:string,hidden?:number|boolean,birthdayMonth?:number|null,birthdayDay?:number|null}>} people
 */
function buildPeopleNameIndex(people) {
  const byFull = new Map();
  const byFirst = new Map();
  const byId = new Map();
  const push = (map, key, id) => {
    if (!key) return;
    const bucket = map.get(key);
    if (bucket) bucket.add(id);
    else map.set(key, new Set([id]));
  };
  for (const p of Array.isArray(people) ? people : []) {
    if (!p || !p.id) continue;
    if (p.hidden) continue;
    const full = normalizeName(p.name);
    if (!full) continue;
    byId.set(p.id, p);
    push(byFull, full, p.id);
    push(byFirst, full.split(' ')[0], p.id);
  }
  return { byFull, byFirst, byId };
}

/**
 * Resolve one subject's candidate names to exactly ONE person, or null.
 *
 * Tries the longest candidate first so "Bridget Tidey" wins over the bare surname, and answers null —
 * never a guess — the moment a candidate matches more than one person. An ambiguous candidate STOPS
 * the walk rather than falling through to a shorter, even vaguer one: if we can't tell which "Sarah"
 * a title means, no weaker form of the same question is going to tell us either.
 *
 * @returns {{ personId:string, person:object, matched:string, matchKind:'full'|'given' }|null}
 */
function resolveSubjectPerson(candidates, index) {
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const key = normalizeName(candidate);
    if (!key) continue;
    const full = index.byFull.get(key);
    const multiWord = key.includes(' ');
    if (multiWord) {
      if (!full) continue;
      if (full.size > 1) return null;
      const [personId] = [...full];
      return { personId, person: index.byId.get(personId), matched: candidate, matchKind: 'full' };
    }
    const hits = new Set([...(full || []), ...(index.byFirst.get(key) || [])]);
    if (!hits.size) continue;
    if (hits.size > 1) return null;
    const [personId] = [...hits];
    return {
      personId,
      person: index.byId.get(personId),
      matched: candidate,
      matchKind: full && full.has(personId) ? 'full' : 'given',
    };
  }
  return null;
}

/** Canonical "Mon D" for a month/day pair, in the exact form the guards parse back. */
function canonicalDate(month, day) {
  return guards.canonDate({ month, day });
}

/**
 * Mine confirmed birthdays out of a calendar event list.
 *
 * A claim survives only when EVERY one of these holds, and each drop is tallied so the caller can say
 * what it refused and why:
 *   • the title says "birthday"/"bday";
 *   • the title names a subject that is a NAME (not a kinship word, not a third party, not a collective);
 *   • that name resolves to exactly ONE visible person;
 *   • the event recurs on the same month-day in 2+ distinct years, OR the API itself typed it as a
 *     birthday ({@link isStructuredBirthday});
 *   • that person has no birthday recorded yet — re-offering a date already on the card is noise, and
 *     the row would only ever come back "skipped (already set)".
 *
 * @param {{ events:Array, people:Array }} input
 * @returns {{ findings:Array, drops:Object }}
 */
function mineCalendarBirthdays({ events = [], people = [] } = {}) {
  const index = buildPeopleNameIndex(people);
  const claims = groupBirthdayEvents(events);
  const drops = { noSubject: 0, oneOff: 0, unresolved: 0, alreadyKnown: 0, conflicting: 0 };
  const byFinding = new Map();

  for (const claim of claims) {
    const { subjects, reason } = parseBirthdayTitle(claim.title);
    if (!subjects.length) {
      drops.noSubject += 1;
      void reason;
      continue;
    }
    // A one-off is a PARTY, held near the birthday rather than on it. Counted once per claim (not per
    // subject) so the tally reads as "events refused", which is what the diagnostic is for.
    if (!claim.structured && claim.years.length < 2) {
      drops.oneOff += 1;
      continue;
    }
    for (const subject of subjects) {
      const hit = resolveSubjectPerson(subject.candidates, index);
      if (!hit) {
        drops.unresolved += 1;
        continue;
      }
      const person = hit.person || {};
      const known = person.birthdayMonth != null && person.birthdayDay != null;
      if (known) {
        if (person.birthdayMonth !== claim.month || person.birthdayDay !== claim.day) drops.conflicting += 1;
        else drops.alreadyKnown += 1;
        continue;
      }
      const key = `${hit.personId}\u0000${claim.month}-${claim.day}`;
      let finding = byFinding.get(key);
      if (!finding) {
        finding = {
          personId: hit.personId,
          personName: person.name || hit.matched,
          // The subject AS WRITTEN in the title — the guards ground a birthday's subject against the
          // evidence text, so handing them the person's stored name (which may be spelled or cased
          // differently) would fail that check and silently blank the subject on the review row.
          subject: hit.matched,
          matchKind: hit.matchKind,
          month: claim.month,
          day: claim.day,
          date: canonicalDate(claim.month, claim.day),
          titles: [],
          years: [],
          structured: false,
        };
        byFinding.set(key, finding);
      }
      if (!finding.titles.includes(claim.title)) finding.titles.push(claim.title);
      finding.years = [...new Set([...finding.years, ...claim.years])].sort((a, b) => a - b);
      finding.structured = finding.structured || claim.structured;
    }
  }

  return { findings: [...byFinding.values()], drops };
}

/**
 * The evidence line a mined birthday shows the reviewer — and, just as importantly, the text the
 * GUARDS re-read it from.
 *
 * The Assistant re-derives every unsettled birthday finding from its own stored evidence on each
 * rehydrate (see assistantJob.restageBirthdays), replaying it through the same date-presence and
 * subject-grounding guards a message goes through. A bare title ("Skylas birthday") contains no date,
 * so a finding carrying only the title would be re-derived into nothing and vanish on the next
 * relaunch. Writing the resolved date INTO the evidence is what makes a calendar finding survive that
 * replay — and it is also simply the honest thing to show: the title, the day it lands on, and the
 * years it repeated.
 */
function birthdayEvidenceText(finding) {
  const title = (finding.titles && finding.titles[0]) || '';
  const years = Array.isArray(finding.years) ? finding.years : [];
  const when = `${finding.date}${years.length ? `, ${years[years.length - 1]}` : ''}`;
  const repeat = years.length >= 2 ? ` — repeats every year (${years[0]}–${years[years.length - 1]})` : '';
  return `${title} — ${when}${repeat}`;
}

/**
 * Turn mined birthdays into records shaped EXACTLY like the message pipeline's, so they flow through
 * `guards.aggregate` → `stageAggregate` with the real guards applied rather than around them. The
 * handle is what decides which review CARD a finding lands on: reusing the handle the message scan
 * already used for this person keeps both sources on one card, and `person:<id>` is the fallback for
 * somebody the messages never mentioned (assistantJob.normalizeHandleKey resolves that form through
 * the contact index).
 *
 * `is_from_me` is deliberately left null: sender-aware attribution answers "whose relative/birthday is
 * this, given who typed it", and a calendar title has no sender. The subject was already resolved to a
 * specific person by name here, which is the stronger form of the same question.
 *
 * @param {Array} findings  from {@link mineCalendarBirthdays}
 * @param {{ handleFor?: (personId:string)=>(string|null) }} [opts]
 */
function buildCalendarBirthdayRecords(findings, { handleFor = () => null } = {}) {
  const records = [];
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || !f.personId || !f.date) continue;
    const handle = handleFor(f.personId) || `person:${f.personId}`;
    const text = birthdayEvidenceText(f);
    records.push({
      candidate: {
        id: `cal:${f.personId}:${f.month}-${f.day}`,
        source: 'calendar',
        handle,
        date: f.years.length ? String(f.years[f.years.length - 1]) : null,
        is_from_me: null,
        text,
      },
      model: 'calendar',
      ok: true,
      extraction: { family: [], birthdays: [{ person: f.subject, date: f.date }] },
    });
  }
  return records;
}

/**
 * PRECEDENCE between the two sources, applied per contact: a RECURRING calendar birthday outranks a
 * message-derived one that names a different day.
 *
 * They collapse on their own when they AGREE — the finding id is `<handle>::birthday::<person>|<md>` —
 * so the only thing left to decide is disagreement, and a contact showing two rows asserting two
 * different birthdays is worse than either row alone. The calendar wins because its evidence is
 * categorically stronger: the same title on the same month-day across several years is the date
 * itself, while a message saying "birthday" near a date is a mention of it. Same-day rows, family
 * findings and anything already settled are untouched.
 */
function resolveBirthdayConflicts(contacts) {
  const settled = (f) => Boolean(f && (f.applyResult || f.autoApplied));
  const fromCalendar = (f) => Array.isArray(f.sourceKinds) && f.sourceKinds.includes('calendar');
  return (Array.isArray(contacts) ? contacts : []).map((c) => {
    const findings = (c && c.findings) || [];
    const calendarDates = new Set(
      findings.filter((f) => f && f.kind === 'birthday' && !settled(f) && fromCalendar(f)).map((f) => f.md),
    );
    if (!calendarDates.size) return c;
    const kept = findings.filter(
      (f) => settled(f) || f.kind !== 'birthday' || fromCalendar(f) || calendarDates.has(f.md),
    );
    return kept.length === findings.length ? c : { ...c, findings: kept };
  });
}

module.exports = {
  DAY_MS,
  TITLE_CUE_RE,
  hasBirthdayTitle,
  normalizeName,
  normalizeTitle,
  isStructuredBirthday,
  possessiveStem,
  parseBirthdayTitle,
  eventDateParts,
  groupBirthdayEvents,
  buildPeopleNameIndex,
  resolveSubjectPerson,
  mineCalendarBirthdays,
  birthdayEvidenceText,
  buildCalendarBirthdayRecords,
  resolveBirthdayConflicts,
};
