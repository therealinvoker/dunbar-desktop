'use strict';

// Unit tests for lib/linkedinGeoScrape — the DESKTOP LinkedIn geo-search + enrichment bridge. Covers
// the pure, injectable core (place→geoUrn resolution incl. typeahead + curated fallback, first-degree
// people-search URL construction, DEFENSIVE result-card scraping against a saved HTML fixture, and the
// orchestrator's match-only enrichment + idempotent re-run) — all without Electron or a live browser.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const geo = require('../lib/linkedinGeoScrape');

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'linkedin-people-search.html'), 'utf8');

// ── resolvePlaceToGeoUrn ─────────────────────────────────────────────────────────────────────────

test('resolvePlaceToGeoUrn: prefers the authenticated typeahead when a fetchJson is injected', async () => {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    return { elements: [{ targetUrn: 'urn:li:geo:90000084' }] };
  };

  const resolved = await geo.resolvePlaceToGeoUrn('Vancouver', { fetchJson });

  assert.strictEqual(resolved.id, '90000084');
  assert.strictEqual(resolved.via, 'typeahead');
  assert.match(calls[0], /typeahead\/hitsV2\?keywords=Vancouver.*type=GEO/);
});

test('resolvePlaceToGeoUrn: falls back to the curated map when typeahead yields nothing', async () => {
  const fetchJson = async () => ({ elements: [] }); // no geo urn in the body
  const resolved = await geo.resolvePlaceToGeoUrn('Toronto', { fetchJson });

  assert.strictEqual(resolved.id, geo.CURATED_GEO_URNS.toronto);
  assert.strictEqual(resolved.via, 'curated');
});

test('resolvePlaceToGeoUrn: a fetch failure degrades to the curated map (never throws)', async () => {
  const fetchJson = async () => {
    throw new Error('network down');
  };
  const resolved = await geo.resolvePlaceToGeoUrn('London', { fetchJson });

  assert.strictEqual(resolved.id, geo.CURATED_GEO_URNS.london);
  assert.strictEqual(resolved.via, 'curated');
});

test('resolvePlaceToGeoUrn: unknown place with no typeahead resolves to a null id', async () => {
  const resolved = await geo.resolvePlaceToGeoUrn('Nowheresville, Antarctica');

  assert.strictEqual(resolved.id, null);
  assert.strictEqual(resolved.via, 'none');

  // A blank place is a clean no-op too.
  const blank = await geo.resolvePlaceToGeoUrn('   ');
  assert.deepStrictEqual(blank, { id: null, via: 'none' });
});

test('extractGeoIdFromTypeahead: digs the numeric id out of assorted urn shapes, else ""', () => {
  const fromTarget = geo.extractGeoIdFromTypeahead({ elements: [{ targetUrn: 'urn:li:fs_geo:103366113' }] });
  const fromNested = geo.extractGeoIdFromTypeahead({ elements: [{ image: 'x', blob: 'urn:li:geo:100025096' }] });
  const none = geo.extractGeoIdFromTypeahead({ elements: [{ foo: 'bar' }] });

  assert.strictEqual(fromTarget, '103366113');
  assert.strictEqual(fromNested, '100025096');
  assert.strictEqual(none, '');
  assert.strictEqual(geo.extractGeoIdFromTypeahead(null), '');
});

// ── buildPeopleSearchUrl ─────────────────────────────────────────────────────────────────────────

test('buildPeopleSearchUrl: builds the known first-degree, geo-filtered faceted-search shape', () => {
  const url = geo.buildPeopleSearchUrl({ geoUrn: '103366113' });

  assert.strictEqual(
    url,
    'https://www.linkedin.com/search/results/people/?geoUrn=%5B"103366113"%5D&network=%5B"F"%5D&origin=FACETED_SEARCH',
  );
});

test('buildPeopleSearchUrl: url-encodes keywords and appends the paginator only for page > 1', () => {
  const withKeywords = geo.buildPeopleSearchUrl({ geoUrn: '1', keywords: 'product manager' });
  const page2 = geo.buildPeopleSearchUrl({ geoUrn: '1', page: 2 });
  const page1 = geo.buildPeopleSearchUrl({ geoUrn: '1', page: 1 });

  assert.ok(withKeywords.includes('keywords=product%20manager'));
  assert.ok(page2.endsWith('&origin=FACETED_SEARCH&page=2'));
  assert.ok(!page1.includes('page='), 'page 1 does not append the paginator');
});

test('buildPeopleSearchUrl: throws without a geoUrn (caller must resolve first)', () => {
  assert.throws(() => geo.buildPeopleSearchUrl({}), /geoUrn is required/);
});

// ── scrapeResultCards ────────────────────────────────────────────────────────────────────────────

test('scrapeResultCards: extracts name/headline/location/profileUrl from the fixture, skipping non-people', () => {
  const cards = geo.scrapeResultCards(FIXTURE);

  assert.strictEqual(cards.length, 3, 'three real people; the promo container is skipped');

  const [ada, grace, alan] = cards;
  assert.deepStrictEqual(ada, {
    name: 'Ada Lovelace',
    headline: 'Mathematician at Analytical Engines',
    location: 'Vancouver, British Columbia, Canada',
    // tracking query stripped down to the stable /in/<slug> form.
    profileUrl: 'https://www.linkedin.com/in/ada-lovelace',
  });
  assert.strictEqual(grace.name, 'Grace Hopper');
  assert.strictEqual(grace.headline, 'Rear Admiral & Computer Scientist', 'entities decoded');
  assert.strictEqual(grace.location, 'Greater Vancouver Metropolitan Area');
  // A path-only href is made absolute.
  assert.strictEqual(alan.profileUrl, 'https://www.linkedin.com/in/alan-turing');
});

test('scrapeResultCards: returns [] (never throws) on unrecognized / empty markup', () => {
  assert.deepStrictEqual(geo.scrapeResultCards('<html><body>no results here</body></html>'), []);
  assert.deepStrictEqual(geo.scrapeResultCards(''), []);
  assert.deepStrictEqual(geo.scrapeResultCards(null), []);
  assert.deepStrictEqual(geo.scrapeResultCards(12345), []);
});

test('scrapeResultCards: accepts a DOM-like object exposing outerHTML/innerHTML', () => {
  const fromOuter = geo.scrapeResultCards({ documentElement: { outerHTML: FIXTURE } });
  const fromInner = geo.scrapeResultCards({ body: { innerHTML: FIXTURE } });

  assert.strictEqual(fromOuter.length, 3);
  assert.strictEqual(fromInner.length, 3);
});

// ── runGeoEnrichment ─────────────────────────────────────────────────────────────────────────────

/** A minimal in-memory appdb double: person_tags + the linkedin marker table. */
function fakeAppdb() {
  const tags = []; // { personId, tag, source }
  const markers = new Set();
  return {
    _tags: tags,
    _markers: markers,
    addPersonTag(personId, tag, source) {
      const key = String(tag).trim().toLowerCase();
      const exists = tags.some((t) => t.personId === personId && t.tag.toLowerCase() === key);
      if (exists) return { inserted: false };
      tags.push({ personId, tag, source });
      return { inserted: true };
    },
    // Mirrors appdb.writeLinkedinLocationTag: a LinkedIn scan overwrites ONLY a
    // meeting-guess. (1) drop this friend's meeting-guess tags; (2) upsert the
    // linkedin tag — flip a same-key guess in place, no-op on a higher source,
    // else insert.
    writeLinkedinLocationTag(personId, tag) {
      const key = String(tag).trim().toLowerCase();
      for (let i = tags.length - 1; i >= 0; i -= 1) {
        if (tags[i].personId === personId && tags[i].source === 'meeting-guess') tags.splice(i, 1);
      }
      const existing = tags.find((t) => t.personId === personId && t.tag.toLowerCase() === key);
      if (existing) {
        if (existing.source === 'meeting-guess') {
          existing.source = 'linkedin';
          existing.tag = tag;
          return { inserted: true };
        }
        return { inserted: false }; // higher/equal source already present
      }
      tags.push({ personId, tag, source: 'linkedin' });
      return { inserted: true };
    },
    hasLinkedinMarker(fp) {
      return markers.has(fp);
    },
    addLinkedinMarker(fp) {
      markers.add(fp);
    },
  };
}

const runExclusive = (fn) => Promise.resolve(fn());
const noSleep = async () => {};

const EXISTING_FRIENDS = [
  { personId: 'p1', name: 'Ada Lovelace' },
  { personId: 'p2', name: 'Grace Hopper' },
  // Alan Turing is intentionally NOT a friend → he must be SKIPPED (never auto-created).
];

test('runGeoEnrichment: matches scraped people to friends, tags matches source:linkedin, skips unmatched', async () => {
  const appdb = fakeAppdb();
  const summary = await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  });

  assert.strictEqual(summary.searched, 'Vancouver');
  assert.strictEqual(summary.geoUrn, geo.CURATED_GEO_URNS.vancouver);
  assert.strictEqual(summary.scraped, 3);
  assert.strictEqual(summary.matched, 2, 'Ada + Grace matched');
  assert.strictEqual(summary.enriched, 2, 'both got a new location tag');
  assert.strictEqual(summary.skipped, 1, 'Alan Turing is not a friend → skipped, not created');

  // The tag value is the SEARCHED place (clean human string) with source 'linkedin'.
  assert.deepStrictEqual(
    appdb._tags.sort((a, b) => a.personId.localeCompare(b.personId)),
    [
      { personId: 'p1', tag: 'Vancouver', source: 'linkedin' },
      { personId: 'p2', tag: 'Vancouver', source: 'linkedin' },
    ],
  );
  // The plan carries the matched personId + location value for a possible app-side follow-up write.
  assert.deepStrictEqual(summary.plan.map((p) => p.personId).sort(), ['p1', 'p2']);
  assert.ok(summary.plan.every((p) => p.location === 'Vancouver'));
});

test('runGeoEnrichment: is idempotent — a re-run enriches nobody new (marker + deterministic tag)', async () => {
  const appdb = fakeAppdb();
  const opts = {
    placeName: 'Vancouver',
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  };

  await geo.runGeoEnrichment(opts);
  const second = await geo.runGeoEnrichment(opts);

  assert.strictEqual(second.matched, 2, 'still matched on the re-run');
  assert.strictEqual(second.enriched, 0, 'nobody newly enriched — idempotent');
  assert.strictEqual(second.skipped, 1);
  assert.strictEqual(appdb._tags.length, 2, 'no duplicate tags written');
});

test('runGeoEnrichment: a LinkedIn scan overwrites ONLY a meeting-guess, never a manual location tag', async () => {
  const appdb = fakeAppdb();
  // p1 has a low-confidence meeting-city guess for the SAME city → must flip to linkedin.
  appdb._tags.push({ personId: 'p1', tag: 'Vancouver', source: 'meeting-guess' });
  // p2 has a MANUAL "Group all as Vancouver" tag → must be left untouched (never downgraded).
  appdb._tags.push({ personId: 'p2', tag: 'Vancouver', source: 'location' });

  const summary = await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  });

  assert.strictEqual(summary.matched, 2);
  const p1 = appdb._tags.find((t) => t.personId === 'p1');
  const p2 = appdb._tags.find((t) => t.personId === 'p2');
  assert.deepStrictEqual(p1, { personId: 'p1', tag: 'Vancouver', source: 'linkedin' }, 'guess flipped to linkedin');
  assert.deepStrictEqual(p2, { personId: 'p2', tag: 'Vancouver', source: 'location' }, 'manual tag preserved');
  assert.strictEqual(appdb._tags.length, 2, 'no duplicate rows');
});

test('runGeoEnrichment: a LinkedIn scan clears a stale meeting-guess for a DIFFERENT city', async () => {
  const appdb = fakeAppdb();
  // p1 was guessed in Portland from a meeting; a LinkedIn Vancouver scan supersedes it.
  appdb._tags.push({ personId: 'p1', tag: 'Portland', source: 'meeting-guess' });

  await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  });

  const p1Tags = appdb._tags.filter((t) => t.personId === 'p1');
  assert.deepStrictEqual(p1Tags, [{ personId: 'p1', tag: 'Vancouver', source: 'linkedin' }], 'stale guess removed, linkedin city written');
});

test('runGeoEnrichment: an unresolved place is a clean no-op (no scrape, no writes)', async () => {
  const appdb = fakeAppdb();
  let scraped = false;
  const summary = await geo.runGeoEnrichment({
    placeName: 'Nowheresville, Antarctica',
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async () => {
      scraped = true;
      return FIXTURE;
    },
    appdb,
    runExclusive,
    sleep: noSleep,
  });

  assert.strictEqual(summary.geoUrn, null);
  assert.strictEqual(summary.scraped, 0);
  assert.strictEqual(scraped, false, 'never navigated for an unresolvable place');
  assert.strictEqual(appdb._tags.length, 0);
});

test('runGeoEnrichment: throttles BETWEEN pages and caps at maxPages (one request at a time)', async () => {
  const appdb = fakeAppdb();
  const sleeps = [];
  const visited = [];
  const summary = await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async (url) => {
      visited.push(url);
      // Only page 1 has results; page 2 comes back empty → paging stops.
      return url.includes('page=2') ? '<html><body>no more</body></html>' : FIXTURE;
    },
    appdb,
    runExclusive,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    maxPages: 2,
  });

  assert.strictEqual(sleeps.length, 1, 'slept exactly once — before page 2, never before page 1');
  assert.strictEqual(visited.length, 2, 'visited page 1 then page 2, then stopped on empty results');
  assert.strictEqual(summary.matched, 2);
});

test('runGeoEnrichment: a navigation failure degrades gracefully (returns partial, never throws)', async () => {
  const appdb = fakeAppdb();
  const summary = await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async () => {
      throw new Error('webview navigation timed out');
    },
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 2,
  });

  assert.strictEqual(summary.scraped, 0);
  assert.strictEqual(summary.matched, 0);
  assert.strictEqual(summary.enriched, 0);
  assert.strictEqual(summary.geoUrn, geo.CURATED_GEO_URNS.vancouver, 'resolution still succeeded');
});
