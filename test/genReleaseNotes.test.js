'use strict';

// Unit tests for the release-notes generator (scripts/gen-release-notes.mjs):
//   * conventional-commit parsing (parseCommitSubject),
//   * humanizing (humanize),
//   * filtering + mapping + de-duping into highlights (commitsToHighlights),
//   * curated-override markdown parsing (parseCuratedMarkdown) and its precedence (gatherHighlights),
//   * the idempotent, semver-sorted upsert into releases.json (upsertRelease),
//   * compact notification text with the cap + "…and more" pointer (buildNotesText).
// The generator is ESM; these CJS tests load it with dynamic import(). Nothing here touches git or
// the real repos — commit subjects and markdown are passed in as fixtures — so it runs under plain
// `node --test`.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gen = () => import('../scripts/gen-release-notes.mjs');

// ── parseCommitSubject ────────────────────────────────────────────────────────────────────────

test('parseCommitSubject: type + scope + description', async () => {
  const { parseCommitSubject } = await gen();
  assert.deepEqual(parseCommitSubject('feat(circles): pin a You card atop the Inner circle'), {
    type: 'feat',
    scope: 'circles',
    breaking: false,
    description: 'pin a You card atop the Inner circle',
  });
});

test('parseCommitSubject: no scope, and breaking marker', async () => {
  const { parseCommitSubject } = await gen();
  assert.deepEqual(parseCommitSubject('fix: keep search visible'), {
    type: 'fix',
    scope: null,
    breaking: false,
    description: 'keep search visible',
  });
  assert.equal(parseCommitSubject('feat(api)!: drop v1').breaking, true);
});

test('parseCommitSubject: non-conventional subjects return null', async () => {
  const { parseCommitSubject } = await gen();
  assert.equal(parseCommitSubject('Revert "feat(x): y"'), null);
  assert.equal(parseCommitSubject('Merge branch main'), null);
  assert.equal(parseCommitSubject('just a plain message'), null);
  assert.equal(parseCommitSubject(''), null);
});

// ── humanize ──────────────────────────────────────────────────────────────────────────────────

test('humanize: capitalizes, trims trailing period, collapses whitespace', async () => {
  const { humanize } = await gen();
  assert.equal(humanize('send a photo from the composer.'), 'Send a photo from the composer');
  assert.equal(humanize('  keep   search   visible  '), 'Keep search visible');
  assert.equal(humanize(''), '');
});

// ── commitsToHighlights ──────────────────────────────────────────────────────────────────────

test('commitsToHighlights: maps feat/fix/perf → new/fixed/improved and drops the rest', async () => {
  const { commitsToHighlights } = await gen();
  const highlights = commitsToHighlights([
    'feat(compose): send a photo/video from the desktop composer',
    'fix(search): keep global search visible after a tab is opened',
    'perf(sync): skip an unchanged sync download',
    'chore(release): 1.4.14',
    'test(sync): pin restored_at propagation',
    'refactor(compose): extract a shared field',
    'docs(readme): update instructions',
    'build(ci): bump node',
    'ci: tweak workflow',
    'style(where): softer basemap',
  ]);
  assert.deepEqual(highlights, [
    { type: 'new', text: 'Send a photo/video from the desktop composer' },
    { type: 'fixed', text: 'Keep global search visible after a tab is opened' },
    { type: 'improved', text: 'Skip an unchanged sync download' },
  ]);
});

test('commitsToHighlights: drops internal/ci/build/deps/release-scoped commits', async () => {
  const { commitsToHighlights } = await gen();
  const highlights = commitsToHighlights([
    'feat(internal): wire a debug-only probe',
    'fix(deps): bump a transitive package',
    'feat(circles): pick the member sort from a dropdown',
  ]);
  assert.deepEqual(highlights, [
    { type: 'new', text: 'Pick the member sort from a dropdown' },
  ]);
});

test('commitsToHighlights: de-dupes the same change landing in both repos', async () => {
  const { commitsToHighlights } = await gen();
  const highlights = commitsToHighlights([
    'feat(messages): send a photo/video through the macOS Messages bridge',
    'feat(messages): Send a photo/video through the macOS Messages bridge', // case-different dupe
  ]);
  assert.equal(highlights.length, 1);
});

// ── commitsToHighlights: platform attribution ────────────────────────────────────────────────

test('commitsToHighlights: attributes highlights to iphone/desktop by source repo', async () => {
  const { commitsToHighlights } = await gen();
  const highlights = commitsToHighlights([
    { subject: 'feat(circles): pin a You card', platform: 'iphone' },
    { subject: 'fix(appearance): follow the system light/dark theme', platform: 'desktop' },
  ]);
  assert.deepEqual(highlights, [
    { type: 'new', text: 'Pin a You card', platform: 'iphone' },
    { type: 'fixed', text: 'Follow the system light/dark theme', platform: 'desktop' },
  ]);
});

test('commitsToHighlights: a change in BOTH repos collapses to one untagged (=both) highlight', async () => {
  const { commitsToHighlights } = await gen();
  const highlights = commitsToHighlights([
    { subject: 'feat(sync): shared circles auto-join across devices', platform: 'iphone' },
    { subject: 'feat(sync): shared circles auto-join across devices', platform: 'desktop' },
  ]);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0].text, 'Shared circles auto-join across devices');
  assert.ok(!('platform' in highlights[0]), 'seen in both repos → no single-platform tag (both)');
});

test('commitsToHighlights: bare string subjects stay untagged (back-compat)', async () => {
  const { commitsToHighlights } = await gen();
  const highlights = commitsToHighlights(['feat(x): a plain feature']);
  assert.deepEqual(highlights, [{ type: 'new', text: 'A plain feature' }]);
});

// ── inferPlatforms ────────────────────────────────────────────────────────────────────────────

test('inferPlatforms: single-platform release vs both', async () => {
  const { inferPlatforms } = await gen();
  assert.deepEqual(inferPlatforms([{ type: 'new', text: 'a', platform: 'iphone' }]), ['iphone']);
  assert.deepEqual(inferPlatforms([{ type: 'fixed', text: 'b', platform: 'desktop' }]), ['desktop']);
  assert.deepEqual(
    inferPlatforms([
      { type: 'new', text: 'a', platform: 'iphone' },
      { type: 'fixed', text: 'b', platform: 'desktop' },
    ]),
    ['iphone', 'desktop'],
  );
  // A shared/untagged highlight means the release is not single-platform.
  assert.deepEqual(
    inferPlatforms([
      { type: 'new', text: 'a', platform: 'iphone' },
      { type: 'fixed', text: 'b' },
    ]),
    ['iphone', 'desktop'],
  );
  assert.deepEqual(inferPlatforms([]), ['iphone', 'desktop']);
});

// ── parseCuratedMarkdown ─────────────────────────────────────────────────────────────────────

test('parseCuratedMarkdown: section headers set the bucket', async () => {
  const { parseCuratedMarkdown } = await gen();
  const md = [
    '## New',
    '- Send a photo or video from the composer',
    '## Fixed',
    '- Global search stays visible',
    '- Merged contacts stop reappearing',
    '## Improved',
    '- Unchanged syncs skip the big download',
  ].join('\n');
  assert.deepEqual(parseCuratedMarkdown(md), [
    { type: 'new', text: 'Send a photo or video from the composer' },
    { type: 'fixed', text: 'Global search stays visible' },
    { type: 'fixed', text: 'Merged contacts stop reappearing' },
    { type: 'improved', text: 'Unchanged syncs skip the big download' },
  ]);
});

test('parseCuratedMarkdown: inline "type: text" overrides the current section', async () => {
  const { parseCuratedMarkdown } = await gen();
  const md = ['## New', '- fixed: a straggler bug', '- a real feature'].join('\n');
  assert.deepEqual(parseCuratedMarkdown(md), [
    { type: 'fixed', text: 'A straggler bug' },
    { type: 'new', text: 'A real feature' },
  ]);
});

test('parseCuratedMarkdown: inline "type(platform): text" tags the platform', async () => {
  const { parseCuratedMarkdown } = await gen();
  const md = [
    '## New',
    '- new(iphone): send audio in Messages',
    '- fixed(desktop): follow the system appearance',
    '- a shared change',
  ].join('\n');
  assert.deepEqual(parseCuratedMarkdown(md), [
    { type: 'new', text: 'Send audio in Messages', platform: 'iphone' },
    { type: 'fixed', text: 'Follow the system appearance', platform: 'desktop' },
    { type: 'new', text: 'A shared change' },
  ]);
});

test('parseCuratedMarkdown: platform-scoped section headers apply to their bullets', async () => {
  const { parseCuratedMarkdown } = await gen();
  const md = [
    '## Fixed (Desktop)',
    '- location names resolve correctly',
    '## Fixed',
    '- a cross-platform fix',
  ].join('\n');
  assert.deepEqual(parseCuratedMarkdown(md), [
    { type: 'fixed', text: 'Location names resolve correctly', platform: 'desktop' },
    // A plain typed header resets the platform back to both (untagged).
    { type: 'fixed', text: 'A cross-platform fix' },
  ]);
});

// ── gatherHighlights: curated override wins ──────────────────────────────────────────────────

test('gatherHighlights: a curated <version>.md wins over git auto-draft', async () => {
  const { gatherHighlights } = await gen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relnotes-'));
  try {
    fs.writeFileSync(path.join(dir, '9.9.9.md'), '## New\n- A polished, human-written note\n');
    const res = gatherHighlights('9.9.9', { overrideDir: dir, appDir: dir, desktopDir: dir });
    assert.equal(res.source, 'curated');
    assert.deepEqual(res.highlights, [{ type: 'new', text: 'A polished, human-written note' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── upsertRelease: idempotent + sorted ───────────────────────────────────────────────────────

test('upsertRelease: replaces the same version rather than duplicating, newest-first', async () => {
  const { upsertRelease } = await gen();
  let releases = [];
  releases = upsertRelease(releases, { version: '1.4.13', date: '2026-07-24', highlights: [] });
  releases = upsertRelease(releases, { version: '1.4.14', date: '2026-08-06', highlights: [{ type: 'new', text: 'v1' }] });
  // Re-run for the same version with different content: replaces, does not duplicate.
  releases = upsertRelease(releases, { version: '1.4.14', date: '2026-08-06', highlights: [{ type: 'new', text: 'v2' }] });

  assert.equal(releases.length, 2);
  assert.deepEqual(releases.map((r) => r.version), ['1.4.14', '1.4.13']); // semver desc
  assert.equal(releases[0].highlights[0].text, 'v2');
});

test('upsertRelease: does not mutate the input array', async () => {
  const { upsertRelease } = await gen();
  const input = [{ version: '1.0.0', date: '2026-01-01', highlights: [] }];
  const out = upsertRelease(input, { version: '1.1.0', date: '2026-02-01', highlights: [] });
  assert.equal(input.length, 1);
  assert.equal(out.length, 2);
});

test('buildReleaseEntry: infers platforms from highlights and keeps the published shape', async () => {
  const { buildReleaseEntry } = await gen();
  const entry = buildReleaseEntry('1.4.14', [{ type: 'new', text: 'A desktop-only thing', platform: 'desktop' }], {
    date: '2026-08-06',
  });
  assert.deepEqual(entry, {
    version: '1.4.14',
    date: '2026-08-06',
    platforms: ['desktop'],
    highlights: [{ type: 'new', text: 'A desktop-only thing', platform: 'desktop' }],
    url: 'https://thedunbar.app/releases#1.4.14',
  });
  // An explicit override wins over inference.
  const both = buildReleaseEntry('1.4.14', [{ type: 'new', text: 'x', platform: 'desktop' }], {
    date: '2026-08-06',
    platforms: ['iphone', 'desktop'],
  });
  assert.deepEqual(both.platforms, ['iphone', 'desktop']);
});

test('compareSemver: numeric-aware ordering', async () => {
  const { compareSemver } = await gen();
  assert.equal(compareSemver('1.4.2', '1.4.10'), -1); // 2 < 10 numerically (not lexically)
  assert.equal(compareSemver('1.4.14', '1.4.14'), 0);
  assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
});

// ── buildNotesText: cap + "…and more" ────────────────────────────────────────────────────────

test('buildNotesText: groups, caps at NOTE_LIMIT, and appends the website pointer when longer', async () => {
  const { buildNotesText } = await gen();
  const highlights = [];
  for (let i = 1; i <= 8; i++) highlights.push({ type: 'new', text: `Feature ${i}` });
  const text = buildNotesText(highlights, '1.4.14');
  assert.match(text, /^New\n/);
  assert.match(text, /• Feature 1/);
  assert.match(text, /• Feature 6/);
  assert.doesNotMatch(text, /Feature 7/); // capped at 6
  assert.match(text, /…and more\. See what's new at https:\/\/thedunbar\.app\/releases#1\.4\.14/);
});

test('buildNotesText: no "…and more" when everything fits', async () => {
  const { buildNotesText } = await gen();
  const text = buildNotesText([{ type: 'fixed', text: 'One small fix' }], '1.4.14');
  assert.equal(text, 'Fixed\n• One small fix');
});
