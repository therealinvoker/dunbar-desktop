'use strict';

// Shared, dependency-free release-notes helpers used by BOTH sides of the feature:
//   * scripts/gen-release-notes.mjs (build time) — turns highlights into the plain-text
//     `releaseNotes` string that electron-builder bakes into latest-mac.yml, and
//   * main.js (runtime) — turns the update's notes into the text shown in the
//     "A Dunbar update is ready" dialog.
// Keeping the formatting in one place means the notification the user sees is byte-for-byte
// what the build produced. Pure functions only (no Electron / fs), so it unit-tests under
// plain `node --test`.

// The public releases page. The updater dialog's "See what's new" button and the generator's
// "…and more" footer both point here; the per-version anchor (#<version>) lines up with the
// id="<version>" sections rendered by dunbar-website/public/releases.html.
const RELEASES_BASE_URL = 'https://thedunbar.app/releases';

// The three customer-facing buckets. `type` values in releases.json map 1:1 to these labels;
// TYPE_ORDER is the order they render in (new features first, then improvements, then fixes).
const TYPE_LABEL = { new: 'New', improved: 'Improved', fixed: 'Fixed' };
const TYPE_ORDER = ['new', 'improved', 'fixed'];

// How many highlights the compact update dialog shows before collapsing to "…and more".
// The full list always lives on the website; the notification stays skimmable.
const NOTE_LIMIT = 6;

/** The canonical per-version deep link, e.g. https://thedunbar.app/releases#1.4.14. */
function releasesUrlFor(version) {
  const v = typeof version === 'string' ? version.trim() : '';
  return v ? `${RELEASES_BASE_URL}#${v}` : RELEASES_BASE_URL;
}

/** Normalize an unknown highlight type to one of the three known buckets (default: improved). */
function normalizeType(type) {
  return Object.prototype.hasOwnProperty.call(TYPE_LABEL, type) ? type : 'improved';
}

/**
 * Order highlights new→improved→fixed and (optionally) cap the total, so the notification can
 * show the most exciting items first without exceeding `limit`. Stable within each bucket.
 */
function selectTopHighlights(highlights, limit) {
  const buckets = { new: [], improved: [], fixed: [] };
  for (const h of Array.isArray(highlights) ? highlights : []) {
    if (h && typeof h.text === 'string' && h.text.trim()) {
      buckets[normalizeType(h.type)].push({ type: normalizeType(h.type), text: h.text.trim() });
    }
  }
  const ordered = [...buckets.new, ...buckets.improved, ...buckets.fixed];
  return typeof limit === 'number' && limit > 0 ? ordered.slice(0, limit) : ordered;
}

/**
 * Render highlights into grouped, plain-text bullets suitable for a native message-box `detail`:
 *
 *   New
 *   • …
 *
 *   Fixed
 *   • …
 *
 * Groups appear in TYPE_ORDER; a group is omitted entirely when it has no items. Returns '' for
 * an empty/invalid list so callers can cleanly fall back to a generic message.
 */
function formatHighlightsText(highlights) {
  const list = selectTopHighlights(highlights, 0);
  if (!list.length) return '';
  const blocks = [];
  for (const type of TYPE_ORDER) {
    const items = list.filter((h) => h.type === type).map((h) => `• ${h.text}`);
    if (items.length) blocks.push([TYPE_LABEL[type], ...items].join('\n'));
  }
  return blocks.join('\n\n');
}

/**
 * Decide what "what's new" text to show for a just-downloaded update.
 *   1. Prefer the feed's own notes (electron-updater `UpdateInfo.releaseNotes`), which describe the
 *      version being installed — this is the correct, always-current source in a real build.
 *   2. Fall back to the locally-bundled generated notes, but ONLY when they match the update's
 *      version (so we never show stale notes for a different release).
 *   3. Otherwise return '' and let the caller show the plain "restart to finish" message.
 */
function resolveNotesText(updateInfo, local) {
  const fromFeed =
    updateInfo && typeof updateInfo.releaseNotes === 'string' ? updateInfo.releaseNotes.trim() : '';
  if (fromFeed) return fromFeed;

  const updateVersion = updateInfo && updateInfo.version;
  if (local && local.version && updateVersion && local.version === updateVersion) {
    if (typeof local.notesText === 'string' && local.notesText.trim()) return local.notesText.trim();
    if (Array.isArray(local.highlights)) return formatHighlightsText(local.highlights);
  }
  return '';
}

module.exports = {
  RELEASES_BASE_URL,
  TYPE_LABEL,
  TYPE_ORDER,
  NOTE_LIMIT,
  releasesUrlFor,
  normalizeType,
  selectTopHighlights,
  formatHighlightsText,
  resolveNotesText,
};
