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
const { buildNameIndex } = require('./linkedinImport');

// The tag provenance for a "lives in <place>" LinkedIn scan. MUST match the app-side
// contract exactly (dunbar-app `LOCATION_SOURCE.linkedin`). Relabelled from the legacy
// 'location' so a scan is distinguishable from a manual "Group all as <place>" tag and
// sits ABOVE a meeting-guess in the home-location authority ladder.
const LOCATION_TAG_SOURCE = 'linkedin';

// ── Place → geo URN resolution ─────────────────────────────────────────────────────────────────
//
// A LinkedIn people search filters by a GEO URN id (an opaque numeric id behind `urn:li:geo:<id>`).
// We resolve a human place string to that id via LinkedIn's authenticated typeahead endpoint, with a
// small CURATED fallback for common cities so a resolution outage still works for the obvious places.
//
// NOTE: geo URN ids are LinkedIn-internal and DRIFT over time; the curated map is best-effort and the
// live typeahead is always preferred. Keep the curated ids easy to eyeball + update.
//
// CONFIDENCE: the country/major-metro ids below are corroborated by multiple public references
// (LinkedIn's own Bing-geo docs + widely-circulated scraper lists). The small-BC-town entries in the
// UNVERIFIED block are best-effort approximations (see the note there) and should be confirmed against
// a live signed-in typeahead — which, once the parser fix below lands, is the preferred path anyway.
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
  canada: '101174742', // country-level (corroborated: LinkedIn Bing-geo docs + scraper lists)
  // FIX: '90009496' is LinkedIn's "London Area, United Kingdom" geo — it was NEVER Greater Vancouver
  // (copy/paste drift). Point the Vancouver-metro alias at the Vancouver city geo instead.
  'greater vancouver': '103366113',

  // ── UNVERIFIED — small BC/Canada municipalities (best-effort) ──────────────────────────────────
  // These small towns reverse-geocode to municipalities that LinkedIn commonly rolls up into the
  // nearest metro. We can't confirm a distinct town-level geo id offline, so Whistler/Squamish (both in
  // the Sea-to-Sky corridor adjacent to Vancouver, where profiles routinely list "Vancouver"/"Greater
  // Vancouver") fall back to the Vancouver-metro geo so a resolution outage still yields a plausible,
  // same-region first-degree search rather than a dead end. Confirm/replace with the town's own geo id
  // via the DUNBAR_DEBUG typeahead diagnostics (see resolvePlaceToGeoUrn) once you have a live session.
  whistler: '103366113', // UNVERIFIED — Vancouver-metro approximation (Sea-to-Sky)
  squamish: '103366113', // UNVERIFIED — Vancouver-metro approximation (Sea-to-Sky)
};

/** The typeahead URL used to resolve a place string to a geo URN via the authenticated session. */
function typeaheadUrl(placeName) {
  const q = encodeURIComponent(String(placeName || '').trim());
  // `useCase=GEO_ABBREVIATED` mirrors the parameter LinkedIn's own web client (and known-working
  // clients) send for the GEO typeahead; omitting it is a likely reason a signed-in resolve returns
  // nothing. `q=type&type=GEO` scopes the hitsV2 typeahead to geo entities.
  return `https://www.linkedin.com/voyager/api/typeahead/hitsV2?keywords=${q}&origin=OTHER&q=type&type=GEO&useCase=GEO_ABBREVIATED`;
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
 * Recursively scan an arbitrary typeahead node for the first geo id. LinkedIn nests the id in
 * different places across shapes (top-level `targetUrn`/`entity`, nested `entityLockupView.*Urn`,
 * `hits[].entity`, etc.), so rather than hard-code paths we walk the whole element, preferring
 * geo-flavoured keys, and only pull an id out of a string that actually mentions a geo urn/param.
 */
function scanForGeoId(node, depth = 0) {
  if (node == null || depth > 6) return '';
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
 * Defensively dig a geo URN id out of a typeahead JSON body. LinkedIn's Voyager shape drifts, so we
 * deep-scan each element (targetUrn / entity / nested entityLockupView / hits[].entity / …) and take
 * the first that yields a numeric geo id. Returns '' when nothing looks like a geo URN (caller falls
 * back to curated).
 */
function extractGeoIdFromTypeahead(json) {
  if (!json || typeof json !== 'object') return '';
  const elements = Array.isArray(json.elements) ? json.elements : [];
  for (const el of elements) {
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
  const elements = json && Array.isArray(json.elements) ? json.elements : [];
  let geoIdCount = 0;
  for (const el of elements) {
    if (scanForGeoId(el, 0)) geoIdCount += 1;
  }
  return { elementCount: elements.length, geoIdCount, firstId: extractGeoIdFromTypeahead(json) };
}

/**
 * Resolve a place string to a LinkedIn geo URN id. Tries the authenticated typeahead first (when a
 * `fetchJson` is injected), then a curated fallback map for common cities. Never throws — a fetch
 * failure just falls through to curated, and an unknown place resolves to `{ id: null, via: 'none' }`.
 *
 * @param {string} placeName
 * @param {{ fetchJson?: (url:string) => Promise<any>, dlog?: (msg:string)=>void }} [opts]
 *   `fetchJson(url)` performs an authenticated GET and resolves the parsed JSON (wired in main.js to
 *   the persist:linkedin webview session). Omit it in tests to exercise the curated path. `dlog`, when
 *   provided, receives DEBUG-only diagnostics of the raw typeahead outcome (element/geo counts + the
 *   picked id — no PII/cookies); wire it to the DUNBAR_DEBUG-gated logger in main.js.
 * @returns {Promise<{ id: string|null, via: 'typeahead'|'curated'|'none' }>}
 */
async function resolvePlaceToGeoUrn(placeName, opts = {}) {
  const place = String(placeName || '').trim();
  if (!place) return { id: null, via: 'none' };
  const fetchJson = typeof opts.fetchJson === 'function' ? opts.fetchJson : null;
  const dlog = typeof opts.dlog === 'function' ? opts.dlog : null;

  if (fetchJson) {
    try {
      const json = await fetchJson(typeaheadUrl(place));
      const id = extractGeoIdFromTypeahead(json);
      if (dlog) {
        // RAW typeahead outcome (counts + picked id only — no cookies, no response bodies) so a live
        // "could not resolve" is diagnosable without turning on unconditional logging.
        const diag = typeaheadDiagnostics(json);
        dlog(
          `[linkedin-geo] typeahead "${place}": elements=${diag.elementCount}, ` +
            `geoUrns=${diag.geoIdCount}, resolvedId=${id || 'none'}`,
        );
      }
      if (id) return { id, via: 'typeahead' };
    } catch (err) {
      // Fall through to the curated map — a resolution outage must not crash the search.
      if (dlog) dlog(`[linkedin-geo] typeahead "${place}" threw: ${(err && err.message) || String(err)}`);
    }
  }

  const curated = CURATED_GEO_URNS[place.toLowerCase()];
  if (curated) {
    if (dlog) dlog(`[linkedin-geo] "${place}" resolved via curated fallback → geo ${curated}`);
    return { id: curated, via: 'curated' };
  }
  return { id: null, via: 'none' };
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
 * Extract `[{ name, headline, location, profileUrl }]` from a people-search page. Accepts an HTML
 * STRING (preferred — testable against a fixture) or a DOM-like object with `.documentElement.outerHTML`
 * / `.body.innerHTML` (a live browser document). Returns [] (never throws) when the layout is
 * unrecognized, so a LinkedIn markup drift degrades gracefully.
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
 * `appdb.addPersonTag` under the writeQueue mutex. Unmatched people are SKIPPED (never auto-created).
 * Idempotency: a per-(person, place) marker (appdb.has/addLinkedinMarker) + the deterministic tag id.
 *
 * @param {object} o
 * @param {string} o.placeName  the human place the user searched (also the tag value, e.g. "Vancouver")
 * @param {Array<{personId:string, name:string}>} o.existingFriends  appdb.listContactsForSearch()
 * @param {(url:string) => Promise<string>} o.scrapePage  navigate + return page HTML (injected in main)
 * @param {object} o.appdb  lib/appdb (addPersonTag, hasPersonTag, has/addLinkedinMarker)
 * @param {(fn:Function)=>Promise} o.runExclusive  lib/writeQueue.runExclusive (serializes the tag write)
 * @param {(op:string, input:object)=>Promise<any>} [o.forwardWrite]  reserved — the app-view bridge
 *        CANNOT yet carry a `source:'location'` tag (it hardcodes source='linkedin'), so the write goes
 *        straight to appdb; kept for interface parity + a future app-side follow-up.
 * @param {(url:string)=>Promise<any>} [o.fetchJson]  authenticated GET→JSON for typeahead resolution
 * @param {string} [o.keywords]  optional people-search keywords
 * @param {number} [o.maxPages=2]  page cap (low, by design)
 * @param {(ms:number)=>Promise<void>} [o.sleep]  throttle between pages (default: real setTimeout)
 * @param {number} [o.pageDelayMs]  delay per page when using the default sleep
 * @param {(msg:string)=>void} [o.log]
 * @param {(msg:string)=>void} [o.dlog]  DUNBAR_DEBUG-gated diagnostics logger (typeahead outcome, etc.)
 * @returns {Promise<{ searched:string, geoUrn:string|null, resolvedVia:string, scraped:number,
 *            matched:number, enriched:number, skipped:number,
 *            plan:Array<{personId:string, name:string, location:string}> }>}
 */
async function runGeoEnrichment(o = {}) {
  const {
    placeName,
    existingFriends,
    scrapePage,
    appdb,
    runExclusive,
    forwardWrite,
    fetchJson,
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
  const resolved = await resolvePlaceToGeoUrn(place, { fetchJson, dlog });
  summary.geoUrn = resolved.id;
  summary.resolvedVia = resolved.via;
  if (!resolved.id) {
    warn(`[linkedin-geo] could not resolve "${place}" to a geo URN`);
    return summary;
  }

  // The app-view bridge can't carry source:'location' (integration gap) — reference it so its absence
  // is explicit + so a future wiring is a one-line change. The write below uses appdb directly.
  const bridgeAvailable = typeof forwardWrite === 'function';

  // 2) Match scraped people by NAME against the user's existing friends (import-identical matcher).
  const friends = Array.isArray(existingFriends) ? existingFriends : [];
  const nameIndex = buildNameIndex([], friends, null);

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
      const key = nameMatchKey(card.name);
      const personId = key ? nameIndex.get(key) : null;
      if (!personId) {
        // Unmatched — NEVER auto-create a contact from a scrape (matching-only for now).
        summary.skipped += 1;
        continue;
      }
      if (seenPersonIds.has(personId)) continue;
      seenPersonIds.add(personId);
      summary.matched += 1;
      summary.plan.push({ personId, name: card.name, location: tagValue });

      const fp = geoEnrichmentFingerprint(personId, tagValue);
      if (appdb.hasLinkedinMarker(fp)) {
        // Already enriched on a prior run — idempotent no-op (matched, not newly enriched).
        continue;
      }
      // Serialize the tag write against a mid-session full-DB sync (hydrateFromBytes swaps the handle).
      // A LinkedIn city scan overwrites ONLY a low-confidence meeting-city guess — it
      // clears any guess for this friend and upserts a source='linkedin' tag (flipping
      // a same-city guess in place), never touching an addressbook/website/manual value.
      // eslint-disable-next-line no-await-in-loop
      const res = await runExclusive(() => {
        const wrote = appdb.writeLinkedinLocationTag(personId, tagValue);
        appdb.addLinkedinMarker(fp); // mark regardless so a re-run won't re-attempt the write
        return wrote;
      });
      if (res && res.inserted) summary.enriched += 1;
    }
  }

  warn(
    `[linkedin-geo] "${place}" (geo ${resolved.id}, via ${resolved.via}${bridgeAvailable ? ', bridge present' : ''}): ` +
      `scraped ${summary.scraped}, matched ${summary.matched}, enriched ${summary.enriched}, skipped ${summary.skipped}`,
  );
  return summary;
}

module.exports = {
  LOCATION_TAG_SOURCE,
  SELECTORS,
  CURATED_GEO_URNS,
  resolvePlaceToGeoUrn,
  buildPeopleSearchUrl,
  scrapeResultCards,
  runGeoEnrichment,
  geoEnrichmentFingerprint,
  // exported for tests / reuse
  extractGeoIdFromTypeahead,
  typeaheadDiagnostics,
  geoIdFromUrn,
  normalizeProfileUrl,
};
