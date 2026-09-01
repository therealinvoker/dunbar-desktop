// Pure detection logic for the desktop Assistant "merge/update suggestion" surface.
//
// When a freshly-imported "New Friends" (intake) contact looks like it's really an EXISTING saved
// contact — same phone/email, the same name, or a one-typo-away name — Dunbar should offer to MERGE it
// into the existing card rather than leave a duplicate sitting in the New circle. This module owns the
// SIDE-EFFECT-FREE decision: given the people list it returns the intake→existing pairs worth
// suggesting, ranked. renderer.js turns each into an Accept(merge)/Dismiss row in "Recently updated";
// the actual merge is the app's proven `mergePeopleWithUndo` (routed via the write bridge).
//
// Matching mirrors the app's own duplicate engine (dunbar-app/src/data/repository.ts:
// normalizeFullName / nameShape / isNearNameMatch, and format.ts withinOneEdit) so the desktop suggests
// exactly what the app's "Clean up contacts" screen would — kept in lockstep by test/mergeSuggestions.test.js.
//
// UMD shim: attaches to `window.DunbarMergeSuggestions` in the Electron chrome (loaded via <script>
// before renderer.js) and to `module.exports` under Node for the tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DunbarMergeSuggestions = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  /** The circle key intake ("New Friends") contacts live in — mirrors app INTAKE_CIRCLE_KEY. */
  const INTAKE_CIRCLE_KEY = 'new';

  /** Cap on suggestions returned, keeping the section readable (high-confidence lead). */
  const MERGE_SUGGESTIONS_MAX = 20;

  /** Trim + collapse whitespace + lowercase a full name — mirrors app `normalizeFullName`. */
  function normalizeFullName(name) {
    return String(name || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  }

  /**
   * Break a display name into comparable alphabetic tokens (accents stripped, lowercased, letters-only),
   * reordering a `Last, First` comma form and dropping a trailing " @ place"/parenthetical qualifier —
   * a pragmatic mirror of the app's `nameTokens`.
   */
  function nameTokens(raw) {
    let s = String(raw || '').trim();
    if (!s) return [];
    // Strip a trailing " @ location" or "(qualifier)" the importers sometimes append.
    s = s.replace(/\s*[@(].*$/u, '').trim();
    // "Finnegan, Tara" → "Tara Finnegan"
    if (s.includes(',')) {
      const [last, ...rest] = s.split(',');
      const first = rest.join(' ').trim();
      if (first) s = `${first} ${last}`.trim();
    }
    return s
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/\P{L}+/gu, ''))
      .filter(Boolean);
  }

  /** Comparable name shape — token list + order-independent sorted key + multiword flag. */
  function nameShape(name) {
    const tokens = nameTokens(name);
    return {
      tokens,
      compact: tokens.join(''),
      sorted: [...tokens].sort().join(''),
      multiword: tokens.length >= 2,
    };
  }

  /** True when `a` and `b` are within a single edit (insert/delete/substitute) — mirrors `withinOneEdit`. */
  function withinOneEdit(a, b) {
    if (a === b) return true;
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > 1) return false;
    if (la === lb) {
      let diffs = 0;
      for (let i = 0; i < la; i += 1) {
        if (a[i] !== b[i]) {
          diffs += 1;
          if (diffs > 1) return false;
        }
      }
      return true;
    }
    const short = la < lb ? a : b;
    const long = la < lb ? b : a;
    let i = 0;
    let j = 0;
    let edited = false;
    while (i < short.length && j < long.length) {
      if (short[i] === long[j]) {
        i += 1;
        j += 1;
      } else {
        if (edited) return false;
        edited = true;
        j += 1;
      }
    }
    return true;
  }

  /**
   * True when two multiword names differ by exactly one near-miss token (e.g. "Jon Smith" ⇄ "John Smith"),
   * same token count, the differing token distinctive (≥4 chars) and within one edit — mirrors the app's
   * `isNearNameMatch`. Identical names return false here (they're caught by the exact pass instead).
   */
  function isNearNameMatch(a, b) {
    if (!a.multiword || !b.multiword) return false;
    if (a.tokens.length !== b.tokens.length) return false;
    const ta = [...a.tokens].sort();
    const tb = [...b.tokens].sort();
    let diffIndex = -1;
    for (let i = 0; i < ta.length; i += 1) {
      if (ta[i] !== tb[i]) {
        if (diffIndex !== -1) return false;
        diffIndex = i;
      }
    }
    if (diffIndex === -1) return false;
    const x = ta[diffIndex];
    const y = tb[diffIndex];
    if (Math.max(x.length, y.length) < 4) return false;
    return withinOneEdit(x, y);
  }

  /** Does this name carry at least one real letter (not just digits/punctuation like a bare number)? */
  function hasHumanName(name) {
    return /\p{L}/u.test(String(name || ''));
  }

  /**
   * PURE: find intake→existing merge suggestions.
   *
   * @param {Array<{ id: string, name?: string, circle?: string, photoUri?: string, identities?: string[] }>} people
   *   `identities` = pre-normalized strong-identity keys ("phone:<last10>", "email:<lower>") for the
   *   person's primary phone/email PLUS every contact_point, so a match on a friend's SECOND number
   *   counts. Built by the caller (appdb) so this module stays free of phone/email normalization.
   * @param {{ intakeCircleKey?: string, cap?: number }} [opts]
   * @returns {Array<{ intakeId, intakeName, intakePhotoUri, matchId, matchName, matchPhotoUri, confidence: 'high'|'low', reason: string }>}
   */
  function findMergeSuggestions(people, opts) {
    const intakeKey = (opts && opts.intakeCircleKey) || INTAKE_CIRCLE_KEY;
    const cap = opts && Number.isFinite(opts.cap) ? opts.cap : MERGE_SUGGESTIONS_MAX;
    const list = Array.isArray(people) ? people.filter((p) => p && p.id) : [];

    const existing = list.filter((p) => p.circle !== intakeKey);
    const intake = list.filter((p) => p.circle === intakeKey && hasHumanName(p.name));
    if (intake.length === 0 || existing.length === 0) return [];

    // Index existing people by strong identity (first writer wins) and by exact normalized full name.
    const byIdentity = new Map();
    const byExactName = new Map();
    const existingShapes = [];
    for (const p of existing) {
      for (const key of Array.isArray(p.identities) ? p.identities : []) {
        if (key && !byIdentity.has(key)) byIdentity.set(key, p);
      }
      const norm = normalizeFullName(p.name);
      if (norm && !byExactName.has(norm)) byExactName.set(norm, p);
      const shape = nameShape(p.name);
      if (shape.multiword) existingShapes.push({ person: p, shape });
    }

    const out = [];
    const seenPairs = new Set();
    for (const p of intake) {
      let match = null;
      let confidence = null;
      let reason = '';

      // 1) STRONG — shared phone/email identity.
      for (const key of Array.isArray(p.identities) ? p.identities : []) {
        const hit = byIdentity.get(key);
        if (hit && hit.id !== p.id) {
          match = hit;
          confidence = 'high';
          reason = key.startsWith('email:') ? 'Same email' : 'Same phone number';
          break;
        }
      }

      // 2) STRONG — exact normalized full name.
      if (!match) {
        const hit = byExactName.get(normalizeFullName(p.name));
        if (hit && hit.id !== p.id) {
          match = hit;
          confidence = 'high';
          reason = 'Same name';
        }
      }

      // 3) WEAK — one-typo-away name (needs manual confirm).
      if (!match) {
        const shape = nameShape(p.name);
        if (shape.multiword) {
          for (const cand of existingShapes) {
            if (cand.person.id === p.id) continue;
            if (isNearNameMatch(shape, cand.shape)) {
              match = cand.person;
              confidence = 'low';
              reason = 'Similar name';
              break;
            }
          }
        }
      }

      if (!match) continue;
      const pairKey = `${p.id}→${match.id}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      out.push({
        intakeId: p.id,
        intakeName: String(p.name || '').trim(),
        intakePhotoUri: p.photoUri || null,
        matchId: match.id,
        matchName: String(match.name || '').trim(),
        matchPhotoUri: match.photoUri || null,
        confidence,
        reason,
      });
    }

    out.sort((a, b) => {
      if (a.confidence !== b.confidence) return a.confidence === 'high' ? -1 : 1;
      return a.intakeName.localeCompare(b.intakeName);
    });
    return cap >= 0 ? out.slice(0, cap) : out;
  }

  /** Stable per-suggestion dismissal key — the intake+match pair, so a dismiss sticks per duplicate. */
  function mergeDismissalSignature(entry) {
    const a = String((entry && entry.intakeId) || '').trim();
    const b = String((entry && entry.matchId) || '').trim();
    return `${a}→${b}`;
  }

  /** One-line label for a suggestion row: "Stacie Mori may already be a friend". */
  function mergeSuggestionLine(entry) {
    const name = String((entry && entry.intakeName) || '').trim() || 'A new contact';
    return `${name} may already be a friend`;
  }

  return {
    INTAKE_CIRCLE_KEY,
    MERGE_SUGGESTIONS_MAX,
    normalizeFullName,
    nameTokens,
    nameShape,
    withinOneEdit,
    isNearNameMatch,
    hasHumanName,
    findMergeSuggestions,
    mergeDismissalSignature,
    mergeSuggestionLine,
  };
});
