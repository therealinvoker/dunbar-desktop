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
// CURRENT-shape markup: obfuscated container classes + two `/in/` anchors per person, no legacy
// `reusable-search__result-container` / `entity-result` classes — exercises the anchor-first path.
const FIXTURE_MODERN = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'linkedin-people-search-modern.html'),
  'utf8',
);
// A trimmed slice of a REAL current-markup dump (obfuscated hashed classes, no semantic result classes):
// two genuine in-list results (each a `role="listitem"`, each also carrying a within-card mutual-
// connections facepile), followed by a "People also viewed" aside whose profiles (incl. jowyang) are NOT
// geo-filtered. Exercises the SCOPED results-list extraction that excludes aux modules + mutuals.
const FIXTURE_AUX = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'linkedin-people-search-aux-modules.html'),
  'utf8',
);
// A realistic CURRENT Voyager GraphQL geo-typeahead body: results nested under
// `data.searchDashReusableTypeaheadByType.elements[]`, each carrying the geo urn on a nested
// entityLockup (`target.entityUrn` / `target.trackingUrn`). First element = Whistler.
const TYPEAHEAD_GRAPHQL = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'linkedin-typeahead-graphql.json'), 'utf8'),
);
// A valid-looking reusable-typeahead queryId (the trailing hash rotates per LinkedIn web release).
const FAKE_QUERY_ID = 'voyagerSearchDashReusableTypeahead.a1b2c3d4e5f6a7b8c9d0e1f2';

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

test('resolvePlaceToGeoUrn: Whistler is curated to its VERIFIED geo (never the Vancouver region); Squamish still fails clean', async () => {
  // History: a WRONG-region curated geo (Whistler → Vancouver 103366113) silently mis-directed the
  // people-search, so all small-town approximations were purged. Whistler is now BACK in the map, but
  // with its USER-VERIFIED real geo (101937842 — confirmed by the owner's own first-degree Whistler
  // people search returning multiple pages), NOT a Vancouver approximation. Squamish has no verified id
  // yet, so it must still fail CLEAN (id:null) rather than searching the wrong city.
  assert.strictEqual(geo.CURATED_GEO_URNS.whistler, '101937842', 'Whistler curated to its verified geo');
  assert.strictEqual(geo.CURATED_GEO_URNS.squamish, undefined, 'no curated Squamish approximation');
  // Belt-and-suspenders: Whistler/Squamish must NEVER be aliased to the Vancouver geo.
  assert.ok(
    !['whistler', 'squamish'].some((k) => geo.CURATED_GEO_URNS[k] === geo.CURATED_GEO_URNS.vancouver),
    'no BC town aliased to the Vancouver geo',
  );

  const whistler = await geo.resolvePlaceToGeoUrn('Whistler');
  assert.deepStrictEqual(
    whistler,
    { id: '101937842', via: 'curated' },
    'Whistler resolves via its verified curated geo',
  );

  const squamish = await geo.resolvePlaceToGeoUrn('SQUAMISH');
  assert.deepStrictEqual(squamish, { id: null, via: 'none' }, 'Squamish fails clean without a verified id');

  // Another VERIFIED entry still resolves via curated.
  const canada = await geo.resolvePlaceToGeoUrn('Canada');
  assert.deepStrictEqual(canada, { id: '101174742', via: 'curated' });
});

test('resolvePlaceToGeoUrn: Whistler resolves to its REAL geo via the authenticated live typeahead (CTA path)', async () => {
  // Mirrors the CTA path: runGeoEnrichment injects an authenticated fetchJson; Whistler's real geo comes
  // back from typeahead and is preferred over any curated fallback (there is none any more).
  const fetchJson = async () => ({ elements: [{ entity: 'urn:li:geo:105119594' }] }); // stand-in Whistler geo
  const resolved = await geo.resolvePlaceToGeoUrn('Whistler', { fetchJson });

  assert.strictEqual(resolved.via, 'typeahead');
  assert.strictEqual(resolved.id, '105119594');
});

test('resolvePlaceToGeoUrn: greater vancouver no longer resolves to the London geo (regression)', () => {
  // '90009496' is LinkedIn's "London Area, United Kingdom" geo — it must NOT be the Vancouver alias.
  assert.notStrictEqual(geo.CURATED_GEO_URNS['greater vancouver'], '90009496');
  assert.strictEqual(geo.CURATED_GEO_URNS['greater vancouver'], geo.CURATED_GEO_URNS.vancouver);
});

test('resolvePlaceToGeoUrn: a clean miss emits a DUNBAR_DEBUG line so a live CTA click is diagnosable', async () => {
  const lines = [];
  const dlog = (msg) => lines.push(msg);
  // Live typeahead returns nothing for this town, and there is no curated entry → clean miss.
  // (Uses Squamish, which is deliberately NOT curated — Whistler now has a verified curated geo.)
  const fetchJson = async () => ({ elements: [] });

  const resolved = await geo.resolvePlaceToGeoUrn('Squamish', { fetchJson, dlog });

  assert.deepStrictEqual(resolved, { id: null, via: 'none' });
  const diagLine = lines.find((l) => l.includes('typeahead "Squamish"'));
  assert.match(diagLine, /elements=0/);
  assert.match(diagLine, /geoUrns=0/);
  assert.match(diagLine, /resolvedId=none/);
  const missLine = lines.find((l) => l.includes('did not resolve'));
  assert.ok(missLine, 'a clean-miss line was logged');
});

test('resolvePlaceToGeoUrn: emits DUNBAR_DEBUG diagnostics (element/geo counts, no PII) via dlog', async () => {
  const lines = [];
  const dlog = (msg) => lines.push(msg);
  const fetchJson = async () => ({ elements: [{ entity: 'urn:li:geo:90000084' }, { foo: 'bar' }] });

  const resolved = await geo.resolvePlaceToGeoUrn('Vancouver', { fetchJson, dlog });

  assert.strictEqual(resolved.id, '90000084');
  const diagLine = lines.find((l) => l.includes('typeahead "Vancouver"'));
  assert.ok(diagLine, 'a typeahead diagnostic line was logged');
  assert.match(diagLine, /elements=2/);
  assert.match(diagLine, /geoUrns=1/);
  assert.match(diagLine, /resolvedId=90000084/);
});

// ── GraphQL typeahead resolution (current endpoint) ────────────────────────────────────────────────

test('resolvePlaceToGeoUrn: resolves via the GraphQL typeahead when a queryId is discovered (preferred over REST)', async () => {
  const calls = [];
  const discoverQueryId = async () => FAKE_QUERY_ID;
  const fetchJson = async (url) => {
    calls.push(url);
    // The GraphQL URL returns the real Whistler geo; the (legacy) REST URL is never reached.
    if (url.includes('/graphql')) return TYPEAHEAD_GRAPHQL;
    return { elements: [] };
  };

  const resolved = await geo.resolvePlaceToGeoUrn('Whistler', { fetchJson, discoverQueryId });

  assert.strictEqual(resolved.id, '105119594', 'pulled Whistler geo out of the nested GraphQL body');
  assert.strictEqual(resolved.via, 'graphql');
  assert.strictEqual(calls.length, 1, 'stopped after the GraphQL hit — REST typeahead not called');
  assert.match(calls[0], /voyager\/api\/graphql\?variables=.*queryId=voyagerSearchDashReusableTypeahead\./);
  assert.match(calls[0], /keywords:Whistler/);
});

test('resolvePlaceToGeoUrn: GraphQL empty/404 falls through to the REST typeahead, then curated', async () => {
  const calls = [];
  const discoverQueryId = async () => FAKE_QUERY_ID;
  // GraphQL returns null (simulating the 404 → linkedinFetchJson→null path); REST also empty → curated.
  const fetchJson = async (url) => {
    calls.push(url.includes('/graphql') ? 'graphql' : 'rest');
    if (url.includes('/graphql')) return null;
    return { elements: [] };
  };

  const resolved = await geo.resolvePlaceToGeoUrn('Toronto', { fetchJson, discoverQueryId });

  assert.deepStrictEqual(calls, ['graphql', 'rest'], 'tried GraphQL first, then REST');
  assert.strictEqual(resolved.id, geo.CURATED_GEO_URNS.toronto);
  assert.strictEqual(resolved.via, 'curated');
});

test('resolvePlaceToGeoUrn: queryId discovery failure degrades to REST → curated (never throws)', async () => {
  const calls = [];
  const discoverQueryId = async () => null; // discovery failed (e.g. bundle scan found nothing)
  const fetchJson = async (url) => {
    calls.push(url);
    return { elements: [] }; // REST also empty
  };

  const resolved = await geo.resolvePlaceToGeoUrn('London', { fetchJson, discoverQueryId });

  assert.strictEqual(calls.length, 1, 'no GraphQL URL built without a queryId — only REST attempted');
  assert.match(calls[0], /typeahead\/hitsV2/);
  assert.strictEqual(resolved.id, geo.CURATED_GEO_URNS.london);
  assert.strictEqual(resolved.via, 'curated');
});

test('resolvePlaceToGeoUrn: an unrecognized discovered queryId is skipped, not sent as a bad request', async () => {
  const calls = [];
  const discoverQueryId = async () => 'someOtherVoyagerQuery.deadbeef'; // not a reusable-typeahead id
  const fetchJson = async (url) => {
    calls.push(url);
    return { elements: [{ entity: 'urn:li:geo:105119594' }] };
  };

  const resolved = await geo.resolvePlaceToGeoUrn('Whistler', { fetchJson, discoverQueryId });

  // Bad queryId → no GraphQL URL is built → we fall to the REST typeahead (which here returns the geo).
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0], /typeahead\/hitsV2/);
  assert.strictEqual(resolved.via, 'typeahead');
  assert.strictEqual(resolved.id, '105119594');
});

test('resolvePlaceToGeoUrn: unknown small town with empty GraphQL + empty REST + no curated → { id:null }', async () => {
  const discoverQueryId = async () => FAKE_QUERY_ID;
  const fetchJson = async (url) =>
    url.includes('/graphql') ? { data: { searchDashReusableTypeaheadByType: { elements: [] } } } : { elements: [] };

  const resolved = await geo.resolvePlaceToGeoUrn('Pemberton', { fetchJson, discoverQueryId });

  assert.deepStrictEqual(resolved, { id: null, via: 'none' }, 'clean miss beats a wrong-region guess');
});

test('resolvePlaceToGeoUrn: emits per-attempt GraphQL diagnostics (counts + id, no PII) via dlog', async () => {
  const lines = [];
  const dlog = (msg) => lines.push(msg);
  const discoverQueryId = async () => FAKE_QUERY_ID;
  const fetchJson = async (url) => (url.includes('/graphql') ? TYPEAHEAD_GRAPHQL : { elements: [] });

  const resolved = await geo.resolvePlaceToGeoUrn('Whistler', { fetchJson, discoverQueryId, dlog });

  assert.strictEqual(resolved.id, '105119594');
  const diagLine = lines.find((l) => l.includes('graphql typeahead "Whistler"'));
  assert.ok(diagLine, 'a GraphQL diagnostic line was logged');
  assert.match(diagLine, /elements=2/);
  assert.match(diagLine, /geoUrns=2/);
  assert.match(diagLine, /resolvedId=105119594/);
});

// ── UI-driven Locations filter (preferred, most robust) ───────────────────────────────────────────

test('resolvePlaceToGeoUrn: PREFERS the UI-driven Locations filter over typeahead + curated', async () => {
  const order = [];
  const resolveViaLocationsFilter = async (place) => {
    order.push(`ui:${place}`);
    return '101937842'; // ground-truth geoUrn read from the results URL
  };
  const fetchJson = async () => {
    order.push('typeahead');
    return { elements: [{ entity: 'urn:li:geo:999999999' }] };
  };

  const resolved = await geo.resolvePlaceToGeoUrn('Whistler', { resolveViaLocationsFilter, fetchJson });

  assert.deepStrictEqual(resolved, { id: '101937842', via: 'ui' });
  assert.deepStrictEqual(order, ['ui:Whistler'], 'stopped after the UI hit — typeahead never called');
});

test('resolvePlaceToGeoUrn: a UI miss (null) falls through to the typeahead, then curated', async () => {
  const order = [];
  const resolveViaLocationsFilter = async () => {
    order.push('ui');
    return null; // UI timed out / filter not found
  };
  const fetchJson = async () => {
    order.push('typeahead');
    return { elements: [] }; // typeahead empty too → curated
  };

  const resolved = await geo.resolvePlaceToGeoUrn('Toronto', { resolveViaLocationsFilter, fetchJson });

  assert.deepStrictEqual(order, ['ui', 'typeahead'], 'tried UI first, then typeahead');
  assert.strictEqual(resolved.id, geo.CURATED_GEO_URNS.toronto);
  assert.strictEqual(resolved.via, 'curated');
});

test('resolvePlaceToGeoUrn: a UI resolver that throws degrades gracefully (never throws) to curated', async () => {
  const resolveViaLocationsFilter = async () => {
    throw new Error('webview navigation timed out');
  };

  const resolved = await geo.resolvePlaceToGeoUrn('London', { resolveViaLocationsFilter });

  assert.strictEqual(resolved.id, geo.CURATED_GEO_URNS.london);
  assert.strictEqual(resolved.via, 'curated');
});

test('resolvePlaceToGeoUrn: a non-numeric UI result is ignored (treated as a miss)', async () => {
  const resolveViaLocationsFilter = async () => 'not-a-geo-id';
  const resolved = await geo.resolvePlaceToGeoUrn('Vancouver', { resolveViaLocationsFilter });

  // No numeric id from the UI → falls through; no fetchJson → curated Vancouver.
  assert.strictEqual(resolved.id, geo.CURATED_GEO_URNS.vancouver);
  assert.strictEqual(resolved.via, 'curated');
});

test('resolvePlaceToGeoUrn: emits a DUNBAR_DEBUG line when the UI resolves a place', async () => {
  const lines = [];
  const dlog = (msg) => lines.push(msg);
  const resolveViaLocationsFilter = async () => '104116203';

  const resolved = await geo.resolvePlaceToGeoUrn('Seattle', { resolveViaLocationsFilter, dlog });

  assert.deepStrictEqual(resolved, { id: '104116203', via: 'ui' });
  const uiLine = lines.find((l) => l.includes('Locations-filter UI'));
  assert.match(uiLine, /resolved via Locations-filter UI → geo 104116203/);
});

// ── parseGeoUrnFromResultsUrl (the UI ground-truth) ────────────────────────────────────────────────

test('parseGeoUrnFromResultsUrl: pulls the geo id out of an ENCODED results URL (the real filter shape)', () => {
  const url =
    'https://www.linkedin.com/search/results/people/?geoUrn=%5B%22101937842%22%5D&network=%5B%22F%22%5D&origin=FACETED_SEARCH';
  assert.strictEqual(geo.parseGeoUrnFromResultsUrl(url), '101937842');
});

test('parseGeoUrnFromResultsUrl: handles decoded / bracket-less / colon / missing shapes', () => {
  assert.strictEqual(geo.parseGeoUrnFromResultsUrl('…?geoUrn=["103366113"]&network=["F"]'), '103366113');
  assert.strictEqual(geo.parseGeoUrnFromResultsUrl('…?geoUrn=104116203&x=1'), '104116203');
  assert.strictEqual(geo.parseGeoUrnFromResultsUrl('geoUrn:100025096'), '100025096');
  // No geoUrn at all, or a malformed / blank input → ''.
  assert.strictEqual(geo.parseGeoUrnFromResultsUrl('https://www.linkedin.com/feed/'), '');
  assert.strictEqual(geo.parseGeoUrnFromResultsUrl(''), '');
  assert.strictEqual(geo.parseGeoUrnFromResultsUrl(null), '');
  assert.strictEqual(geo.parseGeoUrnFromResultsUrl('%zz-bad-encoding%geoUrn=%5B%22101937842%22%5D'), '101937842');
});

// ── geoNameKey / extractGeoSuggestions / pickBestGeoSuggestion (best-match selection) ───────────────

test('geoNameKey: strips diacritics + punctuation and collapses whitespace', () => {
  assert.strictEqual(geo.geoNameKey('Whistler, B.C.'), 'whistler b c');
  assert.strictEqual(geo.geoNameKey('  Montréal   '), 'montreal');
  assert.strictEqual(geo.geoNameKey('SÃO PAULO'), 'sao paulo');
  assert.strictEqual(geo.geoNameKey(null), '');
});

test('extractGeoSuggestions: flattens REST + GraphQL bodies into { id, text } geo suggestions', () => {
  const rest = geo.extractGeoSuggestions({
    elements: [
      { displayText: 'Vancouver, BC', targetUrn: 'urn:li:fs_geo:103366113' },
      { foo: 'no geo here' },
    ],
  });
  assert.deepStrictEqual(rest, [{ id: '103366113', text: 'Vancouver, BC' }]);

  const graphql = geo.extractGeoSuggestions(TYPEAHEAD_GRAPHQL);
  assert.deepStrictEqual(graphql, [
    { id: '105119594', text: 'Whistler, British Columbia, Canada' },
    { id: '103366113', text: 'Vancouver, British Columbia, Canada' },
  ]);
});

test('pickBestGeoSuggestion: picks the NAME match, not merely the first geo in the list', () => {
  const suggestions = [
    { id: '103366113', text: 'Vancouver, British Columbia, Canada' },
    { id: '105119594', text: 'Whistler, British Columbia, Canada' },
  ];

  const best = geo.pickBestGeoSuggestion('Whistler', suggestions);

  assert.strictEqual(best.id, '105119594', 'Whistler wins by name over the first (Vancouver) element');
});

test('pickBestGeoSuggestion: exact match beats a prefix/substring match', () => {
  const suggestions = [
    { id: '1', text: 'York, England' },
    { id: '2', text: 'New York City, New York' },
    { id: '3', text: 'New York' },
  ];

  const best = geo.pickBestGeoSuggestion('New York', suggestions);

  assert.strictEqual(best.id, '3', 'the exact "New York" beats "New York City…"');
});

test('pickBestGeoSuggestion: falls back to the first suggestion when nothing name-matches; null on empty', () => {
  const noMatch = geo.pickBestGeoSuggestion('Atlantis', [
    { id: '9', text: 'Berlin' },
    { id: '8', text: 'Paris' },
  ]);
  assert.strictEqual(noMatch.id, '9', 'first geo as a last resort');

  assert.strictEqual(geo.pickBestGeoSuggestion('Anywhere', []), null);
  assert.strictEqual(geo.pickBestGeoSuggestion('Anywhere', [{ text: 'no id' }]), null);
});

test('resolvePlaceToGeoUrn: typeahead resolution uses best-NAME match across multiple suggestions', async () => {
  // The typeahead returns Vancouver FIRST, then Whistler — searching Whistler must resolve to Whistler's
  // id (best-name match), not the first geo. Proves the resolver routes through pickBestGeoSuggestion.
  const fetchJson = async () => ({
    elements: [
      { displayText: 'Vancouver, British Columbia, Canada', entity: 'urn:li:geo:103366113' },
      { displayText: 'Whistler, British Columbia, Canada', entity: 'urn:li:geo:105119594' },
    ],
  });

  const resolved = await geo.resolvePlaceToGeoUrn('Whistler', { fetchJson });

  assert.strictEqual(resolved.id, '105119594');
  assert.strictEqual(resolved.via, 'typeahead');
});

// ── graphqlTypeaheadUrl / isReusableTypeaheadQueryId ───────────────────────────────────────────────

test('isReusableTypeaheadQueryId: accepts the prefix+hash form, rejects everything else', () => {
  assert.strictEqual(geo.isReusableTypeaheadQueryId(FAKE_QUERY_ID), true);
  assert.strictEqual(geo.isReusableTypeaheadQueryId('voyagerSearchDashReusableTypeahead.aB3-_x'), true);
  assert.strictEqual(geo.isReusableTypeaheadQueryId('voyagerSearchDashClusters.abcd'), false);
  assert.strictEqual(geo.isReusableTypeaheadQueryId('voyagerSearchDashReusableTypeahead.'), false);
  assert.strictEqual(geo.isReusableTypeaheadQueryId('voyagerSearchDashReusableTypeahead'), false);
  assert.strictEqual(geo.isReusableTypeaheadQueryId(''), false);
  assert.strictEqual(geo.isReusableTypeaheadQueryId(null), false);
});

test('graphqlTypeaheadUrl: builds a GEO GraphQL URL with an encoded keyword + literal RestLi structure', () => {
  const url = geo.graphqlTypeaheadUrl('New York', FAKE_QUERY_ID);

  assert.match(url, /^https:\/\/www\.linkedin\.com\/voyager\/api\/graphql\?variables=/);
  assert.ok(url.includes('keywords:New%20York'), 'keyword value percent-encoded');
  assert.ok(url.includes('typeaheadUseCase:GEO'), 'scoped to GEO');
  // Structural RestLi chars stay literal (not percent-encoded) so Voyager can parse the variables.
  assert.ok(url.includes('variables=(keywords:'), 'opening paren is literal');
  assert.ok(url.includes(`queryId=${geo.isReusableTypeaheadQueryId(FAKE_QUERY_ID) ? FAKE_QUERY_ID : ''}`));
});

test('graphqlTypeaheadUrl: returns "" for a blank place or an unrecognized queryId', () => {
  assert.strictEqual(geo.graphqlTypeaheadUrl('', FAKE_QUERY_ID), '');
  assert.strictEqual(geo.graphqlTypeaheadUrl('Whistler', 'not-a-typeahead-query'), '');
  assert.strictEqual(geo.graphqlTypeaheadUrl('Whistler', null), '');
});

test('extractGeoIdFromTypeahead: pulls the geo id out of the nested GraphQL fixture shape', () => {
  const id = geo.extractGeoIdFromTypeahead(TYPEAHEAD_GRAPHQL);
  assert.strictEqual(id, '105119594', 'first element (Whistler) wins');

  // Diagnostics count the GraphQL elements too (both carry a geo id).
  const diag = geo.typeaheadDiagnostics(TYPEAHEAD_GRAPHQL);
  assert.strictEqual(diag.elementCount, 2);
  assert.strictEqual(diag.geoIdCount, 2);
  assert.strictEqual(diag.firstId, '105119594');
});

test('extractGeoIdFromTypeahead: digs the numeric id out of assorted / DRIFTED urn shapes, else ""', () => {
  const fromTarget = geo.extractGeoIdFromTypeahead({ elements: [{ targetUrn: 'urn:li:fs_geo:103366113' }] });
  const fromNested = geo.extractGeoIdFromTypeahead({ elements: [{ image: 'x', blob: 'urn:li:geo:100025096' }] });
  const none = geo.extractGeoIdFromTypeahead({ elements: [{ foo: 'bar' }] });

  assert.strictEqual(fromTarget, '103366113');
  assert.strictEqual(fromNested, '100025096');
  assert.strictEqual(none, '');
  assert.strictEqual(geo.extractGeoIdFromTypeahead(null), '');
});

test('extractGeoIdFromTypeahead: handles the CURRENT drifted shapes (fsd_geo, entity, nested lockup, hits)', () => {
  // Modern Voyager uses the `fsd_geo` prefix — the OLD /urn:li:(fs_)?geo:/ regex missed this entirely.
  const fsd = geo.extractGeoIdFromTypeahead({ elements: [{ targetUrn: 'urn:li:fsd_geo:103366113' }] });
  // The public geo-typeahead shape carries the urn under `entity`.
  const entity = geo.extractGeoIdFromTypeahead({
    elements: [{ displayText: 'San Francisco Bay Area', entity: 'urn:li:geo:90000084' }],
  });
  // The id can be nested inside an entityLockupView blob.
  const nested = geo.extractGeoIdFromTypeahead({
    elements: [{ entityLockupView: { title: { text: 'Whistler' }, navigationUrl: 'x', targetUrn: 'urn:li:fsd_geo:104116203' } }],
  });
  // Some responses wrap results in a per-element `hits` array of { entity }.
  const hits = geo.extractGeoIdFromTypeahead({ elements: [{ hits: [{ entity: 'urn:li:geo:100025096' }] }] });
  // fsd_geoLocation with a parenthesised compound id.
  const fsdLoc = geo.extractGeoIdFromTypeahead({ elements: [{ target: 'urn:li:fsd_geoLocation:(102277331,fallback)' }] });

  assert.strictEqual(fsd, '103366113');
  assert.strictEqual(entity, '90000084');
  assert.strictEqual(nested, '104116203');
  assert.strictEqual(hits, '100025096');
  assert.strictEqual(fsdLoc, '102277331');
});

test('extractGeoIdFromTypeahead: does NOT mistake a non-geo numeric urn for a geo id', () => {
  // An organisation/profile urn shares the numeric-id shape but is not a geo — must be ignored.
  const notGeo = geo.extractGeoIdFromTypeahead({
    elements: [{ targetUrn: 'urn:li:fsd_profile:104116203', trackingId: '12345' }],
  });
  assert.strictEqual(notGeo, '');
});

test('geoIdFromUrn: extracts from geo/fs_geo/fsd_geo/param/bare forms, else ""', () => {
  const geoPlain = geo.geoIdFromUrn('urn:li:geo:90000084');
  const fsdGeo = geo.geoIdFromUrn('urn:li:fsd_geo:103366113');
  const param = geo.geoIdFromUrn('geoUrn=["104116203"]');
  const bare = geo.geoIdFromUrn('100025096');
  const notGeo = geo.geoIdFromUrn('urn:li:fsd_company:99');

  assert.strictEqual(geoPlain, '90000084');
  assert.strictEqual(fsdGeo, '103366113');
  assert.strictEqual(param, '104116203');
  assert.strictEqual(bare, '100025096');
  assert.strictEqual(notGeo, '');
});

// ── isLinkedinAuthWallUrl ────────────────────────────────────────────────────────────────────────

test('isLinkedinAuthWallUrl: flags login/checkpoint/authwall/uas landings, not signed-in pages', () => {
  // Sign-in / verification walls — the honest "not authenticated" signal.
  assert.strictEqual(geo.isLinkedinAuthWallUrl('https://www.linkedin.com/login'), true);
  assert.strictEqual(geo.isLinkedinAuthWallUrl('https://www.linkedin.com/checkpoint/challenge/'), true);
  assert.strictEqual(geo.isLinkedinAuthWallUrl('https://www.linkedin.com/authwall?trk=x'), true);
  assert.strictEqual(geo.isLinkedinAuthWallUrl('https://www.linkedin.com/uas/login'), true);

  // Signed-in destinations (LinkedIn redirects /login → these when a session exists) are NOT walls.
  assert.strictEqual(geo.isLinkedinAuthWallUrl('https://www.linkedin.com/feed/'), false);
  assert.strictEqual(
    geo.isLinkedinAuthWallUrl('https://www.linkedin.com/search/results/people/?geoUrn=%5B"103366113"%5D'),
    false,
  );
  // Blank / nullish inputs never look like a wall.
  assert.strictEqual(geo.isLinkedinAuthWallUrl(''), false);
  assert.strictEqual(geo.isLinkedinAuthWallUrl(null), false);
  assert.strictEqual(geo.isLinkedinAuthWallUrl(undefined), false);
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

test('scrapeResultCards: extracts CURRENT-shape results via the /in/ anchor path (no legacy container classes)', () => {
  // The modern fixture has NONE of the old container classes and renders two `/in/` anchors per person
  // (avatar + name). The anchor-first strategy must still recover each person once, from the profile
  // link + the name in its aria-hidden span / aria-label, and skip the non-/in/ promo anchor.
  const cards = geo.scrapeResultCards(FIXTURE_MODERN);

  assert.strictEqual(cards.length, 3, 'three people, deduped across the avatar + name anchors; promo skipped');

  const names = cards.map((c) => c.name);
  assert.deepStrictEqual(names, ['Ada Lovelace', 'Grace Hopper', 'Alan Turing']);

  const urls = cards.map((c) => c.profileUrl);
  assert.deepStrictEqual(urls, [
    'https://www.linkedin.com/in/ada-lovelace', // tracking query stripped
    'https://www.linkedin.com/in/grace-hopper',
    'https://www.linkedin.com/in/alan-turing', // path-only href absolutized; name via aria-label
  ]);
});

test('scrapeResultCards: SCOPES to the results list — excludes aux-module + within-card mutual anchors', () => {
  // Regression for the "tagged people who aren't in the city" bug: the obfuscated current markup has no
  // semantic result classes, so the old anchor-first path grabbed EVERY /in/ anchor on the page — incl.
  // the "People also viewed" aside (jowyang / Jeremiah Owyang, SF-based) and within-card mutual-connection
  // facepiles — and falsely tagged them as in-geo. Extraction must now yield ONLY the primary results.
  const cards = geo.scrapeResultCards(FIXTURE_AUX);

  const names = cards.map((c) => c.name);
  const urls = cards.map((c) => c.profileUrl);

  assert.deepStrictEqual(names, ['Matt Ball', 'Scott McInnes'], 'only the two in-list results');
  assert.deepStrictEqual(urls, [
    'https://www.linkedin.com/in/matt-ball-450a352',
    'https://www.linkedin.com/in/scottmcinnesceo',
  ]);

  // The aux-module profile (the reported false positive) is NEVER returned.
  assert.ok(!urls.some((u) => /jowyang/i.test(u)), 'jowyang (People-also-viewed) excluded');
  assert.ok(!names.some((n) => /owyang/i.test(n)), 'Jeremiah Owyang excluded by name too');
  // Within-card mutual-connection profiles are excluded (only the card subject is kept).
  const mutuals = ['dariomeli', 'noelpullen', 'michaelciebin', 'myzonemike'];
  assert.ok(!urls.some((u) => mutuals.some((s) => u.includes(s))), 'within-card mutuals excluded');
});

test('scrapeByResultList: returns [] when the page has no role="listitem" (falls through to other paths)', () => {
  // The legacy + modern fixtures carry no role="listitem", so the scoped path yields nothing and
  // scrapeResultCards falls back — proving the scoped path is additive, not a regression.
  assert.deepStrictEqual(geo.scrapeByResultList(FIXTURE), []);
  assert.deepStrictEqual(geo.scrapeByResultList(FIXTURE_MODERN), []);
});

test('scrapeResultCards: falls back to the legacy container path when there are no /in/ anchors but old classes exist', () => {
  // A page with the OLD container class but a NON-/in/ link only — the anchor-first path finds nothing,
  // so the class-based fallback runs. With no profile anchor it yields [] (never throws).
  const legacyNoProfile =
    '<li class="reusable-search__result-container"><a href="https://www.linkedin.com/company/acme">Acme</a></li>';
  assert.deepStrictEqual(geo.scrapeResultCards(legacyNoProfile), []);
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

test('runGeoEnrichment: does NOT tag an aux-module ("People also viewed") friend as in-city', async () => {
  // The exact reported bug: Jeremiah Owyang (SF-based) appeared only in the Whistler page's aux modules,
  // yet was tagged as a Whistler friend. With scoped extraction he must be SKIPPED, while a real in-list
  // result who is a friend (Matt Ball) is still tagged.
  const appdb = fakeAppdb();
  const summary = await geo.runGeoEnrichment({
    placeName: 'Whistler',
    existingFriends: [
      { personId: 'inlist', name: 'Matt Ball' },
      { personId: 'aux', name: 'Jeremiah Owyang' }, // only in the People-also-viewed aside
      { personId: 'mutual', name: 'Dario Meli' }, // only a within-card mutual-connection facepile link
    ],
    scrapePage: async () => FIXTURE_AUX,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  });

  assert.strictEqual(summary.scraped, 2, 'only the two in-list results are scraped (aux + mutuals excluded)');
  assert.deepStrictEqual(
    appdb._tags,
    [{ personId: 'inlist', tag: 'Whistler', source: 'linkedin' }],
    'only the in-list friend is tagged',
  );
  assert.ok(!appdb._tags.some((t) => t.personId === 'aux'), 'the aux-module friend (Owyang) is NOT tagged');
  assert.ok(!appdb._tags.some((t) => t.personId === 'mutual'), 'the within-card mutual friend is NOT tagged');
});

test('runGeoEnrichment: forwards + prefers the UI-driven Locations-filter resolver', async () => {
  const appdb = fakeAppdb();
  const seen = [];
  const summary = await geo.runGeoEnrichment({
    placeName: 'Squamish', // deliberately NOT curated — only the UI resolver can resolve it
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
    resolveViaLocationsFilter: async (place) => {
      seen.push(place);
      return '105119594'; // ground-truth geoUrn from the filter URL
    },
  });

  assert.deepStrictEqual(seen, ['Squamish'], 'the UI resolver was invoked with the searched place');
  assert.strictEqual(summary.geoUrn, '105119594', 'used the UI-resolved geo even with no curated entry');
  assert.strictEqual(summary.resolvedVia, 'ui');
  assert.strictEqual(summary.matched, 2, 'still matched Ada + Grace off the scraped page');
});

test('runGeoEnrichment: matches a scraped person by normalized profileUrl even when the name differs', async () => {
  const appdb = fakeAppdb();
  // The friend's stored name would NOT name-match the scraped card ("Ada Lovelace"), but their stored
  // LinkedIn profile URL does — so the URL match resolves them.
  const summary = await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: [
      { personId: 'pURL', name: 'Ada L. (work)', linkedinUrl: 'https://www.linkedin.com/in/ada-lovelace' },
    ],
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  });

  assert.strictEqual(summary.matched, 1, 'matched Ada by URL despite the name mismatch');
  assert.deepStrictEqual(appdb._tags, [{ personId: 'pURL', tag: 'Vancouver', source: 'linkedin' }]);
});

test('runGeoEnrichment: prefers a URL match over a name match when both resolve', async () => {
  const appdb = fakeAppdb();
  // Two friends could claim the scraped "Ada Lovelace": one by URL (name differs), one by name (no URL).
  // The URL match is more precise and must win — the name-only friend must NOT be tagged.
  const summary = await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: [
      { personId: 'pURL', name: 'Different Person', linkedinUrl: 'https://www.linkedin.com/in/ada-lovelace' },
      { personId: 'pNAME', name: 'Ada Lovelace' },
    ],
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  });

  assert.strictEqual(summary.matched, 1);
  assert.deepStrictEqual(summary.plan.map((p) => p.personId), ['pURL'], 'URL match preferred');
  assert.ok(!appdb._tags.some((t) => t.personId === 'pNAME'), 'name-only friend not tagged');
});

test('runGeoEnrichment: is idempotent — a re-run enriches nobody new (self-idempotent tag write)', async () => {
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

test('runGeoEnrichment: RE-TAGS a friend whose location tag was REMOVED, on a re-scan (stale-marker regression)', async () => {
  // THE REPORTED BUG: a friend (e.g. Noel Pullen) is enriched on a prior scan, the user then REMOVES the
  // Whistler tag to re-test. A stale per-(person,place) linkedin_import_markers fingerprint used to
  // short-circuit the write, so the re-scan matched them but re-tagged NOBODY (matched > 0, enriched 0
  // — the live log). Idempotency now keys on the ACTUAL tag, so a matched friend whose tag is gone is
  // re-written on re-scan.
  const appdb = fakeAppdb();
  // Simulate a prior successful run: the markers exist...
  appdb.addLinkedinMarker(geo.geoEnrichmentFingerprint('p1', 'Vancouver'));
  appdb.addLinkedinMarker(geo.geoEnrichmentFingerprint('p2', 'Vancouver'));
  // ...but the user REMOVED the tags (person_tags is empty despite the surviving markers).
  assert.strictEqual(appdb._tags.length, 0, 'precondition: tags removed, only the stale markers remain');

  const summary = await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: EXISTING_FRIENDS,
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  });

  assert.strictEqual(summary.matched, 2, 'Ada + Grace matched again');
  assert.strictEqual(summary.enriched, 2, 'both RE-TAGGED despite the stale markers');
  assert.deepStrictEqual(
    appdb._tags.sort((a, b) => a.personId.localeCompare(b.personId)),
    [
      { personId: 'p1', tag: 'Vancouver', source: 'linkedin' },
      { personId: 'p2', tag: 'Vancouver', source: 'linkedin' },
    ],
    'the removed tags are written back on the re-scan',
  );
});

test('runGeoEnrichment: surfaces unmatched in-geo people as new-in-place candidates (never auto-created)', async () => {
  // Gap (b): the scan is matching-only, but the in-geo people who are NOT yet friends are the "new
  // friends" the user wants to discover. They must be SURFACED (name + profile URL) so the caller can
  // report/offer them — while the "never auto-create from a scrape" guarantee holds.
  const appdb = fakeAppdb();
  const summary = await geo.runGeoEnrichment({
    placeName: 'Vancouver',
    existingFriends: [{ personId: 'p1', name: 'Ada Lovelace' }], // only Ada is a friend
    scrapePage: async () => FIXTURE,
    appdb,
    runExclusive,
    sleep: noSleep,
    maxPages: 1,
  });

  assert.strictEqual(summary.matched, 1, 'only Ada matched');
  assert.strictEqual(summary.skipped, 2, 'Grace + Alan are not friends → skipped');

  const names = summary.unmatched.map((u) => u.name).sort();
  assert.deepStrictEqual(names, ['Alan Turing', 'Grace Hopper'], 'the two non-friends are surfaced');
  const allHaveUrl = summary.unmatched.every((u) => /\/in\//.test(u.profileUrl));
  assert.ok(allHaveUrl, 'each surfaced candidate carries a profile URL for a follow-up create');
  assert.strictEqual(appdb._tags.length, 1, 'no contacts auto-created — only the matched friend tagged');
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
