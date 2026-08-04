'use strict';

// LinkedIn GEO-SEARCH + ENRICHMENT — the desktop half of "Friends who live in <place>".
//
// WHAT: strictly USER-INITIATED, one-at-a-time first-degree people search filtered to a place, whose
// results are matched (by NAME) against the user's EXISTING Dunbar friends and, on a confident match,
// enriched with a `source:'linkedin'` tag (value = the searched place, e.g. "Vancouver"). It never
// auto-creates contacts from a scrape (matching-only), and it never runs in the background. The scan
// overwrites ONLY a low-confidence meeting-city guess — never an addressbook/website/manual address.
//
// ⚠️ ToS / ROBUSTNESS CAVEATS (this file is deliberately conservative):
//   * USER-INITIATED ONLY — the orchestrator is called from an IPC handler behind a button, never on a
//     timer / focus / launch. There is no automatic or batch mode.
//   * ONE SEARCH AT A TIME — the caller serializes searches (the IPC handler is not re-entrant) and the
//     DB writes go through the shared writeQueue mutex (runExclusive).
//   * HUMAN-SCALE THROTTLING + LOW PAGE CAP — at most `maxPages` (default 2) pages, with an injected
//     `sleep` BETWEEN page loads (default a few seconds). No parallel fetches.
//   * NO CREDENTIAL STORAGE — resolution/scraping rely ONLY on the authenticated webview session
//     cookies (a `persist:linkedin` partition, wired in main.js). Nothing is persisted here.
//   * GRACEFUL FALLBACK — a failed navigation / unrecognized markup returns [] (never throws), so a
//     layout drift degrades to "couldn't read results", it never crashes the app.
//
// TESTABILITY: every piece is pure / injectable. `scrapeResultCards` parses an HTML STRING (tested
// against a saved fixture, no browser). `resolvePlaceToGeoUrn` takes an injected `fetchJson`.
// `runGeoEnrichment` takes injected `scrapePage` / `appdb` / `runExclusive` / `sleep`, so the whole
// pipeline unit-tests without Electron.

const crypto = require('node:crypto');

const { nameMatchKey } = require('dunbar-app/src/utils');
// Reuse the SAME normalized-name → personId matcher the LinkedIn IMPORT uses, so a scraped person
// resolves to exactly the friend the import would. With no connections + no handle index, buildNameIndex
// simply indexes existingFriends by nameMatchKey (its connections loop is a no-op on []).
const { buildNameIndex, buildLinkedinUrlIndex, normalizeLinkedinUrl } = require('./linkedinImport');

// The tag provenance for a "lives in <place>" LinkedIn scan. MUST match the app-side
// contract exactly (dunbar-app `LOCATION_SOURCE.linkedin`). Relabelled from the legacy
// 'location' so a scan is distinguishable from a manual "Group all as <place>" tag and
// sits ABOVE a meeting-guess in the home-location authority ladder.
const LOCATION_TAG_SOURCE = 'linkedin';

// ── Place → geo URN resolution ─────────────────────────────────────────────────────────────────
//
// A LinkedIn people search filters by a GEO URN id (an opaque numeric id behind `urn:li:geo:<id>`).
// We resolve a human place string to that id via a resilient chain against LinkedIn's authenticated
// session: (1) the CURRENT Voyager GraphQL typeahead (queryId discovered live — see below), (2) the
// LEGACY REST `hitsV2` typeahead (deprecated, now usually 404, kept as a fallback), (3) a small CURATED
// map of common cities so a total resolution outage still works for the obvious places.
//
// NOTE: geo URN ids are LinkedIn-internal and DRIFT over time; the curated map is best-effort and the
// live typeahead is always preferred. Keep the curated ids easy to eyeball + update.
//
// CONFIDENCE: every id below is a VERIFIED country/major-metro geo, corroborated by multiple public
// references (LinkedIn's own Bing-geo docs + widely-circulated scraper lists). We deliberately do NOT
// keep small-town approximations here: a wrong-region geo is worse than a clean miss — it silently
// runs the people-search against the WRONG city (the confirmed "Whistler → Vancouver" bug). Small
// towns (Whistler, Squamish, …) must resolve via the authenticated LIVE typeahead to their REAL geo,
// or fail clean (id:null) so the app prompts rather than opening a mis-directed search. Only add an
// entry here once its id is confirmed to name that exact place.
const CURATED_GEO_URNS = {
  vancouver: '103366113',
  toronto: '100025096',
  montreal: '104794782',
  calgary: '104043376',
  'new york': '102571732',
  'new york city': '102571732',
  'san francisco': '102277331',
  'san francisco bay area': '90000084',
  'los angeles': '102448103',
  seattle: '104116203',
  boston: '102380872',
  chicago: '103112676',
  austin: '104472865',
  london: '102257491',
  'greater london': '90009496',
  paris: '104246759',
  berlin: '103035651',
  amsterdam: '103202174',
  sydney: '104769905',
  singapore: '102454443',
  // USER-VERIFIED small town: 101937842 is LinkedIn's Whistler, BC geo — confirmed by the owner's own
  // first-degree people search (`geoUrn=["101937842"]&network=["F"]`) returning multiple pages of
  // Whistler connections. This satisfies the "only add once the id is confirmed to name that exact
  // place" rule above; it's a real Whistler geo, not a wrong-region approximation, so it will NOT
  // reintroduce the "Whistler → Vancouver" bug. Live typeahead is still preferred when it resolves.
  whistler: '101937842',
  canada: '101174742', // country-level (corroborated: LinkedIn Bing-geo docs + scraper lists)
  // FIX: '90009496' is LinkedIn's "London Area, United Kingdom" geo — it was NEVER Greater Vancouver
  // (copy/paste drift). Point the Vancouver-metro alias at the Vancouver city geo instead.
  'greater vancouver': '103366113',
};

/**
 * LEGACY REST typeahead URL. As of the 2024+ web releases this `voyager/api/typeahead/hitsV2` endpoint
 * is DEPRECATED and returns HTTP 404 for the GEO use-case (confirmed in live logs). It is kept only as a
 * best-effort fallback in the resolution chain — the primary path is now the GraphQL typeahead below.
 * `useCase=GEO_ABBREVIATED` + `q=type&type=GEO` scope it to geo entities on releases where it still works.
 */
function typeaheadUrl(placeName) {
  const q = encodeURIComponent(String(placeName || '').trim());
  return `https://www.linkedin.com/voyager/api/typeahead/hitsV2?keywords=${q}&origin=OTHER&q=type&type=GEO&useCase=GEO_ABBREVIATED`;
}

// The current geo typeahead lives behind LinkedIn's Voyager GraphQL layer, keyed by a `queryId` whose
// trailing hash ROTATES with every web release (e.g. `voyagerSearchDashReusableTypeahead.abc123…`).
// The hash therefore MUST be discovered live (see main.js `linkedinDiscoverQueryId`) — never hardcoded.
const REUSABLE_TYPEAHEAD_QUERY_PREFIX = 'voyagerSearchDashReusableTypeahead';

/**
 * True when `queryId` looks like a current reusable-typeahead GraphQL query id, i.e.
 * `voyagerSearchDashReusableTypeahead.<hash>`. The hash is release-specific, so we validate only the
 * stable prefix + a plausible hash tail (alphanumeric/`_`/`-`) rather than any exact value.
 */
function isReusableTypeaheadQueryId(queryId) {
  const s = String(queryId == null ? '' : queryId).trim();
  return new RegExp(`^${REUSABLE_TYPEAHEAD_QUERY_PREFIX}\\.[A-Za-z0-9_-]{4,}$`).test(s);
}

/**
 * Build the CURRENT Voyager GraphQL geo-typeahead URL for `placeName`, using a live-discovered
 * `queryId`. Returns '' when the place is blank or the queryId isn't a recognized reusable-typeahead id
 * (caller then falls back to the REST typeahead / curated map).
 *
 * GraphQL `variables` are RestLi-encoded (parens/colons/commas are STRUCTURAL and must stay literal —
 * only the keyword VALUE is percent-encoded). This mirrors the known reusable-typeahead GEO shape:
 *   variables=(keywords:<place>,query:(typeaheadUseCase:GEO,typeaheadFilterQuery:(geoSearchTypes:List(...))))
 *
 * ⚠️ SHAPE CAVEAT: the exact `variables` keys can drift between web releases and could NOT be confirmed
 * against a live capture here. This builder is the ONE place to adjust if a devtools Network capture of
 * a real geo typeahead shows different keys — the response PARSING (extractGeoIdFromTypeahead) is shape
 * agnostic and already handles the GraphQL body, so a shape tweak here doesn't ripple elsewhere.
 */
function graphqlTypeaheadUrl(placeName, queryId) {
  const kw = String(placeName || '').trim();
  if (!kw || !isReusableTypeaheadQueryId(queryId)) return '';
  const variables =
    `(keywords:${encodeURIComponent(kw)},` +
    'query:(typeaheadUseCase:GEO,' +
    'typeaheadFilterQuery:(geoSearchTypes:List(MARKET_AREA,COUNTRY_REGION,ADMIN_DIVISION_1,ADMIN_DIVISION_2,CITY))))';
  return `https://www.linkedin.com/voyager/api/graphql?variables=${variables}&queryId=${encodeURIComponent(String(queryId).trim())}`;
}

/**
 * Pull a numeric geo id out of a urn / faceted-search value. Handles the shapes LinkedIn's Voyager
 * layer has used over time:
 *   urn:li:geo:123 · urn:li:fs_geo:123 · urn:li:fsd_geo:123 · urn:li:fsd_geoLocation:(123,...) ·
 *   geoUrn="123" (faceted-search param) · a bare "123".
 * Returns '' when nothing looks like a geo id.
 */
function geoIdFromUrn(value) {
  const s = String(value == null ? '' : value);
  // Canonical urn form (fs_/fsd_ prefixes + the newer fsd_geoLocation, optionally wrapped in "(").
  let m = s.match(/urn:li:(?:fs_|fsd_)?geo(?:location)?:\(?(\d{3,})/i);
  if (m) return m[1];
  // Faceted-search parameter form, e.g. geoUrn=["103366113"] / geoUrn:103366113.
  m = s.match(/\bgeoUrn\b\D{0,8}(\d{3,})/i);
  if (m) return m[1];
  // A bare numeric id (a value that is only the id).
  m = s.match(/^\s*(\d{3,})\s*$/);
  return m ? m[1] : '';
}

/**
 * Parse the geo URN id out of a rendered people-search RESULTS URL. This is the GROUND TRUTH the
 * UI-driven Locations filter produces: after the user picks a location suggestion and applies, LinkedIn
 * pushes a URL like
 *   …/search/results/people/?geoUrn=%5B%22101937842%22%5D&network=%5B%22F%22%5D&origin=FACETED_SEARCH
 * i.e. `geoUrn=["101937842"]` percent-encoded. We decodeURIComponent first (so `%5B%22…%22%5D` becomes
 * `["…"]`) — WITHOUT decoding, the `%22` percent-digits sit between the param name and the real id and
 * defeat a naive scan — then take the first 3+ digit run after the `geoUrn` param. Handles the encoded,
 * already-decoded (`geoUrn=["…"]`), bracket-less (`geoUrn=101937842`) and colon (`geoUrn:101937842`)
 * shapes. Returns '' when the URL carries no geoUrn (caller then falls through the resolution chain).
 */
function parseGeoUrnFromResultsUrl(url) {
  const raw = String(url == null ? '' : url);
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // A malformed %xx sequence elsewhere in the URL — fall back to the raw string. The regex below still
    // handles the STILL-encoded `geoUrn=%5B%22…` form directly, so a broken decode isn't fatal.
    decoded = raw;
  }
  // Between the `geoUrn` param and its numeric id sits a short run of separators — either decoded
  // (`=["`) or still-encoded (`%5B%22`). We consume `%5B`/`%22` as WHOLE tokens (never char-by-char) so
  // their own inner digits (the 5 in %5B, the 22 in %22) can't be mistaken for the geo id.
  const m = decoded.match(/geoUrn(?:%5B|%5D|%22|[=:[\]"'\s])*?(\d{3,})/i);
  return m ? m[1] : '';
}

/**
 * Recursively scan an arbitrary typeahead node for the first geo id. LinkedIn nests the id in
 * different places across shapes (top-level `targetUrn`/`entity`, nested `entityLockupView.*Urn`,
 * `hits[].entity`, etc.), so rather than hard-code paths we walk the whole element, preferring
 * geo-flavoured keys, and only pull an id out of a string that actually mentions a geo urn/param.
 */
function scanForGeoId(node, depth = 0) {
  // Depth 8 (was 6): the GraphQL typeahead nests the geo urn deeper than the old REST shape
  // (data → queryRoot → elements[] → entityLockup → *Urn), so a too-shallow cap silently missed it.
  if (node == null || depth > 8) return '';
  if (typeof node === 'number') return '';
  if (typeof node === 'string') {
    // Only consider strings that look geo-related, so an unrelated numeric urn (organisation, profile,
    // …) can never masquerade as a geo id.
    return /geo/i.test(node) ? geoIdFromUrn(node) : '';
  }
  if (Array.isArray(node)) {
    for (const v of node) {
      const id = scanForGeoId(v, depth + 1);
      if (id) return id;
    }
    return '';
  }
  if (typeof node === 'object') {
    // Prefer geo-flavoured keys (e.g. `geoUrn`, `objectUrn` on a geo element) before a blind walk.
    for (const [k, v] of Object.entries(node)) {
      if (/geo/i.test(k) && (typeof v === 'string' || typeof v === 'number')) {
        const id = geoIdFromUrn(String(v));
        if (id) return id;
      }
    }
    for (const v of Object.values(node)) {
      const id = scanForGeoId(v, depth + 1);
      if (id) return id;
    }
  }
  return '';
}

/**
 * Collect the array of typeahead result "elements" to scan, from EITHER shape:
 *   • REST (hitsV2):   `{ elements: [...] }`            → the top-level `elements`.
 *   • GraphQL:         `{ data: { <queryRoot>: { elements: [...] } } }` → the nested `elements`.
 * When a GraphQL body carries no obvious `elements` array we return `[data]` so the deep scan still has
 * something to walk; `[]` when neither shape matches. Keeps extraction/diagnostics shape-agnostic.
 */
function collectTypeaheadElements(json) {
  if (!json || typeof json !== 'object') return [];
  if (Array.isArray(json.elements)) return json.elements;
  const data = json.data;
  if (data && typeof data === 'object') {
    for (const v of Object.values(data)) {
      if (v && typeof v === 'object' && Array.isArray(v.elements)) return v.elements;
    }
    return [data];
  }
  return [];
}

/**
 * Defensively dig a geo URN id out of a typeahead JSON body (REST or GraphQL). LinkedIn's Voyager shape
 * drifts, so we deep-scan each element (targetUrn / entity / trackingUrn / nested entityLockup /
 * hits[].entity / …) and take the first that yields a numeric geo id. Returns '' when nothing looks
 * like a geo URN (caller falls back to the next link in the resolution chain).
 */
function extractGeoIdFromTypeahead(json) {
  for (const el of collectTypeaheadElements(json)) {
    const id = scanForGeoId(el, 0);
    if (id) return id;
  }
  return '';
}

/**
 * DEBUG-only summary of a typeahead outcome — element count, how many elements carried a geo id, and
 * the id we'd pick. Contains NO PII / cookies (just counts + a numeric id), safe to log behind
 * DUNBAR_DEBUG so the next live failure is diagnosable.
 */
function typeaheadDiagnostics(json) {
  const elements = collectTypeaheadElements(json);
  let geoIdCount = 0;
  for (const el of elements) {
    if (scanForGeoId(el, 0)) geoIdCount += 1;
  }
  return { elementCount: elements.length, geoIdCount, firstId: extractGeoIdFromTypeahead(json) };
}

/**
 * Normalize a place / location display string to a comparison key: diacritics stripped, lower-cased,
 * punctuation collapsed to single spaces, trimmed. Mirrors the `nameMatchKey` philosophy (the import's
 * person-name matcher) but for GEO strings, so "Whistler, B.C." and "whistler bc" compare equal. Pure +
 * exported so the same normalization backs BOTH the headless best-match unit tests and the in-page UI
 * suggestion picker (which reimplements the identical logic inline, since it runs in the page context).
 */
function geoNameKey(s) {
  return String(s == null ? '' : s)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip combining diacritics
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Deep-find the human display label of a typeahead element, preferring the fields LinkedIn uses for the
 * suggestion title across shapes: `displayText`, `title` (string OR `{ text }`), then a generic `text` /
 * `name`. Checks those direct fields at each object level BEFORE recursing (so a nested `subtitle.text`
 * like "Region" can't win over the real `title.text`). Returns '' when no label is present.
 */
function extractSuggestionText(node, depth = 0) {
  if (node == null || depth > 8 || typeof node === 'number' || typeof node === 'string') return '';
  if (Array.isArray(node)) {
    for (const v of node) {
      const t = extractSuggestionText(v, depth + 1);
      if (t) return t;
    }
    return '';
  }
  if (typeof node === 'object') {
    if (typeof node.displayText === 'string' && node.displayText.trim()) return node.displayText.trim();
    if (node.title) {
      if (typeof node.title === 'string' && node.title.trim()) return node.title.trim();
      if (typeof node.title === 'object' && typeof node.title.text === 'string' && node.title.text.trim()) {
        return node.title.text.trim();
      }
    }
    if (typeof node.text === 'string' && node.text.trim()) return node.text.trim();
    if (typeof node.name === 'string' && node.name.trim()) return node.name.trim();
    for (const v of Object.values(node)) {
      const t = extractSuggestionText(v, depth + 1);
      if (t) return t;
    }
  }
  return '';
}

/**
 * Flatten a typeahead JSON body (REST `hitsV2` OR GraphQL) into `[{ id, text }]` geo suggestions — the
 * numeric geo id (via the shape-agnostic deep scan) plus its display label. Elements without a geo id
 * are dropped. Shared by the resolver's best-match selection so a multi-result typeahead resolves to the
 * suggestion that actually NAMES the searched place, not merely the first geo in the list.
 */
function extractGeoSuggestions(json) {
  const suggestions = [];
  for (const el of collectTypeaheadElements(json)) {
    const id = scanForGeoId(el, 0);
    if (!id) continue;
    suggestions.push({ id, text: extractSuggestionText(el, 0) });
  }
  return suggestions;
}

/**
 * Pick the geo suggestion that best matches `placeName`, by normalized-name comparison:
 *   exact match > first-token / prefix match ("Whistler" ⊂ "Whistler, British Columbia, Canada") >
 *   substring either way > (last resort) the first suggestion with an id.
 * Returns the chosen `{ id, text }` or null when the list is empty. Pure + exported for unit testing; it
 * is the SAME selection the in-page Locations-filter driver applies to the live suggestion listbox.
 */
function pickBestGeoSuggestion(placeName, suggestions) {
  const list = (Array.isArray(suggestions) ? suggestions : []).filter((s) => s && s.id);
  if (list.length === 0) return null;
  const target = geoNameKey(placeName);
  if (!target) return list[0]; // no place to match on → the first geo is the only sensible pick
  const scoreOf = (text) => {
    const key = geoNameKey(text);
    if (!key) return 0;
    if (key === target) return 4;
    if (key.split(' ')[0] === target || key.startsWith(`${target} `)) return 3;
    if (key.includes(target) || target.includes(key)) return 2;
    return 0;
  };
  let best = list[0];
  let bestScore = scoreOf(list[0].text);
  for (let i = 1; i < list.length; i += 1) {
    const s = scoreOf(list[i].text);
    if (s > bestScore) {
      best = list[i];
      bestScore = s;
    }
  }
  return best;
}

/**
 * Resolve a place string to a LinkedIn geo URN id via a resilient, GENERAL (non-curated) chain:
 *   0) UI-driven Locations filter — the PREFERRED, most robust path. An injected `resolveViaLocationsFilter`
 *      drives LinkedIn's OWN people-search Locations filter (in the authenticated window), picks the top
 *      matching suggestion, applies, and reads the ground-truth geoUrn out of the resulting page URL.
 *      Needs no private API and works for ARBITRARY cities.
 *   1) GraphQL typeahead  — the CURRENT typeahead endpoint. Requires an injected `discoverQueryId` (the
 *      rotating queryId hash, ideally sniffed from the UI's own live traffic) + `fetchJson`.
 *   2) REST typeahead     — the LEGACY `hitsV2` endpoint (now usually HTTP 404). Best-effort fallback.
 *   3) Curated map        — VERIFIED major-metro ids only, kept ONLY as an OFFLINE last resort.
 * Never throws — any failure just advances to the next link, and an unknown place resolves to
 * `{ id: null, via: 'none' }` so the caller opens NO (mis-directed) search.
 *
 * @param {string} placeName
 * @param {{
 *   resolveViaLocationsFilter?: (place:string) => Promise<string|null>,
 *   fetchJson?: (url:string) => Promise<any>,
 *   discoverQueryId?: () => Promise<string|null>,
 *   dlog?: (msg:string)=>void,
 * }} [opts]
 *   `resolveViaLocationsFilter(place)` drives the live Locations-filter UI and returns the URL-embedded
 *   geo id (or null) — wired in main.js to the persist:linkedin window. `fetchJson(url)` performs an
 *   authenticated GET→JSON. `discoverQueryId()` returns the live `voyagerSearchDashReusableTypeahead.<hash>`
 *   queryId (or null); omit all three in tests to exercise the curated path. `dlog`, when provided,
 *   receives DEBUG-only diagnostics (element/geo counts + picked id + HTTP-ish outcome — no PII/cookies).
 * @returns {Promise<{ id: string|null, via: 'ui'|'graphql'|'typeahead'|'curated'|'none' }>}
 */
async function resolvePlaceToGeoUrn(placeName, opts = {}) {
  const place = String(placeName || '').trim();
  if (!place) return { id: null, via: 'none' };
  const resolveViaLocationsFilter =
    typeof opts.resolveViaLocationsFilter === 'function' ? opts.resolveViaLocationsFilter : null;
  const fetchJson = typeof opts.fetchJson === 'function' ? opts.fetchJson : null;
  const discoverQueryId = typeof opts.discoverQueryId === 'function' ? opts.discoverQueryId : null;
  const dlog = typeof opts.dlog === 'function' ? opts.dlog : null;

  // Shared per-attempt diagnostics (counts + picked id only — no cookies/bodies), so a live "could not
  // resolve" is diagnosable without unconditional logging.
  const logAttempt = (kind, json, id) => {
    if (!dlog) return;
    const diag = typeaheadDiagnostics(json);
    dlog(
      `[linkedin-geo] ${kind} typeahead "${place}": elements=${diag.elementCount}, ` +
        `geoUrns=${diag.geoIdCount}, resolvedId=${id || 'none'}`,
    );
  };

  // Pick the best-NAMED geo out of a typeahead body (so a multi-suggestion response resolves to the
  // suggestion that actually names the place), falling back to the first geo id when nothing name-matches.
  const idFromTypeaheadBody = (json) => {
    const best = pickBestGeoSuggestion(place, extractGeoSuggestions(json));
    if (best && best.id) return best.id;
    return extractGeoIdFromTypeahead(json);
  };

  // 0) UI-driven Locations filter (PREFERRED). Read the ground-truth geoUrn straight out of the URL the
  //    filter produces — a general resolver for any city, no private API and no curated entry needed.
  if (resolveViaLocationsFilter) {
    try {
      const raw = await resolveViaLocationsFilter(place);
      const id = String(raw == null ? '' : raw).trim();
      if (/^\d{3,}$/.test(id)) {
        if (dlog) dlog(`[linkedin-geo] "${place}" resolved via Locations-filter UI → geo ${id}`);
        return { id, via: 'ui' };
      }
      if (dlog) dlog(`[linkedin-geo] Locations-filter UI did not resolve "${place}" — trying typeahead`);
    } catch (err) {
      if (dlog) dlog(`[linkedin-geo] Locations-filter UI "${place}" threw: ${(err && err.message) || String(err)}`);
    }
  }

  if (fetchJson) {
    // 1) GraphQL typeahead (current). Discover the rotating queryId live; skip cleanly if unavailable.
    if (discoverQueryId) {
      try {
        const queryId = await discoverQueryId();
        const url = queryId ? graphqlTypeaheadUrl(place, queryId) : '';
        if (url) {
          const json = await fetchJson(url);
          const id = idFromTypeaheadBody(json);
          logAttempt('graphql', json, id);
          if (id) return { id, via: 'graphql' };
        } else if (dlog) {
          dlog(
            `[linkedin-geo] graphql typeahead skipped for "${place}" — queryId ` +
              `${queryId ? `unrecognized (${queryId})` : 'discovery returned none'}`,
          );
        }
      } catch (err) {
        if (dlog) dlog(`[linkedin-geo] graphql typeahead "${place}" threw: ${(err && err.message) || String(err)}`);
      }
    }

    // 2) Legacy REST typeahead (hitsV2) — deprecated (usually 404) but tried for resilience.
    try {
      const json = await fetchJson(typeaheadUrl(place));
      const id = idFromTypeaheadBody(json);
      logAttempt('rest', json, id);
      if (id) return { id, via: 'typeahead' };
    } catch (err) {
      if (dlog) dlog(`[linkedin-geo] rest typeahead "${place}" threw: ${(err && err.message) || String(err)}`);
    }
  }

  // 3) Curated fallback (VERIFIED major-metro ids only).
  const curated = CURATED_GEO_URNS[place.toLowerCase()];
  if (curated) {
    if (dlog) dlog(`[linkedin-geo] "${place}" resolved via curated fallback → geo ${curated}`);
    return { id: curated, via: 'curated' };
  }
  // Clean miss: every live attempt found nothing and there is no VERIFIED curated entry. We return null
  // so the caller opens NO search (better than mis-directing to a wrong-region geo). Surface it in debug
  // so a live click makes the failure — and that live typeahead, not curated, was the decider — obvious.
  if (dlog) dlog(`[linkedin-geo] "${place}" did not resolve (live typeahead empty, no curated entry) → no search`);
  return { id: null, via: 'none' };
}

// ── Auth-wall detection ────────────────────────────────────────────────────────────────────────

/**
 * True when a landed LinkedIn URL is a sign-in / verification wall (login, checkpoint/CAPTCHA, the
 * public `authwall`, or the legacy `uas/login`) rather than a signed-in page. LinkedIn redirects
 * `linkedin.com/login` to `/feed` when a valid session cookie exists, so "we asked for /login and are
 * STILL on a login/checkpoint/authwall URL" is the honest not-signed-in signal — a bare
 * `linkedin.com` host test is NOT (the login page is on linkedin.com too). Pure + exported so the
 * auth-open handler and the page scraper share ONE definition (and it unit-tests without Electron).
 * Returns false for a blank/nullish input.
 */
function isLinkedinAuthWallUrl(url) {
  return /\/(login|checkpoint|authwall)|uas\/login/i.test(String(url || ''));
}

// ── People-search URL construction ───────────────────────────────────────────────────────────────

/**
 * Build a FIRST-DEGREE, geo-filtered people search URL. Matches LinkedIn's known faceted-search shape:
 *   https://www.linkedin.com/search/results/people/?geoUrn=%5B"<id>"%5D&network=%5B"F"%5D&keywords=<opt>&origin=FACETED_SEARCH
 * `network=["F"]` restricts to first-degree connections; `geoUrn=["<id>"]` filters by place. `keywords`
 * is optional (omitted when blank) and URL-encoded. `page` (>1) appends LinkedIn's `&page=N` paginator.
 *
 * @param {{ geoUrn:string, keywords?:string, page?:number }} o
 * @returns {string}
 */
function buildPeopleSearchUrl({ geoUrn, keywords, page } = {}) {
  const id = String(geoUrn == null ? '' : geoUrn).trim();
  if (!id) throw new TypeError('buildPeopleSearchUrl: geoUrn is required');
  const parts = [`geoUrn=%5B"${id}"%5D`, 'network=%5B"F"%5D'];
  const kw = String(keywords == null ? '' : keywords).trim();
  if (kw) parts.push(`keywords=${encodeURIComponent(kw)}`);
  parts.push('origin=FACETED_SEARCH');
  const p = Number(page);
  if (Number.isFinite(p) && p > 1) parts.push(`page=${Math.floor(p)}`);
  return `https://www.linkedin.com/search/results/people/?${parts.join('&')}`;
}

// ── Result-card scraping (DEFENSIVE, string-based, no browser) ────────────────────────────────────
//
// ALL LinkedIn-markup coupling lives in SELECTORS below — when LinkedIn's DOM drifts, this is the ONE
// place to update. `scrapeResultCards` segments the page into per-result blocks, then extracts four
// fields from each with the isolated patterns. Anything it can't recognize yields [] (never a throw),
// so a layout change degrades to "couldn't read results" rather than crashing the search.
const SELECTORS = {
  // Each search result is a container whose class includes ONE of these. LinkedIn has used
  // `reusable-search__result-container` (older) and `entity-result` (newer) — we segment on either.
  cardContainerClasses: ['reusable-search__result-container', 'entity-result__item', 'entity-result'],
  // CURRENT (obfuscated) markup: the class names are hashed and meaningless, but the primary results
  // list is still a semantic `role="list"` whose direct children are `role="listitem"` result cards.
  // This is the ONE stable, current handle for the TRUE geo-filtered results — everything OUTSIDE these
  // listitems (a "People also viewed" / "More profiles for you" aside, PYMK, promoted, nav) is NOT in
  // the geo filter and must be excluded. Matched case-insensitively, quote-agnostic.
  listItemRoleRe: /\brole\s*=\s*["']listitem["']/gi,
  // The person's profile link + name: an <a> whose href points at a `/in/<slug>` profile. The VISIBLE
  // name sits in a nested `<span aria-hidden="true">` (the sibling visually-hidden span holds the
  // "View <name>'s profile" a11y text, which we ignore).
  profileHrefNeedle: '/in/',
  ariaHiddenNameRe: /<span[^>]*aria-hidden="true"[^>]*>([\s\S]*?)<\/span>/i,
  // Headline (current role) — the entity-result primary subtitle line.
  headlineClass: 'entity-result__primary-subtitle',
  // Location — the entity-result secondary subtitle line.
  locationClass: 'entity-result__secondary-subtitle',
};

/** Decode the handful of HTML entities LinkedIn emits in card text. */
function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&rsquo;|&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)));
}

/** Strip tags, decode entities, collapse whitespace → clean visible text. */
function cleanText(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Regex that matches an opening tag whose class attribute contains `className`. */
function openTagWithClassRe(className) {
  return new RegExp(`<[a-z0-9]+\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, 'i');
}

/** Byte offsets of every card-container opening tag, used to slice the page into per-result blocks. */
function cardBoundaryOffsets(html) {
  const offsets = [];
  for (const cls of SELECTORS.cardContainerClasses) {
    const re = new RegExp(`<[a-z0-9]+\\b[^>]*class="[^"]*\\b${cls}\\b[^"]*"`, 'gi');
    let m;
    while ((m = re.exec(html)) !== null) offsets.push(m.index);
    if (offsets.length) break; // first recognized container class wins (don't double-segment)
  }
  return [...new Set(offsets)].sort((a, b) => a - b);
}

/** The visible text of the first element on the card whose class contains `className`, or ''. */
function textOfClass(cardHtml, className) {
  const open = openTagWithClassRe(className).exec(cardHtml);
  if (!open) return '';
  const start = open.index + open[0].length;
  // Subtitle elements hold only text/spans (no nested block of the same tag in practice), so stop at
  // the next close tag. cleanText strips any inner spans.
  const rest = cardHtml.slice(start);
  const close = rest.search(/<\/(div|span|p|li)>/i);
  return cleanText(close === -1 ? rest : rest.slice(0, close));
}

/** Extract `{ name, profileUrl }` from the first `/in/` profile anchor on the card. */
function nameAndUrlFromCard(cardHtml) {
  const anchorRe = /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(cardHtml)) !== null) {
    const href = m[1];
    if (!href.includes(SELECTORS.profileHrefNeedle)) continue;
    const inner = m[2];
    const aria = SELECTORS.ariaHiddenNameRe.exec(inner);
    const name = cleanText(aria ? aria[1] : inner)
      // Drop the a11y "View <name>'s profile" text if the aria span wasn't present.
      .replace(/^View\s+.*?profile$/i, '')
      .trim();
    if (!name) continue;
    return { name, profileUrl: normalizeProfileUrl(href) };
  }
  return null;
}

/** Trim tracking query/fragment off a profile URL, keeping the stable `/in/<slug>` form. */
function normalizeProfileUrl(href) {
  let url = decodeEntities(String(href || '')).trim();
  url = url.split('#')[0].split('?')[0];
  // Make protocol-relative / path-only hrefs absolute for stability.
  if (url.startsWith('/')) url = `https://www.linkedin.com${url}`;
  return url.replace(/\/+$/, '');
}

/**
 * True when `s` looks like a real person's display name (has a letter, isn't an a11y stub or a URL).
 * Guards the anchor-first extractor from picking up "View <name>'s profile" leftovers, empty image
 * anchors, or a stray URL fragment as the name.
 */
function isPlausibleName(s) {
  const t = String(s || '').trim();
  if (t.length < 2 || t.length > 120) return false;
  if (!/[a-z]/i.test(t)) return false; // must contain a letter
  if (/https?:|linkedin\.com|\/in\//i.test(t)) return false; // not a URL fragment
  if (/^view\b.*\bprofile$/i.test(t)) return false; // unstripped a11y label
  return true;
}

/**
 * Derive a person's display name from a single `/in/` profile anchor. LinkedIn renders the VISIBLE
 * name in a nested `<span aria-hidden="true">` (with a sibling visually-hidden "View <name>'s profile"
 * a11y span), but the image/link anchor sometimes carries only an `aria-label`. We try, in order: the
 * aria-hidden span → the cleaned inner text minus any "View … profile" a11y run → the anchor's
 * `aria-label` (stripped of the "View …'s profile" wrapper). Returns '' when nothing plausible remains.
 *
 * @param {string} openTag  the anchor's opening `<a …>` tag (for aria-label)
 * @param {string} inner    the anchor's inner HTML
 */
function nameFromAnchor(openTag, inner) {
  const aria = SELECTORS.ariaHiddenNameRe.exec(inner);
  if (aria) {
    const n = cleanText(aria[1]);
    if (isPlausibleName(n)) return n;
  }
  // Cleaned inner text with any embedded "View <name>'s profile" a11y run removed.
  const inn = cleanText(inner)
    .replace(/\bview\s+.*?\bprofile\b/gi, '')
    .trim();
  if (isPlausibleName(inn)) return inn;
  // Fall back to the anchor's aria-label, e.g. `aria-label="View Ada Lovelace’s profile"`.
  const al = /aria-label="([^"]*)"/i.exec(openTag || '');
  if (al) {
    let n = decodeEntities(al[1]).trim();
    const m = /^view\s+(.*?)[’'`]s\s+profile$/i.exec(n);
    if (m) n = m[1].trim();
    if (isPlausibleName(n)) return n;
  }
  return '';
}

/**
 * PRIMARY, layout-resilient extraction: build result entries straight from the `/in/` profile anchors
 * on the page, independent of LinkedIn's (frequently-renamed) result-container class names. LinkedIn
 * renders several `/in/<slug>` anchors per person (the avatar link + the name link), so we group
 * anchors by their normalized profile URL, keep the first that yields a plausible name, and use each
 * person's FIRST anchor offset to segment the page — then best-effort read the headline/location from
 * that segment via the class SELECTORS (present in older markup, simply empty in newer markup).
 * Returns [] when the page carries no profile anchors (caller falls back to the class-based path).
 */
function scrapeByProfileAnchors(html) {
  const anchorRe = /<a\b([^>]*)href="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/gi;
  // profileUrl → { firstOffset, name }
  const byUrl = new Map();
  const order = [];
  let m;
  while ((m = anchorRe.exec(html)) !== null) {
    const href = m[2];
    if (!href.includes(SELECTORS.profileHrefNeedle)) continue; // not a /in/ profile link
    const profileUrl = normalizeProfileUrl(href);
    if (!profileUrl.includes('/in/')) continue; // normalized away from a profile → skip
    const openTag = `<a ${m[1]}href="${href}"${m[3]}>`;
    const name = nameFromAnchor(openTag, m[4]);
    if (!byUrl.has(profileUrl)) {
      byUrl.set(profileUrl, { firstOffset: m.index, name });
      order.push(profileUrl);
    } else if (name) {
      const entry = byUrl.get(profileUrl);
      if (!entry.name) entry.name = name; // fill the name from a later (name-bearing) anchor
    }
  }
  if (order.length === 0) return [];

  // Segment the page by each person's FIRST anchor offset so headline/location can be read from the
  // slice that belongs to that result (best-effort; empty when the class isn't present).
  const bounds = order
    .map((url) => ({ url, offset: byUrl.get(url).firstOffset }))
    .sort((a, b) => a.offset - b.offset);
  const cards = [];
  for (let i = 0; i < bounds.length; i += 1) {
    const { url, offset } = bounds[i];
    const end = i + 1 < bounds.length ? bounds[i + 1].offset : html.length;
    const segment = html.slice(offset, end);
    const name = byUrl.get(url).name;
    if (!name) continue; // an anchor with no readable name isn't a usable person result
    cards.push({
      name,
      headline: textOfClass(segment, SELECTORS.headlineClass),
      location: textOfClass(segment, SELECTORS.locationClass),
      profileUrl: url,
    });
  }
  return cards;
}

/**
 * FALLBACK extraction: the original class-name-driven path. Segments the page on the known
 * result-container classes (SELECTORS.cardContainerClasses) and reads name/headline/location/profileUrl
 * from each block. Used only when the anchor-first path finds nothing.
 */
function scrapeByContainerClasses(html) {
  const bounds = cardBoundaryOffsets(html);
  if (bounds.length === 0) return [];
  const cards = [];
  for (let i = 0; i < bounds.length; i += 1) {
    const start = bounds[i];
    const end = i + 1 < bounds.length ? bounds[i + 1] : html.length;
    const cardHtml = html.slice(start, end);
    const idurl = nameAndUrlFromCard(cardHtml);
    if (!idurl) continue; // a container with no profile anchor isn't a person result
    cards.push({
      name: idurl.name,
      headline: textOfClass(cardHtml, SELECTORS.headlineClass),
      location: textOfClass(cardHtml, SELECTORS.locationClass),
      profileUrl: idurl.profileUrl,
    });
  }
  return cards;
}

/** Byte offsets of every `role="listitem"` attribute — one per primary search-result card. */
function listItemBoundaryOffsets(html) {
  const offsets = [];
  const re = new RegExp(SELECTORS.listItemRoleRe.source, 'gi');
  let m;
  while ((m = re.exec(html)) !== null) offsets.push(m.index);
  return offsets;
}

/**
 * PRIMARY, SCOPED extraction for the CURRENT (obfuscated) markup. Segments the page on `role="listitem"`
 * boundaries — the direct children of the results `role="list"` — and keeps EXACTLY ONE person per
 * listitem: the card's FIRST `/in/` profile anchor. This is the fix for the "tagged people who aren't in
 * the city" bug:
 *   • Anchors OUTSIDE any listitem — the "People also viewed" / "More profiles for you" asides, PYMK,
 *     promoted/discovery modules, nav — are never in the geo filter and are now excluded (they belong to
 *     no listitem, so they're never scanned).
 *   • Anchors INSIDE a listitem but AFTER its first profile — the within-card mutual-connections facepile
 *     ("Dario Meli, Noel Pullen & 3 other mutual connections") — are also excluded: only the first
 *     `/in/` anchor (the result subject, whose card-overlay/avatar/name links all share that one slug)
 *     is kept; later, different-slug anchors in the same card are ignored.
 * The card's name is read from the first same-slug anchor that yields a plausible name (LinkedIn renders
 * an empty avatar/overlay link before the name link). Headline/location are best-effort via the legacy
 * class selectors (absent in obfuscated markup → ''), which don't affect friend matching. Returns [] when
 * the page has no `role="listitem"` (caller falls back to the anchor-first / class-based paths).
 */
function scrapeByResultList(html) {
  const bounds = listItemBoundaryOffsets(html);
  if (bounds.length === 0) return [];
  const anchorRe = /<a\b([^>]*)href="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/gi;
  const cards = [];
  const seen = new Set();
  for (let i = 0; i < bounds.length; i += 1) {
    const start = bounds[i];
    const end = i + 1 < bounds.length ? bounds[i + 1] : html.length;
    const region = html.slice(start, end);
    // The card's primary profile = its FIRST /in/ anchor; later different-slug anchors are mutuals.
    let primaryUrl = '';
    let name = '';
    anchorRe.lastIndex = 0;
    let m;
    while ((m = anchorRe.exec(region)) !== null) {
      const href = m[2];
      if (!href.includes(SELECTORS.profileHrefNeedle)) continue;
      const url = normalizeProfileUrl(href);
      if (!url.includes('/in/')) continue;
      if (!primaryUrl) primaryUrl = url;
      if (url !== primaryUrl) continue; // a mutual-connection (different profile) → skip, not a result
      if (!name) {
        const openTag = `<a ${m[1]}href="${href}"${m[3]}>`;
        name = nameFromAnchor(openTag, m[4]);
      }
    }
    if (!primaryUrl || !name) continue; // an empty/actionless listitem (e.g. a "see all" row)
    if (seen.has(primaryUrl)) continue; // a friend can't appear twice in one page's list
    seen.add(primaryUrl);
    cards.push({
      name,
      headline: textOfClass(region, SELECTORS.headlineClass),
      location: textOfClass(region, SELECTORS.locationClass),
      profileUrl: primaryUrl,
    });
  }
  return cards;
}

/**
 * Extract `[{ name, headline, location, profileUrl }]` from a people-search page. Accepts an HTML
 * STRING (preferred — testable against a fixture) or a DOM-like object with `.documentElement.outerHTML`
 * / `.body.innerHTML` (a live browser document). Tries, in order: the SCOPED `role="listitem"` results
 * list (current markup — excludes aux modules + within-card mutuals), then the layout-resilient
 * `/in/`-anchor strategy, then the legacy class-name path. Returns [] (never throws) when none recognizes
 * anything, so a LinkedIn markup drift degrades gracefully.
 *
 * ⚠️ ORDER MATTERS: `scrapeByResultList` MUST run first. The anchor-first fallback grabs EVERY `/in/`
 * anchor on the page (incl. aux modules whose profiles are NOT geo-filtered) — running it ahead of the
 * scoped path is exactly what caused off-geo people (e.g. a "People also viewed" profile) to be tagged.
 *
 * @param {string|{documentElement?:{outerHTML?:string}, body?:{innerHTML?:string}}} dom
 * @returns {Array<{ name:string, headline:string, location:string, profileUrl:string }>}
 */
function scrapeResultCards(dom) {
  let html = '';
  if (typeof dom === 'string') html = dom;
  else if (dom && typeof dom === 'object') {
    html =
      (dom.documentElement && dom.documentElement.outerHTML) ||
      (dom.body && dom.body.innerHTML) ||
      '';
  }
  if (!html) return [];

  try {
    const scoped = scrapeByResultList(html);
    if (scoped.length) return scoped;
    const primary = scrapeByProfileAnchors(html);
    if (primary.length) return primary;
    return scrapeByContainerClasses(html);
  } catch {
    // Any parsing surprise degrades to "couldn't read results" rather than crashing the search.
    return [];
  }
}

// ── Orchestration (injectable — no Electron / IPC) ─────────────────────────────────────────────────

/**
 * A stable idempotency marker for "person P was geo-enriched for place X", reusing the SAME
 * linkedin_import_markers table (appdb.has/addLinkedinMarker) the connection import uses. Namespaced
 * `linkedin-geo:` so it can't collide with a connection fingerprint.
 */
function geoEnrichmentFingerprint(personId, placeValue) {
  const key = `${personId}\u0000${normalizePlaceKey(placeValue)}`;
  return `linkedin-geo:${crypto.createHash('sha1').update(key, 'utf8').digest('hex')}`;
}

/** Lowercased/trimmed/whitespace-collapsed place key — mirrors appdb.normalizeTagKey for the marker. */
function normalizePlaceKey(place) {
  return String(place == null ? '' : place).trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Default human-scale delay between page loads (ms). Overridable via `sleep`/`pageDelayMs` for tests. */
const DEFAULT_PAGE_DELAY_MS = 2500;

/**
 * Run a full geo-search enrichment end-to-end. All I/O is injected so this unit-tests without Electron.
 *
 * Pipeline: resolve the place → geo URN → for each (throttled, capped at `maxPages`) page, call the
 * injected `scrapePage(url)` (which navigates the persist:linkedin webview and returns page HTML) →
 * `scrapeResultCards` → match each scraped person by NAME to an EXISTING friend (buildNameIndex) → on a
 * confident match, write a `source:'location'` tag (value = the searched place) DIRECTLY via
 * `appdb.addPersonTag` under the writeQueue mutex. Unmatched people are SKIPPED (never auto-created) but
 * surfaced in `summary.unmatched` so the caller can report new-in-<place> candidates.
 * Idempotency: the write is keyed on the ACTUAL tag (deterministic id + a self-idempotent upsert), so a
 * re-scan re-tags a friend whose tag was REMOVED yet stays a no-op on an unchanged re-run.
 *
 * @param {object} o
 * @param {string} o.placeName  the human place the user searched (also the tag value, e.g. "Vancouver")
 * @param {Array<{personId:string, name:string}>} o.existingFriends  appdb.listContactsForSearch()
 * @param {(url:string) => Promise<string>} o.scrapePage  navigate + return page HTML (injected in main)
 * @param {object} o.appdb  lib/appdb (writeLinkedinLocationTag, addPersonTag, hasPersonTag)
 * @param {(fn:Function)=>Promise} o.runExclusive  lib/writeQueue.runExclusive (serializes the tag write)
 * @param {(op:string, input:object)=>Promise<any>} [o.forwardWrite]  reserved — the app-view bridge
 *        CANNOT yet carry a `source:'location'` tag (it hardcodes source='linkedin'), so the write goes
 *        straight to appdb; kept for interface parity + a future app-side follow-up.
 * @param {(place:string)=>Promise<string|null>} [o.resolveViaLocationsFilter]  UI-driven geo resolver
 *        (drives LinkedIn's Locations filter, reads the geoUrn from the URL) — preferred, most robust
 * @param {(url:string)=>Promise<any>} [o.fetchJson]  authenticated GET→JSON for typeahead resolution
 * @param {()=>Promise<string|null>} [o.discoverQueryId]  live GraphQL reusable-typeahead queryId lookup
 * @param {string} [o.keywords]  optional people-search keywords
 * @param {number} [o.maxPages=2]  page cap (low, by design)
 * @param {(ms:number)=>Promise<void>} [o.sleep]  throttle between pages (default: real setTimeout)
 * @param {number} [o.pageDelayMs]  delay per page when using the default sleep
 * @param {(msg:string)=>void} [o.log]
 * @param {(msg:string)=>void} [o.dlog]  DUNBAR_DEBUG-gated diagnostics logger (typeahead outcome, etc.)
 * @returns {Promise<{ searched:string, geoUrn:string|null, resolvedVia:string, scraped:number,
 *            matched:number, enriched:number, skipped:number,
 *            plan:Array<{personId:string, name:string, location:string}>,
 *            unmatched:Array<{name:string, profileUrl:string}> }>}
 */
async function runGeoEnrichment(o = {}) {
  const {
    placeName,
    existingFriends,
    scrapePage,
    appdb,
    runExclusive,
    forwardWrite,
    resolveViaLocationsFilter,
    fetchJson,
    discoverQueryId,
    keywords,
    maxPages = 2,
    pageDelayMs = DEFAULT_PAGE_DELAY_MS,
    log,
    dlog,
  } = o;
  const warn = typeof log === 'function' ? log : () => {};
  const sleep =
    typeof o.sleep === 'function' ? o.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const place = String(placeName || '').trim();
  const tagValue = place; // DECISION: tag value = the SEARCHED place (clean human string, e.g.
  // "Vancouver") rather than the noisier scraped card location ("Greater Vancouver Metropolitan Area"),
  // so tags stay consistent + dedupe cleanly and match the app-side contract example exactly.

  const summary = {
    searched: place,
    geoUrn: null,
    resolvedVia: 'none',
    scraped: 0,
    matched: 0,
    enriched: 0,
    skipped: 0,
    plan: [],
    // Scraped, in-geo people who are NOT yet Dunbar friends — surfaced (never auto-created) so the
    // caller can report/offer them as "new in <place>". Matching-only stays intact.
    unmatched: [],
  };

  if (!place) {
    warn('[linkedin-geo] empty place — nothing to search');
    return summary;
  }
  if (typeof scrapePage !== 'function') {
    warn('[linkedin-geo] no scrapePage injected — cannot search');
    return summary;
  }

  // 1) Resolve the place → geo URN. No id → we can't build a first-degree geo search; bail cleanly.
  const resolved = await resolvePlaceToGeoUrn(place, {
    resolveViaLocationsFilter,
    fetchJson,
    discoverQueryId,
    dlog,
  });
  summary.geoUrn = resolved.id;
  summary.resolvedVia = resolved.via;
  if (!resolved.id) {
    warn(`[linkedin-geo] could not resolve "${place}" to a geo URN`);
    return summary;
  }

  // The app-view bridge can't carry source:'location' (integration gap) — reference it so its absence
  // is explicit + so a future wiring is a one-line change. The write below uses appdb directly.
  const bridgeAvailable = typeof forwardWrite === 'function';

  // 2) Match scraped people against the user's existing friends. URL FIRST (a stored LinkedIn profile
  // URL is a precise identity), then NAME (import-identical matcher) as the fallback.
  const friends = Array.isArray(existingFriends) ? existingFriends : [];
  const nameIndex = buildNameIndex([], friends, null);
  const urlIndex = buildLinkedinUrlIndex(friends);

  const cap = Number.isFinite(maxPages) && maxPages > 0 ? Math.min(Math.floor(maxPages), 2) : 1;
  const seenPersonIds = new Set(); // dedupe a friend appearing on multiple pages within ONE run

  for (let page = 1; page <= cap; page += 1) {
    if (page > 1) {
      // Human-scale throttle BETWEEN pages (never before the first). One request at a time.
      // eslint-disable-next-line no-await-in-loop
      await sleep(pageDelayMs);
    }
    const url = buildPeopleSearchUrl({ geoUrn: resolved.id, keywords, page });
    let html = '';
    try {
      // eslint-disable-next-line no-await-in-loop
      html = await scrapePage(url);
    } catch (err) {
      warn(`[linkedin-geo] page ${page} navigation failed — ${err && err.message ? err.message : String(err)}`);
      break; // graceful stop — return whatever we gathered so far
    }
    const cards = scrapeResultCards(html);
    if (cards.length === 0) {
      warn(`[linkedin-geo] page ${page}: no result cards (end of results or unrecognized layout)`);
      break; // stop paging when a page yields nothing
    }

    for (const card of cards) {
      summary.scraped += 1;
      // Prefer a normalized-profile-URL match (precise); fall back to the normalized-name match.
      const urlKey = normalizeLinkedinUrl(card.profileUrl);
      const nameKey = nameMatchKey(card.name);
      const personId =
        (urlKey ? urlIndex.get(urlKey) : null) || (nameKey ? nameIndex.get(nameKey) : null) || null;
      if (!personId) {
        // Unmatched — NEVER auto-create a contact from a scrape (matching-only). We DO surface the
        // person (name + profile URL) as a NEW-in-<place> candidate so the caller can report/offer them
        // ("N people in <place> you're not tracking yet"); the actual create stays an explicit,
        // user-initiated action elsewhere. This is the desktop half of "reports new friends".
        summary.skipped += 1;
        summary.unmatched.push({ name: card.name, profileUrl: card.profileUrl });
        continue;
      }
      if (seenPersonIds.has(personId)) continue;
      seenPersonIds.add(personId);
      summary.matched += 1;
      summary.plan.push({ personId, name: card.name, location: tagValue });

      // IDEMPOTENCY IS KEYED ON THE ACTUAL TAG, NOT A STANDALONE MARKER. A prior version short-circuited
      // the write whenever a per-(person, place) linkedin_import_markers fingerprint existed. That marker
      // went STALE the moment a user REMOVED a friend's LinkedIn location tag: the tag row was gone but
      // the marker survived, so a re-scan skipped the write and NEVER re-tagged them — the reported
      // "removed Whistler from Noel Pullen, re-scan tags nobody" bug (matched > 0 but enriched = 0).
      // writeLinkedinLocationTag is itself fully idempotent: it upserts on a deterministic id and only
      // flips a SAME-city meeting-guess in place, no-opping on an existing linkedin row or a higher
      // manual/location/addressbook value. So calling it on every confident match both RE-TAGS a friend
      // whose tag was removed AND stays a clean no-op on an unchanged re-run — the DB tag, not a side
      // marker, is the single source of truth. Serialize the write against a mid-session full-DB sync
      // (hydrateFromBytes swaps the handle).
      // eslint-disable-next-line no-await-in-loop
      const res = await runExclusive(() => appdb.writeLinkedinLocationTag(personId, tagValue));
      if (res && res.inserted) summary.enriched += 1;
    }
  }

  warn(
    `[linkedin-geo] "${place}" (geo ${resolved.id}, via ${resolved.via}${bridgeAvailable ? ', bridge present' : ''}): ` +
      `scraped ${summary.scraped}, matched ${summary.matched}, enriched ${summary.enriched}, skipped ${summary.skipped}`,
  );
  // Compact, DUNBAR_DEBUG-gated summary in the observable one-liner form (counts + city + geoUrn only —
  // no PII), so a live run's yield is greppable regardless of the (unconditional) warn line above.
  if (typeof dlog === 'function') {
    dlog(
      `[linkedin-geo] scraped=${summary.scraped} matched=${summary.matched} ` +
        `(city=${place}, geoUrn=${resolved.id})`,
    );
  }
  return summary;
}

module.exports = {
  LOCATION_TAG_SOURCE,
  SELECTORS,
  CURATED_GEO_URNS,
  resolvePlaceToGeoUrn,
  isLinkedinAuthWallUrl,
  buildPeopleSearchUrl,
  scrapeResultCards,
  runGeoEnrichment,
  geoEnrichmentFingerprint,
  // exported for tests / reuse
  extractGeoIdFromTypeahead,
  typeaheadDiagnostics,
  geoIdFromUrn,
  normalizeProfileUrl,
  graphqlTypeaheadUrl,
  isReusableTypeaheadQueryId,
  parseGeoUrnFromResultsUrl,
  geoNameKey,
  extractGeoSuggestions,
  pickBestGeoSuggestion,
  scrapeByResultList,
};
