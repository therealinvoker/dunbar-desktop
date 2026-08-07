#!/usr/bin/env node
// Release-notes generator (build-time). Runs from `predist:mac` (via `npm run gen:release-notes`)
// so every packaged build regenerates customer-facing notes for the CURRENT version.
//
// What it does, in order:
//   1. Read the version source-of-truth: dunbar-app/app.json → expo.version.
//   2. Collect highlights for that version:
//        a. If a curated override exists at release-notes/<version>.md, PARSE IT — a human polished
//           these, so they win outright (no git scraping).
//        b. Otherwise AUTO-DRAFT from conventional-commit subjects across dunbar-app + dunbar-desktop
//           since the previous released version: feat→New, fix→Fixed, perf→Improved. Everything else
//           (chore/test/refactor/docs/build/ci/style, `internal`-scoped, reverts, merges) is dropped,
//           then the `type(scope):` prefix is stripped and the subject humanized.
//   3. Write two outputs (idempotently — re-running for the same version REPLACES its entry, never
//      duplicates):
//        a. dunbar-website/public/releases.json — the canonical published contract (array of
//           { version, date, highlights, url }). Created if missing; skipped with a warning if the
//           website repo isn't a sibling checkout.
//        b. dunbar-desktop/release-notes/generated.json — a local, bundled copy of the current entry
//           (+ a precomputed `notesText`) that electron-builder reads to populate
//           releaseInfo.releaseNotes, and that main.js reads as a runtime fallback.
//
// Pure/deterministic helpers are exported for `node --test` (test/genReleaseNotes.test.js). The file
// only runs its main() when invoked directly.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

import releaseNotesLib from '../lib/releaseNotes.js';

const { NOTE_LIMIT, releasesUrlFor, selectTopHighlights, formatHighlightsText, normalizeType } =
  releaseNotesLib;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DESKTOP_DIR = path.join(__dirname, '..');
const APP_DIR = path.join(DESKTOP_DIR, '..', 'dunbar-app');
const WEBSITE_DIR = path.join(DESKTOP_DIR, '..', 'dunbar-website');
const APP_JSON = path.join(APP_DIR, 'app.json');
const OVERRIDE_DIR = path.join(DESKTOP_DIR, 'release-notes');
const GENERATED_JSON = path.join(OVERRIDE_DIR, 'generated.json');
const RELEASES_JSON = path.join(WEBSITE_DIR, 'public', 'releases.json');

// Conventional-commit types we surface, and how each maps to a customer-facing bucket.
const TYPE_MAP = { feat: 'new', fix: 'fixed', perf: 'improved' };
// Scopes we treat as internal (never shown to customers) even when the type would otherwise qualify.
const INTERNAL_SCOPES = new Set(['internal', 'ci', 'build', 'deps', 'release']);

// ── conventional-commit parsing ─────────────────────────────────────────────────────────────────

/**
 * Parse one commit subject into { type, scope, breaking, description }, or null if it isn't a
 * conventional-commit subject. e.g. "feat(circles): pin a You card" → type feat, scope circles.
 */
function parseCommitSubject(subject) {
  if (typeof subject !== 'string') return null;
  const m = subject.trim().match(/^([a-zA-Z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/);
  if (!m) return null;
  return {
    type: m[1].toLowerCase(),
    scope: m[2] ? m[2].trim().toLowerCase() : null,
    breaking: Boolean(m[3]),
    description: m[4].trim(),
  };
}

/** Capitalize, collapse whitespace, and drop a trailing period so a commit subject reads as a note. */
function humanize(description) {
  const text = String(description || '')
    .replace(/\s+/g, ' ')
    .replace(/[.\s]+$/, '')
    .trim();
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Turn a list of commits into ordered, de-duplicated highlights. Keeps only feat/fix/perf, drops
 * internal-scoped commits, humanizes the description, and de-dupes by (type + normalized text).
 *
 * Each entry may be a raw subject string (no platform attribution) or an object
 * `{ subject, platform }` where platform is 'iphone' | 'desktop'. When the same change lands in
 * BOTH repos we collapse it to a single highlight tagged as applying to both platforms (represented
 * by omitting the per-highlight `platform` field — absent means "both"). A highlight that only ever
 * came from one repo keeps that repo's platform tag.
 */
function commitsToHighlights(entries) {
  const byKey = new Map();
  const order = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const subject = typeof entry === 'string' ? entry : entry?.subject;
    const platform = typeof entry === 'string' ? undefined : entry?.platform;
    const parsed = parseCommitSubject(subject);
    if (!parsed) continue;
    const type = TYPE_MAP[parsed.type];
    if (!type) continue;
    if (parsed.scope && INTERNAL_SCOPES.has(parsed.scope)) continue;
    const text = humanize(parsed.description);
    if (!text) continue;
    const key = `${type}::${text.toLowerCase()}`;
    if (byKey.has(key)) {
      // Same change seen again: if it now comes from a different repo, it applies to both platforms,
      // so drop the single-platform tag (absent === both).
      const existing = byKey.get(key);
      if (platform && existing.platform && existing.platform !== platform) {
        delete existing.platform;
      }
      continue;
    }
    const highlight = { type, text };
    if (platform === 'iphone' || platform === 'desktop') highlight.platform = platform;
    byKey.set(key, highlight);
    order.push(highlight);
  }
  return order;
}

/**
 * Decide a release-level `platforms` array from its highlights. If every attributed highlight points
 * at the SAME single platform (and none are shared/untagged), the release shipped to just that
 * platform; otherwise it shipped to both. Defaults to both when nothing is attributed (e.g. curated
 * notes that don't tag platforms).
 */
function inferPlatforms(highlights) {
  const set = new Set();
  let hasShared = false;
  for (const h of Array.isArray(highlights) ? highlights : []) {
    if (h && (h.platform === 'iphone' || h.platform === 'desktop')) set.add(h.platform);
    else hasShared = true;
  }
  if (hasShared || set.size !== 1) return ['iphone', 'desktop'];
  return [...set];
}

// ── curated override parsing ────────────────────────────────────────────────────────────────────

/** Map a loose word to a customer-facing bucket, or null if it names no bucket. */
function typeFromWord(word) {
  const w = String(word || '').toLowerCase();
  if (/(new|add|feature|feat)/.test(w)) return 'new';
  if (/(fix|bug)/.test(w)) return 'fixed';
  if (/(improv|perf|enhanc|better|change|update)/.test(w)) return 'improved';
  return null;
}

/**
 * Map an explicit platform token to one of 'iphone' | 'desktop' | 'both', or null. Anchored on
 * purpose (exact word) so it only fires on deliberate tokens like `(desktop)` / a `## Desktop`
 * header, never on incidental words in a note's text.
 */
function platformFromWord(word) {
  const w = String(word || '').trim().toLowerCase();
  if (!w) return null;
  if (/^(iphone|ios|mobile|phone|app)$/.test(w)) return 'iphone';
  if (/^(desktop|mac|macos|electron)$/.test(w)) return 'desktop';
  if (/^(both|all|any)$/.test(w)) return 'both';
  return null;
}

/**
 * Parse a curated release-notes markdown file into highlights. Supports styles a human can mix:
 *   * Section headers — "## New" / "### Fixed" / "Improved" — followed by "- item" / "* item" lines.
 *   * Platform-scoped sections — "## Fixed (Desktop)" / "## New (iPhone)" or a bare "## Desktop"
 *     header — set the platform for the bullets that follow.
 *   * Inline-typed bullets — "- new: item" / "* fixed: item", optionally platform-scoped as
 *     "- new(iphone): item" / "- fixed(desktop): item".
 * Type words map loosely (new/added→new, fix/bug→fixed, improved/perf/better→improved). Platform
 * tokens are exact (iphone/ios/phone/app, desktop/mac, both/all). Bullets before any header default
 * to "improved" and "both" (absent per-highlight `platform` means both).
 */
function parseCuratedMarkdown(markdown) {
  const highlights = [];
  const seen = new Set();
  let currentType = 'improved';
  let currentPlatform = 'both';

  for (const rawLine of String(markdown || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const header = line.match(/^#{1,6}\s+(.*)$/);
    if (header) {
      let headerText = header[1].trim();
      let headerPlatform = null;
      const paren = headerText.match(/\(([^)]*)\)/);
      if (paren) {
        headerPlatform = platformFromWord(paren[1]);
        headerText = headerText.replace(/\([^)]*\)/, '').trim();
      }
      const mappedType = typeFromWord(headerText);
      const barePlatform = platformFromWord(headerText);
      if (mappedType) {
        currentType = mappedType;
        // A typed section resets platform: it applies to both unless it names one explicitly.
        currentPlatform = headerPlatform || 'both';
      } else if (headerPlatform || barePlatform) {
        currentPlatform = headerPlatform || barePlatform;
      }
      continue;
    }

    const bullet = line.match(/^[-*]\s+(.*)$/);
    if (!bullet) {
      // A bare, non-bullet line that names a section (e.g. "Fixed") still switches the bucket.
      const mapped = typeFromWord(line);
      if (mapped && line.split(/\s+/).length <= 2) currentType = mapped;
      continue;
    }

    let type = currentType;
    let platform = currentPlatform;
    let text = bullet[1].trim();
    const inline = text.match(/^([a-zA-Z]+)(?:\(([a-zA-Z]+)\))?\s*:\s*(.+)$/);
    if (inline) {
      const mappedType = typeFromWord(inline[1]);
      if (mappedType) {
        type = mappedType;
        if (inline[2]) {
          const mappedPlatform = platformFromWord(inline[2]);
          if (mappedPlatform) platform = mappedPlatform;
        }
        text = inline[3].trim();
      }
    }
    text = humanize(text);
    if (!text) continue;
    const key = `${type}::${text.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const highlight = { type: normalizeType(type), text };
    if (platform === 'iphone' || platform === 'desktop') highlight.platform = platform;
    highlights.push(highlight);
  }
  return highlights;
}

// ── git plumbing ────────────────────────────────────────────────────────────────────────────────

/** Run a git command in `cwd`, returning stdout (trimmed) or null on any failure. Read-only usage. */
function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function isGitRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return git(dir, ['rev-parse', '--is-inside-work-tree']) === 'true';
}

/**
 * Find the commit range covering "everything since the previous released version". There are no git
 * tags in these repos, so we locate release boundaries by their `chore(release): …` commits:
 *   * the release commit whose subject mentions `version` is the CURRENT boundary;
 *   * the NEXT older release commit is the PREVIOUS boundary → range is `<prev>..HEAD`.
 * If the current version has no release commit yet (building ahead of the bump), we diff since the
 * most recent release commit. Returns a git revision range string, or '' to mean "entire history".
 */
function previousReleaseRange(cwd, version) {
  const log = git(cwd, ['log', '--pretty=format:%H%x1f%s']);
  if (!log) return '';
  const releaseCommits = log
    .split('\n')
    .map((line) => {
      const [hash, subject = ''] = line.split('\x1f');
      return { hash, subject };
    })
    .filter((c) => /^\s*chore\(release\)/i.test(c.subject) || /^\s*release:/i.test(c.subject));

  if (!releaseCommits.length) return '';

  const currentIdx = releaseCommits.findIndex((c) => c.subject.includes(version));
  const boundary = currentIdx === -1 ? releaseCommits[0] : releaseCommits[currentIdx + 1];
  return boundary ? `${boundary.hash}..HEAD` : '';
}

/** Collect non-merge commit subjects for a repo since its previous release (see previousReleaseRange). */
function collectSubjects(cwd, version) {
  if (!isGitRepo(cwd)) return [];
  const range = previousReleaseRange(cwd, version);
  const args = ['log', '--no-merges', '--pretty=format:%s'];
  if (range) args.splice(1, 0, range);
  const out = git(cwd, args);
  return out ? out.split('\n').filter(Boolean) : [];
}

// ── version + assembly ──────────────────────────────────────────────────────────────────────────

/** Read expo.version from dunbar-app/app.json (the source of truth). Throws with a clear message. */
function readAppVersion() {
  if (!fs.existsSync(APP_JSON)) {
    throw new Error(
      `[gen-release-notes] source-of-truth not found at ${APP_JSON} — is dunbar-app a sibling checkout?`,
    );
  }
  const parsed = JSON.parse(fs.readFileSync(APP_JSON, 'utf8'));
  const version = parsed?.expo?.version;
  if (typeof version !== 'string' || !version.trim()) {
    throw new Error(`[gen-release-notes] expo.version missing or not a string in ${APP_JSON}.`);
  }
  return version.trim();
}

/** Local YYYY-MM-DD (release date stamped into the entry). */
function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Build the compact plain-text notes shown in the update dialog: the top N highlights grouped by
 * bucket, plus an "…and more" pointer to the website when the full list is longer.
 */
function buildNotesText(highlights, version) {
  const top = selectTopHighlights(highlights, NOTE_LIMIT);
  let text = formatHighlightsText(top);
  if (highlights.length > top.length) {
    const suffix = `…and more. See what's new at ${releasesUrlFor(version)}`;
    text = text ? `${text}\n\n${suffix}` : suffix;
  }
  return text;
}

/**
 * Idempotently upsert `entry` into a releases array: drop any existing entry for the same version,
 * append the new one, and sort newest-first by semver (falling back to date). Pure — returns a new
 * array and never mutates the input.
 */
function upsertRelease(releases, entry) {
  const rest = (Array.isArray(releases) ? releases : []).filter((r) => r && r.version !== entry.version);
  const next = [...rest, entry];
  next.sort((a, b) => compareVersionsDesc(a, b));
  return next;
}

/** Compare two release entries newest-first by semver, then by date, then version string. */
function compareVersionsDesc(a, b) {
  const cmp = compareSemver(b.version, a.version);
  if (cmp !== 0) return cmp;
  const da = String(a.date || '');
  const db = String(b.date || '');
  if (da !== db) return db.localeCompare(da);
  return String(b.version || '').localeCompare(String(a.version || ''));
}

/** Numeric-aware semver compare (a<b→-1, a>b→1). Non-numeric segments compare lexically. */
function compareSemver(a, b) {
  const pa = String(a || '').split('.');
  const pb = String(b || '').split('.');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = Number(pa[i]);
    const nb = Number(pb[i]);
    if (Number.isInteger(na) && Number.isInteger(nb)) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else {
      const sa = pa[i] || '';
      const sb = pb[i] || '';
      if (sa !== sb) return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Gather highlights for `version`: curated override wins, else auto-draft from git. Returns
 * { highlights, source } where source is 'curated' | 'auto' | 'empty'.
 */
function gatherHighlights(version, { appDir = APP_DIR, desktopDir = DESKTOP_DIR, overrideDir = OVERRIDE_DIR } = {}) {
  const overridePath = path.join(overrideDir, `${version}.md`);
  if (fs.existsSync(overridePath)) {
    const highlights = parseCuratedMarkdown(fs.readFileSync(overridePath, 'utf8'));
    return { highlights, source: 'curated', overridePath };
  }
  // Attribute each commit by the repo it came from: dunbar-app → iphone, dunbar-desktop → desktop.
  // commitsToHighlights collapses a change that landed in BOTH repos into a single, untagged (=both)
  // highlight.
  const entries = [
    ...collectSubjects(appDir, version).map((subject) => ({ subject, platform: 'iphone' })),
    ...collectSubjects(desktopDir, version).map((subject) => ({ subject, platform: 'desktop' })),
  ];
  const highlights = commitsToHighlights(entries);
  return { highlights, source: highlights.length ? 'auto' : 'empty' };
}

/**
 * Assemble the full release entry (the shape written to releases.json). `platforms` defaults to
 * whatever the highlights imply (both, unless every attributed highlight is a single platform), but
 * can be overridden explicitly by the caller.
 */
function buildReleaseEntry(version, highlights, { date = today(), platforms } = {}) {
  return {
    version,
    date,
    platforms: Array.isArray(platforms) && platforms.length ? platforms : inferPlatforms(highlights),
    highlights,
    url: releasesUrlFor(version),
  };
}

// ── main ──────────────────────────────────────────────────────────────────────────────────────

function main() {
  const version = readAppVersion();
  const { highlights, source, overridePath } = gatherHighlights(version);

  if (source === 'curated') {
    console.log(`[gen-release-notes] using curated override ${path.relative(DESKTOP_DIR, overridePath)} (${highlights.length} highlights).`);
  } else if (source === 'auto') {
    console.log(`[gen-release-notes] auto-drafted ${highlights.length} highlights for ${version} from conventional commits.`);
  } else {
    console.warn(
      `[gen-release-notes] WARNING: no curated override and no qualifying commits for ${version}. ` +
        `Writing an empty highlights list — add release-notes/${version}.md to curate.`,
    );
  }

  const entry = buildReleaseEntry(version, highlights);
  const notesText = buildNotesText(highlights, version);

  // (a) Canonical published contract — dunbar-website/public/releases.json.
  if (fs.existsSync(WEBSITE_DIR)) {
    let existing = [];
    if (fs.existsSync(RELEASES_JSON)) {
      try {
        existing = JSON.parse(fs.readFileSync(RELEASES_JSON, 'utf8'));
      } catch (err) {
        console.warn(`[gen-release-notes] could not parse existing ${RELEASES_JSON} (${err.message}); recreating.`);
        existing = [];
      }
    }
    const next = upsertRelease(existing, entry);
    fs.mkdirSync(path.dirname(RELEASES_JSON), { recursive: true });
    fs.writeFileSync(RELEASES_JSON, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`[gen-release-notes] upserted ${version} into ${path.relative(path.join(DESKTOP_DIR, '..'), RELEASES_JSON)} (${next.length} releases).`);
  } else {
    console.warn(
      `[gen-release-notes] dunbar-website not found at ${WEBSITE_DIR} — skipping releases.json. ` +
        `The desktop build still gets its notes; publish website notes from a full checkout.`,
    );
  }

  // (b) Local bundled copy for electron-builder + the runtime dialog fallback.
  fs.mkdirSync(OVERRIDE_DIR, { recursive: true });
  const generated = { ...entry, notesText, source, generatedAt: new Date().toISOString() };
  fs.writeFileSync(GENERATED_JSON, `${JSON.stringify(generated, null, 2)}\n`);
  console.log(`[gen-release-notes] wrote ${path.relative(DESKTOP_DIR, GENERATED_JSON)} (releaseNotes for electron-builder).`);

  if (notesText) console.log(`\n[gen-release-notes] releaseNotes preview:\n${notesText}\n`);
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
}

export {
  parseCommitSubject,
  humanize,
  commitsToHighlights,
  inferPlatforms,
  parseCuratedMarkdown,
  previousReleaseRange,
  readAppVersion,
  buildNotesText,
  upsertRelease,
  compareSemver,
  gatherHighlights,
  buildReleaseEntry,
  TYPE_MAP,
  INTERNAL_SCOPES,
};
