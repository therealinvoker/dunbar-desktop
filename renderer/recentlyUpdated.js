// Pure decision logic for the desktop Assistant "Recently updated" section.
//
// Completed Assistant friend-updates (a friend fills in the private link the assistant sent, OR a
// texted/vCard answer the user accepts) stamp `people.info_updated_at` in the app DB. This module owns
// the SIDE-EFFECT-FREE parts of surfacing "who recently responded" in the Assistant chrome:
//   - the "was this updated within the recency window?" decision (mirrors the app's pure
//     `isRecentlyUpdated` in dunbar-app/src/lib/new-and-updated.ts — the SAME 7-day window the
//     "New and Updated" intake surfacing uses), and
//   - selecting + ranking the rows (most-recently-updated first, capped), and
//   - the friendly relative-time + count copy.
//
// It is intentionally free of DOM/IPC so it can be unit-tested under `node --test`. renderer.js reads
// the people list from the app DB mirror (list-recently-updated → appdb.listRecentlyUpdatedPeople) and
// wires these results into the `#assistant-recently-updated` list; this file decides WHAT to show.
//
// UMD shim: attaches to `window.DunbarRecentlyUpdated` in the Electron chrome (loaded via <script>
// before renderer.js) and to `module.exports` under Node for the tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DunbarRecentlyUpdated = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const DAY_MS = 24 * 60 * 60 * 1000;

  /**
   * How long a friend stays in "Recently updated" after their info was updated. Deliberately the SAME
   * 7-day window the app's intake age-out + "New and Updated" surfacing uses (dunbar-app
   * NEW_UPDATE_RECENCY_DAYS = NEW_CIRCLE_MAX_AGE_DAYS), so a completed friend-update shows here for
   * exactly as long as it surfaces in "New and Updated".
   */
  const RECENTLY_UPDATED_RECENCY_DAYS = 7;

  /** Cap on how many rows the section renders (most-recent first). Keeps the panel readable. */
  const RECENTLY_UPDATED_MAX = 12;

  /**
   * PURE: was this person's info updated within the recency window? Mirrors the app's `isRecentlyUpdated`
   * — visible while within `maxAgeDays` (inclusive boundary) and dropped once strictly older. A
   * missing/non-finite stamp is "not updated" so bad data never surfaces someone; a future stamp counts
   * as recent (clock-skew tolerant).
   */
  function isRecentlyUpdated(infoUpdatedAt, now, maxAgeDays) {
    const days = Number.isFinite(maxAgeDays) ? maxAgeDays : RECENTLY_UPDATED_RECENCY_DAYS;
    const at = Number(infoUpdatedAt);
    if (infoUpdatedAt == null || !Number.isFinite(at)) return false;
    return now - at <= days * DAY_MS;
  }

  /**
   * PURE: a stable per-item dismissal key for a recently-updated row — the person PLUS the exact
   * update stamp (`personId:infoUpdatedAt`). Keying on the stamp (not just the person) is what makes
   * dismissal PER-UPDATE: acknowledging Jon's current update remembers THIS stamp, but a LATER
   * friend-update re-stamps `info_request_answered_at` to a new value → a new signature → the row
   * re-surfaces. A missing personId/stamp degrades to a deterministic (if weaker) key rather than
   * throwing, so a dismiss click is always recorded.
   */
  function dismissalSignature(entry) {
    const personId = String((entry && entry.personId) || '').trim();
    const at = Number(entry && entry.infoUpdatedAt) || 0;
    return `${personId}:${at}`;
  }

  /**
   * PURE: the "recently updated" rows to render — every person whose `infoUpdatedAt` is within the
   * window, sorted most-recent first and capped. Never mutates the input. Rows without a finite
   * `infoUpdatedAt` are dropped by the recency check. When `isDismissed` is supplied, rows the user
   * has already acknowledged (its signature) are filtered out BEFORE the cap, so a dismissed row never
   * takes a visible slot and the count copy reflects only what's shown.
   * @param {Array<{ personId?: string, name?: string, infoUpdatedAt?: number, photoUri?: string }>} people
   * @param {number} now
   * @param {number} [maxAgeDays]
   * @param {number} [cap]
   * @param {(entry: object) => boolean} [isDismissed]  predicate: has this row been dismissed?
   */
  function selectRecentlyUpdated(people, now, maxAgeDays, cap, isDismissed) {
    const limit = Number.isFinite(cap) ? cap : RECENTLY_UPDATED_MAX;
    const dismissed = typeof isDismissed === 'function' ? isDismissed : () => false;
    const list = (Array.isArray(people) ? people : []).filter((p) =>
      p && isRecentlyUpdated(p.infoUpdatedAt, now, maxAgeDays) && !dismissed(p),
    );
    list.sort((a, b) => (Number(b.infoUpdatedAt) || 0) - (Number(a.infoUpdatedAt) || 0));
    return limit >= 0 ? list.slice(0, limit) : list;
  }

  /** The friend's display label — the stored name, else a neutral fallback (never a raw handle). */
  function displayName(entry) {
    const name = String((entry && entry.name) || '').trim();
    return name || 'A friend';
  }

  /** "1 friend" / "N friends" — count-aware summary for the section's intro/aria copy. */
  function recentlyUpdatedSummary(entries) {
    const n = Array.isArray(entries) ? entries.length : 0;
    if (n === 0) return 'No recent updates';
    return `${n} ${n === 1 ? 'friend' : 'friends'} updated their details recently`;
  }

  /**
   * A friendly relative time for a "recently updated" row ("Just now", "3 hours ago", "2 days ago", else
   * a date). Matches the "updated friends" footer's formatUpdatedFriendWhen wording so the two lists read
   * as one family. `now` is a parameter so the copy is deterministic under test.
   */
  function formatUpdatedWhen(at, now) {
    const ts = Number(at) || 0;
    if (!ts) return '';
    const ref = Number.isFinite(now) ? now : Date.now();
    const diff = ref - ts;
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    if (diff < minute) return 'Just now';
    if (diff < hour) {
      const m = Math.floor(diff / minute);
      return `${m} minute${m === 1 ? '' : 's'} ago`;
    }
    if (diff < day) {
      const h = Math.floor(diff / hour);
      return `${h} hour${h === 1 ? '' : 's'} ago`;
    }
    if (diff < 7 * day) {
      const d = Math.floor(diff / day);
      return `${d} day${d === 1 ? '' : 's'} ago`;
    }
    try {
      return new Date(ts).toLocaleDateString();
    } catch {
      return '';
    }
  }

  /**
   * One line for a recently-updated row: "Sam updated their birthday" — the detail that changed, never
   * its value.
   *
   * The field phrase is passed IN rather than derived here, because the nouns ("address", "phone
   * number") are the review surface's vocabulary and belong in one place; this module stays free of that
   * dependency and the two lists are guaranteed to word the same update identically.
   *
   * Falls back to the anonymous "their details" when no phrase is supplied — which covers rows answered
   * before the field was recorded, so nothing that used to render stops rendering.
   *
   * @param {object} entry
   * @param {string} [fieldsPhrase]  e.g. "birthday" or "address and birthday"
   */
  function recentlyUpdatedLine(entry, fieldsPhrase) {
    const phrase = String(fieldsPhrase || '').trim();
    return `${displayName(entry)} updated their ${phrase || 'details'}`;
  }

  return {
    DAY_MS,
    RECENTLY_UPDATED_RECENCY_DAYS,
    RECENTLY_UPDATED_MAX,
    isRecentlyUpdated,
    dismissalSignature,
    selectRecentlyUpdated,
    displayName,
    recentlyUpdatedSummary,
    formatUpdatedWhen,
    recentlyUpdatedLine,
  };
});
