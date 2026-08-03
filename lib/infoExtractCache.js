'use strict';

// PERSISTENT PER-MESSAGE EXTRACTION CACHE for the text-back / vCard info sweep.
//
// WHY: `infoReplySweep.buildInfoAnswerProposals` runs the LLM `extractModel` over EVERY kept reply
// (up to K per pending request) on EVERY sweep. Because a DISMISS does not close a request (only an
// Accept marks it `received`), an unactioned ask keeps getting re-modeled every sweep — wasteful, and
// costly for BYO/paid providers. This cache memoizes the expensive extraction so the model is invoked
// at most ONCE per `(message, requested-fields, model-identity)` and the stored structured result is
// reused on subsequent sweeps.
//
// This is a PURE EFFICIENCY LAYER — it MUST NOT change which proposals get produced/filtered. The sweep
// still SCANS the full window and REBUILDS/FILTERS proposals every run (the app-side suggestion store is
// in-memory and clears on restart, so we must never drop a still-pending suggestion); we only skip the
// redundant model call. Do NOT turn this into a scan high-water mark.
//
// Persistence mirrors `lib/contactsWritebackState.js`: a small JSON blob under Electron's `userData`
// (Mac-only, never synced to the phone). Everything is best-effort — a missing/corrupt file starts
// empty, a failed write is swallowed (the next sweep simply recomputes and re-persists).
//
// Cache KEY = message-identity + sorted requested-fields signature + model-identity tag:
//   - message-identity: the stable chat.db ROWID when available (`r:<rowid>`); otherwise a hash of
//     `handle|timestampMs|normalizeForGrounding(text)` (`h:<sha1>`) so a reply with no ROWID still keys
//     deterministically.
//   - fields signature: the requested fields de-duped + sorted (order-independent), so asking for the
//     same fields in a different order is a HIT but a DIFFERENT field set is a MISS.
//   - model-identity: `provider[:model]`, so switching providers/models is a MISS (a new model may
//     extract differently).
// Cache VALUE = the model's structured result (`{ email?, phone?, mailing_address?, birthday? }` or
// null) plus the epoch-ms timestamp it was stored (for pruning).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { DEFAULT_WINDOW_MS } = require('./infoReplyMatch');
const { normalizeForGrounding } = require('./infoAnswerExtract');

// Cap total cached extractions so the file can't grow unbounded; when exceeded we evict the OLDEST
// entries first (by stored timestamp). Sized generously relative to a 30-day window of 1:1 replies.
const DEFAULT_MAX_ENTRIES = 5000;

// Resolved lazily from Electron's userData when available; overridable via configure() (tests + main).
let filePath = null;

// Electron `app` may be absent under plain `node --test`; degrade to null (tests call configure()).
let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch {
  electronApp = null;
}

// In-memory mirror of the on-disk cache, loaded once per file path. `loadedFrom` tracks WHICH path the
// map was loaded from so switching paths (tests) transparently reloads.
const NOT_LOADED = Symbol('not-loaded');
let entries = null; // Map<key, { result: object|null, at: number }>
let loadedFrom = NOT_LOADED; // the path `entries` was loaded from (NOT_LOADED = not yet loaded)

function defaultFilePath() {
  if (filePath) return filePath;
  if (electronApp && typeof electronApp.getPath === 'function') {
    return path.join(electronApp.getPath('userData'), 'info-extract-cache.json');
  }
  return null;
}

/** Point the cache at an explicit file (tests + main startup). Also drops any in-memory state. */
function configure(explicitPath) {
  filePath = explicitPath || null;
  entries = null;
  loadedFrom = NOT_LOADED;
}

/** Drop in-memory state without changing the configured path (tests). */
function _resetForTests() {
  entries = null;
  loadedFrom = NOT_LOADED;
}

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

/**
 * Order-independent signature of the requested fields: de-duped + sorted, comma-joined. Asking for the
 * same fields in a different order is the SAME signature (a HIT); a different set is a different
 * signature (a MISS).
 */
function fieldsSignature(fields) {
  const arr = Array.isArray(fields) ? fields.filter((f) => typeof f === 'string' && f) : [];
  return [...new Set(arr)].sort().join(',');
}

/**
 * Stable model-identity tag — `provider[:model]`. Switching provider (apple-fm → mlx → byo) or the BYO
 * model id is a different tag, so a cached extraction from one model is never reused for another (a new
 * model may extract differently). Missing provider degrades to `unknown`.
 */
function modelIdentity({ providerId, model } = {}) {
  const p = typeof providerId === 'string' && providerId ? providerId : 'unknown';
  const m = typeof model === 'string' && model ? model : '';
  return m ? `${p}:${m}` : p;
}

/**
 * The stable cache key for one (message, requested-fields, model-identity). Prefer the chat.db ROWID
 * (stable + unique per message); fall back to a hash of `handle|timestampMs|normalized-text` so a reply
 * with no ROWID still keys deterministically (and two normalized-identical texts collapse — matching the
 * sweep's own dedupe).
 * @param {{rowid?:number|string, handle?:string, timestampMs?:number, text?:string}} meta
 * @param {string} fieldsSig  from fieldsSignature()
 * @param {string} identity   from modelIdentity()
 */
function cacheKey(meta, fieldsSig, identity) {
  const m = meta || {};
  const hasRowid = m.rowid != null && m.rowid !== '';
  const idPart = hasRowid
    ? `r:${m.rowid}`
    : `h:${sha1(`${m.handle || ''}|${m.timestampMs != null ? m.timestampMs : ''}|${normalizeForGrounding(m.text)}`)}`;
  return `${idPart}|${fieldsSig}|${identity}`;
}

/** Read + normalize the on-disk cache into a Map. Never throws — missing/corrupt file → empty Map. */
function readFile(p) {
  const map = new Map();
  if (!p) return map;
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch {
    return map; // missing file → start empty
  }
  try {
    const obj = JSON.parse(raw);
    const list = obj && Array.isArray(obj.entries) ? obj.entries : [];
    for (const e of list) {
      if (!e || typeof e !== 'object' || typeof e.key !== 'string') continue;
      const at = Number(e.at);
      if (!Number.isFinite(at)) continue;
      // `result` is the model's structured guess (object) or null; anything else is coerced to null.
      const result = e.result && typeof e.result === 'object' ? e.result : null;
      map.set(e.key, { result, at });
    }
  } catch {
    return new Map(); // corrupt JSON → start empty
  }
  return map;
}

/** Persist the whole cache (best-effort; never throws). */
function writeFile(p, map) {
  if (!p) return;
  const list = [];
  for (const [key, v] of map) list.push({ key, result: v.result, at: v.at });
  try {
    fs.writeFileSync(p, JSON.stringify({ version: 1, entries: list }));
  } catch {
    // Best-effort; a failed write just means the next sweep recomputes + re-persists.
  }
}

/** Load the cache for the current path once, reusing the in-memory mirror on subsequent calls. */
function ensureLoaded() {
  const p = defaultFilePath();
  if (entries && loadedFrom === p) return entries;
  entries = readFile(p);
  loadedFrom = p;
  return entries;
}

/**
 * Bound the cache in place: drop entries OLDER than `windowMs` (matches the matcher's 30-day window —
 * a reply that old is out of scope for a proposal anyway), then cap total entries by evicting the
 * OLDEST first. Returns the same map.
 */
function prune(map, now = Date.now(), windowMs = DEFAULT_WINDOW_MS, maxEntries = DEFAULT_MAX_ENTRIES) {
  const cutoff = now - windowMs;
  for (const [key, v] of map) {
    if (!Number.isFinite(v.at) || v.at < cutoff) map.delete(key);
  }
  if (map.size > maxEntries) {
    const oldestFirst = [...map.entries()].sort((a, b) => a[1].at - b[1].at);
    const removeCount = map.size - maxEntries;
    for (let i = 0; i < removeCount; i += 1) map.delete(oldestFirst[i][0]);
  }
  return map;
}

/**
 * Look up a cached extraction. Returns `{ hit, result }`: on a HIT `result` is the stored structured
 * guess (which may itself be null when the model previously found nothing); on a MISS `hit` is false.
 * @param {{rowid?:number|string, handle?:string, timestampMs?:number, text?:string}} meta
 * @param {string[]} fields
 * @param {{providerId?:string, model?:string}} identity
 */
function get(meta, fields, identity) {
  const map = ensureLoaded();
  const key = cacheKey(meta, fieldsSignature(fields), modelIdentity(identity));
  const hit = map.get(key);
  return hit ? { hit: true, result: hit.result } : { hit: false, result: undefined };
}

/**
 * Store an extraction result (object or null) under its (message, fields, model-identity) key, prune,
 * and persist. Returns the stored result for convenience.
 */
function set(meta, fields, identity, result, now = Date.now()) {
  const map = ensureLoaded();
  const key = cacheKey(meta, fieldsSignature(fields), modelIdentity(identity));
  const value = result && typeof result === 'object' ? result : null;
  map.set(key, { result: value, at: Number.isFinite(now) ? now : Date.now() });
  prune(map, now);
  writeFile(defaultFilePath(), map);
  return result;
}

/**
 * Wrap a base `extractModel(text, fields, meta)` in the caching layer used by the sweep. On a cache HIT
 * the base extractor is NOT called (the stored result is returned); on a MISS the base extractor runs
 * and its result is stored. Keeps the injected-extractor contract additive: `meta` carries
 * `{ rowid, timestampMs, handle }` so the cache can key on message identity.
 *
 * A non-function base (no provider/extractor) is passed through unchanged so the sweep's own "no
 * extractor → no proposals" gate still applies.
 *
 * @param {object} o
 * @param {(text:string, fields:string[], meta?:object)=>Promise<object|null>} o.extractModel  base extractor
 * @param {{providerId?:string, model?:string}} o.identity  model-identity tag inputs
 * @param {(event:object)=>void} [o.onDiag]  NON-PII diag sink; a cache HIT emits `{ event:'extracted',
 *   cached:true }` so DUNBAR_DEBUG shows a reused extraction instead of a fresh model call. Never values.
 * @returns the wrapped extractor (or the passed-through non-function)
 */
function createCachingExtractor({ extractModel, identity, onDiag } = {}) {
  if (typeof extractModel !== 'function') return extractModel;
  const diag = typeof onDiag === 'function' ? onDiag : () => {};
  return async (text, fields, meta = {}) => {
    const cached = get(meta, fields, identity);
    if (cached.hit) {
      diag({ event: 'extracted', cached: true });
      return cached.result;
    }
    const result = await extractModel(text, fields, meta);
    set(meta, fields, identity, result);
    return result;
  };
}

module.exports = {
  configure,
  get,
  set,
  prune,
  createCachingExtractor,
  // exported for tests / diagnostics
  fieldsSignature,
  modelIdentity,
  cacheKey,
  readFile,
  writeFile,
  DEFAULT_MAX_ENTRIES,
  _resetForTests,
};
