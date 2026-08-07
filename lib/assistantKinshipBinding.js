'use strict';

// GRAMMATICAL BINDING between a NAME and a KINSHIP word, plus the VOCATIVE names a message contains.
// PURE and text-only — no DB, no model, no Electron — so every rule here is unit-testable on its own.
//
// WHY THIS EXISTS. The extraction model pairs any proper name it sees with any kinship word it sees in
// the same message, and proximity is not grammar. Four real review rows, all naming the user's WIFE as
// somebody else's relative:
//   "Hi Paola, … My mom talked to him as well"                        → Paola · mom
//   "Hi Paola, … This bike was a game changer for my daughter"        → Paola · daughter
//   "…since Paola passed us the two tickets? … a beer with my sister" → Paola · sister
//   "Involves Paola's mom who isn't really comfortable driving"       → Paola · mom
// In each one the kinship word is attached to nobody (or, in the last, attached to Paola as the
// POSSESSOR — her mother is by definition not her). A name may only be read as the referent of a
// kinship word when the two are written as ONE PHRASE: "my sister Paola", "Paola, my sister",
// "Pam (my wife)", "My Son, Jake", "Lorraine my wife".
//
// SHAPE BORROWED FROM THE BIRTHDAY WORK. assistantGuards.birthdayPossessive solved the same class of
// problem — a message says "birthday" twice about two different people, so the cue that governs a date
// is the one written NEXT TO that date. Here every (name occurrence, kinship occurrence) pair in the
// message is considered and the question asked of each is whether the two are one phrase; one binding
// pair is enough, which is what keeps a name repeated later in the message from breaking a good
// binding earlier in it.

/** RegExp-escape a literal string for safe interpolation into a dynamic pattern. */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Beyond this many characters between the two words there is no apposition to find, only prose. Both
// gap patterns are anchored and would reject it anyway; the cap just stops us slicing a whole message
// out of the string for every candidate pair.
const MAX_GAP = 40;

// KINSHIP-WORD-THEN-NAME: "my sister Paola", "My Son, Jake", "Uncle Rick", "her mom Paola". Nothing may
// stand between the two but whitespace and at most one comma. Notably NOT "named"/"called": "My kids
// called Rufus a baño" is a sentence about what the kids said, not a child named Rufus.
const APPOSITION_AFTER_RE = /^\s*,?\s*$/;

// NAME-THEN-KINSHIP-WORD: "Paola, my sister", "Lorraine my wife", "Pam (my wife)", "Rick is my brother".
// An optional apposition mark, an optional copula, an optional determiner — and nothing else.
//
// THE POSSESSIVE IS DELIBERATELY ABSENT from the mark set, so "Paola's mom" / "Paola’s mom" never
// binds: a name in the possessor slot identifies whose relative it is, and the relative is somebody
// else. That one omission is what kills the fourth example above.
const APPOSITION_BEFORE_RE = /^\s*[,;:(\u2013\u2014-]?\s*(?:(?:is|was|are|were)\s+)?(?:(?:my|our|your|his|her|their|its|the|a)\s+)?$/i;

/**
 * Every whole-word occurrence of `needle` in `haystack` as `[{index, end}, …]`, case-insensitive.
 * Boundaries are lookarounds on [A-Za-z0-9], so "son" is not found inside "person" and "kid" is not
 * found inside "kids" — while "in-law" and a following "'s" still bound correctly.
 *
 * A trailing possessive is NOT absorbed into the match (unlike assistantGuards.nameWrittenAsNameInText,
 * which is asking a different question): the "'s" has to stay in the GAP so the possessor form can be
 * recognised and rejected.
 *
 * @param {string} haystack
 * @param {string} needle
 * @returns {Array<{index:number,end:number}>}
 */
function wordOccurrences(haystack, needle) {
  const hay = String(haystack == null ? '' : haystack);
  const raw = String(needle == null ? '' : needle).trim();
  const out = [];
  if (!hay || !raw) return out;
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(raw)}(?![A-Za-z0-9])`, 'gi');
  let m;
  while ((m = re.exec(hay)) !== null) {
    out.push({ index: m.index, end: m.index + m[0].length });
    if (m.index === re.lastIndex) re.lastIndex += 1; // defensive: never loop on a zero-width match
  }
  return out;
}

/**
 * Is `name` written as the REFERENT of a kinship word in `text`?
 *
 * True when some occurrence of the name and some occurrence of one of `relWords` are written as a
 * single phrase — in either order, and including the degenerate case where they are the same words
 * ("the kiddo", where the model's "name" IS the kinship word, and "mother creation", where the kinship
 * word is a token of it). False for every proximity-only pairing, and false for the possessor form
 * "Paola's mom".
 *
 * @param {string} text  the source message — the guard's ground truth
 * @param {{name?:string, relWords?:string[]}} opts  `relWords` is the finding relationship's synonym
 *   family (assistantGuards.relFamilyWords), i.e. every surface word that can ground it
 * @returns {boolean}
 */
function bindsToKinship(text, { name, relWords } = {}) {
  const hay = String(text == null ? '' : text);
  if (!hay) return false;
  const all = wordOccurrences(hay, name);
  if (!all.length) return false;

  const kin = [];
  for (const word of relWords || []) kin.push(...wordOccurrences(hay, word));
  if (!kin.length) return false;

  // A name being SPOKEN TO is not a name being described, so a vocative occurrence can never be the
  // head of an apposition. Without this, "Hi Paola, my mom is driving up" reads as the appositive
  // "Paola, my mom" — a greeting followed by a new clause, mistaken for one phrase. Only THIS
  // occurrence is disqualified: "Hi Paola, my mom Paola will be there" still binds on the second one,
  // which is what keeps an explicit identification winning over everything we merely inferred.
  const vocatives = vocativeSpans(hay);
  const names = all.filter((n) => !vocatives.some((v) => n.index < v.end && v.index < n.end));
  if (!names.length) return false;

  for (const n of names) {
    for (const k of kin) {
      if (n.index < k.end && k.index < n.end) return true; // the two are the same words
      if (k.end <= n.index) {
        const gap = n.index - k.end;
        if (gap <= MAX_GAP && APPOSITION_AFTER_RE.test(hay.slice(k.end, n.index))) return true;
      } else if (n.end <= k.index) {
        const gap = k.index - n.end;
        if (gap <= MAX_GAP && APPOSITION_BEFORE_RE.test(hay.slice(n.end, k.index))) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------- vocatives (who is being addressed)
// A capitalised token that can start a name. Two characters minimum, so the pronoun "I" is never read
// as one.
const NAME_TOKEN = "[A-Z][A-Za-z\\u00C0-\\u024F'\u2019-]+";

// Written as explicit case pairs rather than with the /i flag, because the NAME half of each pattern
// must stay case-SENSITIVE: "Hi paola" is not how a name is written, and /i would also let the pattern
// read an ordinary lowercase word as an addressee.
const GREETING = '(?:[Hh]i+|[Hh]ey+|[Hh]eya|[Hh]ello|[Hh]iya|[Dd]ear|[Yy]o|[Hh]ola|[Gg]ood (?:morning|afternoon|evening))';

// A short courtesy word that, followed by a capitalised name and a comma, is addressing that person:
// "Thanks Paola, my mom said…". The trailing comma is required — without it "Sorry Paola was late" is
// prose ABOUT Paola, not a greeting TO her.
const COURTESY = '(?:[Tt]hanks|[Tt]hank you|[Tt]hx|[Cc]heers|[Ss]orry|[Cc]ongrats|[Cc]ongratulations|[Mm]orning|[Oo]kay|[Oo]k|[Yy]es|[Nn]o|[Pp]lease)';

// A greeting at the start of the message or of any line, then the people greeted: "Hi Paola,",
// "Hi Ry & Paola", "Hey Ryan, sorry". The separator between greeting and name is whitespace and at
// most one comma — anything else ends the greeting, which is what keeps "Hello! My name is Flora" from
// reading "My" as an addressee.
const SALUTATION_RE = new RegExp(
  `(?:^|\\n)[ \\t]*${GREETING}\\b[ \\t]*,?[ \\t]*(${NAME_TOKEN}(?:[ \\t]*(?:&|and|,)[ \\t]*${NAME_TOKEN})*)`,
  'g',
);

const COURTESY_VOCATIVE_RE = new RegExp(`(?:^|[.!?\\n]\\s*|^\\s*)${COURTESY}[ \\t]+(${NAME_TOKEN})[ \\t]*,`, 'g');

/**
 * Every VOCATIVE in the message — each stretch of characters where the sender named the person they
 * are speaking to — as `[{name, index, end}, …]` in order of appearance.
 *
 * Deliberately narrow. This is one SIGNAL for identifying a participant, not a positional rule about
 * greetings: the thread's own handle already supplies the sender and the owner, and this fills the one
 * gap those cannot — an addressee who exists only in the words. A missed vocative costs nothing
 * (grammatical binding is the primary guard); a false one would suppress a real finding.
 *
 * @param {string} text
 * @returns {Array<{name:string,index:number,end:number}>}
 */
function vocativeSpans(text) {
  const hay = String(text == null ? '' : text);
  if (!hay) return [];
  const out = [];

  for (const m of hay.matchAll(SALUTATION_RE)) {
    // The capture can be a list ("Ry & Paola"), so each name is located within it individually.
    const listStart = m.index + m[0].length - m[1].length;
    const nameRe = new RegExp(NAME_TOKEN, 'g');
    for (const n of m[1].matchAll(nameRe)) {
      out.push({ name: n[0], index: listStart + n.index, end: listStart + n.index + n[0].length });
    }
  }
  for (const m of hay.matchAll(COURTESY_VOCATIVE_RE)) {
    const index = m.index + m[0].lastIndexOf(m[1]);
    out.push({ name: m[1], index, end: index + m[1].length });
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * The names this message ADDRESSES. "Hi Paola," → ["Paola"]; "Hi Ry & Paola" → ["Ry", "Paola"];
 * "Thanks Paola, my mom said…" → ["Paola"]. The name view of {@link vocativeSpans}.
 * @param {string} text
 * @returns {string[]}  in order of appearance, de-duplicated case-insensitively
 */
function addresseeNames(text) {
  const seen = new Set();
  const out = [];
  for (const { name } of vocativeSpans(text)) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

module.exports = {
  MAX_GAP,
  wordOccurrences,
  bindsToKinship,
  vocativeSpans,
  addresseeNames,
};
