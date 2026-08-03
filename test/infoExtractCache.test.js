'use strict';

// Unit tests for lib/infoExtractCache.js — the PERSISTENT per-message extraction cache that memoizes
// the LLM `extractModel` so an unactioned/dismissed text-back ask isn't re-modeled on every sweep.
//
// The cache is a pure EFFICIENCY layer: it must invoke the base extractor at most ONCE per
// `(message, requested-fields, model-identity)` and return the SAME structured result on subsequent
// calls WITHOUT re-calling the model. These tests prove the model-call reduction with a call-counting
// fake extractor (the same seam the sweep already supports), and cover keying (fields set + model
// identity), pruning (30-day window + entry cap), and corrupt/missing-file tolerance.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cache = require('../lib/infoExtractCache');
const { DEFAULT_WINDOW_MS } = require('../lib/infoReplyMatch');

const DAY = 24 * 60 * 60 * 1000;

/** Fresh temp cache file per test, wired via configure() so we never touch real userData. */
function freshCacheFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-extractcache-'));
  const file = path.join(dir, 'info-extract-cache.json');
  cache.configure(file);
  return file;
}

const IDENTITY = { providerId: 'mlx' };
const FIELDS = ['mailing_address', 'birthday'];

function metaFor(rowid, overrides = {}) {
  return { rowid, handle: '+15551234567', timestampMs: 1_000_000, text: '123 Main St', ...overrides };
}

test('createCachingExtractor: MISS calls the model and stores; second call with same rowid+fields is a HIT (model NOT re-called)', async () => {
  freshCacheFile();
  let calls = 0;
  const base = async () => {
    calls += 1;
    return { mailing_address: '123 Main St' };
  };
  const wrapped = cache.createCachingExtractor({ extractModel: base, identity: IDENTITY });
  const meta = metaFor(10);

  const first = await wrapped('123 Main St', FIELDS, meta);
  const second = await wrapped('123 Main St', FIELDS, meta);

  assert.strictEqual(calls, 1, 'the model is invoked exactly once across two sweeps of the same message');
  assert.deepStrictEqual(first, { mailing_address: '123 Main St' });
  assert.deepStrictEqual(second, first, 'the cached structured result is reused verbatim on the HIT');
});

test('createCachingExtractor: a null model result is cached too (model not re-called on the next sweep)', async () => {
  freshCacheFile();
  let calls = 0;
  const base = async () => {
    calls += 1;
    return null; // model ran but found nothing structured
  };
  const wrapped = cache.createCachingExtractor({ extractModel: base, identity: IDENTITY });
  const meta = metaFor(11);

  const first = await wrapped('thanks!', FIELDS, meta);
  const second = await wrapped('thanks!', FIELDS, meta);

  assert.strictEqual(calls, 1, 'a null (nothing-found) result still memoizes — no redundant re-model');
  assert.strictEqual(first, null);
  assert.strictEqual(second, null);
});

test('createCachingExtractor: a HIT emits a NON-PII cached diag; a MISS does not', async () => {
  freshCacheFile();
  const base = async () => ({ mailing_address: '123 Main St' });
  const diags = [];
  const wrapped = cache.createCachingExtractor({ extractModel: base, identity: IDENTITY, onDiag: (d) => diags.push(d) });
  const meta = metaFor(12);

  await wrapped('123 Main St', FIELDS, meta); // MISS
  await wrapped('123 Main St', FIELDS, meta); // HIT

  assert.deepStrictEqual(diags, [{ event: 'extracted', cached: true }], 'exactly one cached diag, only on the HIT');
});

test('createCachingExtractor: a DIFFERENT requested-fields set is a MISS (model re-called)', async () => {
  freshCacheFile();
  let calls = 0;
  const base = async () => {
    calls += 1;
    return { mailing_address: '123 Main St' };
  };
  const wrapped = cache.createCachingExtractor({ extractModel: base, identity: IDENTITY });
  const meta = metaFor(13);

  await wrapped('123 Main St', ['mailing_address'], meta);
  await wrapped('123 Main St', ['mailing_address', 'birthday'], meta);

  assert.strictEqual(calls, 2, 'a different field set keys differently → the model runs again');
});

test('createCachingExtractor: field ORDER does not matter (same set → HIT)', async () => {
  freshCacheFile();
  let calls = 0;
  const base = async () => {
    calls += 1;
    return { mailing_address: '123 Main St' };
  };
  const wrapped = cache.createCachingExtractor({ extractModel: base, identity: IDENTITY });
  const meta = metaFor(14);

  await wrapped('123 Main St', ['mailing_address', 'birthday'], meta);
  await wrapped('123 Main St', ['birthday', 'mailing_address'], meta);

  assert.strictEqual(calls, 1, 'the fields signature is order-independent (de-duped + sorted)');
});

test('createCachingExtractor: a DIFFERENT model identity is a MISS (switching providers/models re-models)', async () => {
  freshCacheFile();
  let calls = 0;
  const base = async () => {
    calls += 1;
    return { mailing_address: '123 Main St' };
  };
  const meta = metaFor(15);
  const wrappedA = cache.createCachingExtractor({ extractModel: base, identity: { providerId: 'mlx' } });
  const wrappedB = cache.createCachingExtractor({ extractModel: base, identity: { providerId: 'byo', model: 'gpt-4o' } });

  await wrappedA('123 Main St', FIELDS, meta);
  await wrappedB('123 Main St', FIELDS, meta);

  assert.strictEqual(calls, 2, 'a different provider/model tag is a cache miss (a new model may extract differently)');
});

test('createCachingExtractor: no ROWID falls back to a handle|timestamp|text hash key (still a HIT)', async () => {
  freshCacheFile();
  let calls = 0;
  const base = async () => {
    calls += 1;
    return { birthday: { month: 3, day: 3 } };
  };
  const wrapped = cache.createCachingExtractor({ extractModel: base, identity: IDENTITY });
  const meta = { handle: '+15550000000', timestampMs: 42, text: 'my bday is March 3' }; // no rowid

  await wrapped('my bday is March 3', ['birthday'], meta);
  await wrapped('my bday is March 3', ['birthday'], meta);

  assert.strictEqual(calls, 1, 'the fallback hash key memoizes a rowid-less message deterministically');
});

test('createCachingExtractor: a non-function base extractor passes through unchanged (no-extractor gate preserved)', () => {
  freshCacheFile();

  const wrapped = cache.createCachingExtractor({ extractModel: null, identity: IDENTITY });

  assert.strictEqual(wrapped, null, 'null base → null wrapper so the sweep still produces no proposals');
});

test('prune: drops entries OLDER than the 30-day window, keeps in-window entries', () => {
  const now = 100 * DAY;
  const map = new Map([
    ['fresh', { result: null, at: now - DAY }],
    ['stale', { result: null, at: now - (DEFAULT_WINDOW_MS + DAY) }],
    ['edge', { result: null, at: now - (DEFAULT_WINDOW_MS - 1) }], // just inside the window
  ]);

  cache.prune(map, now);

  assert.ok(map.has('fresh'), 'a 1-day-old entry is kept');
  assert.ok(map.has('edge'), 'an entry just inside the 30-day window is kept');
  assert.ok(!map.has('stale'), 'an entry older than the 30-day window is dropped');
});

test('prune: caps total entries, evicting the OLDEST first', () => {
  const now = 100 * DAY;
  const map = new Map();
  // 5 entries, ascending age (e0 oldest … e4 newest), all in-window.
  for (let i = 0; i < 5; i += 1) map.set(`e${i}`, { result: null, at: now - (5 - i) * 1000 });

  cache.prune(map, now, DEFAULT_WINDOW_MS, 3); // cap to 3

  assert.strictEqual(map.size, 3, 'the cap is enforced');
  assert.ok(!map.has('e0') && !map.has('e1'), 'the two OLDEST entries are evicted');
  assert.ok(map.has('e2') && map.has('e3') && map.has('e4'), 'the three newest survive');
});

test('set/get: a stored extraction older than 30 days is pruned on the next write (window-bounded persistence)', () => {
  freshCacheFile();
  const now = 100 * DAY;
  const staleMeta = metaFor(20);
  const freshMeta = metaFor(21);

  // Store a stale entry (>30 days ago), then a fresh one now — the fresh set() prunes the stale one.
  cache.set(staleMeta, FIELDS, IDENTITY, { mailing_address: 'old' }, now - (DEFAULT_WINDOW_MS + DAY));
  cache.set(freshMeta, FIELDS, IDENTITY, { mailing_address: 'new' }, now);

  const staleHit = cache.get(staleMeta, FIELDS, IDENTITY);
  const freshHit = cache.get(freshMeta, FIELDS, IDENTITY);

  assert.strictEqual(staleHit.hit, false, 'the >30-day entry was pruned');
  assert.strictEqual(freshHit.hit, true, 'the in-window entry remains');
});

test('persistence: a warm cache survives a reload from disk (model not re-called after a "restart")', async () => {
  const file = freshCacheFile();
  let calls = 0;
  const base = async () => {
    calls += 1;
    return { mailing_address: '123 Main St' };
  };
  const meta = metaFor(30);

  const wrapped = cache.createCachingExtractor({ extractModel: base, identity: IDENTITY });
  await wrapped('123 Main St', FIELDS, meta); // MISS → writes to disk
  assert.ok(fs.existsSync(file), 'the cache is persisted to the configured file');

  // Simulate a relaunch: drop the in-memory mirror, then read again from the SAME file.
  cache._resetForTests();
  const afterReload = cache.get(meta, FIELDS, IDENTITY);

  assert.strictEqual(afterReload.hit, true, 'the persisted entry is reloaded from disk');
  assert.deepStrictEqual(afterReload.result, { mailing_address: '123 Main St' });
  assert.strictEqual(calls, 1, 'no fresh model call was needed after the reload');
});

test('tolerance: a MISSING cache file starts empty (get → miss, no throw)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-extractcache-missing-'));
  cache.configure(path.join(dir, 'does-not-exist.json'));

  const res = cache.get(metaFor(40), FIELDS, IDENTITY);

  assert.strictEqual(res.hit, false, 'a missing file is treated as an empty cache');
});

test('tolerance: a CORRUPT cache file starts empty (get → miss, no throw)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-extractcache-corrupt-'));
  const file = path.join(dir, 'info-extract-cache.json');
  fs.writeFileSync(file, '{ this is not valid json ');
  cache.configure(file);

  const res = cache.get(metaFor(41), FIELDS, IDENTITY);

  assert.strictEqual(res.hit, false, 'a corrupt file degrades to an empty cache (no throw)');
});

test('modelIdentity: provider-only vs provider:model tags are distinct and stable', () => {
  const mlx = cache.modelIdentity({ providerId: 'mlx' });
  const byo = cache.modelIdentity({ providerId: 'byo', model: 'gpt-4o' });
  const unknown = cache.modelIdentity({});

  assert.strictEqual(mlx, 'mlx');
  assert.strictEqual(byo, 'byo:gpt-4o');
  assert.strictEqual(unknown, 'unknown', 'a missing provider degrades to a stable "unknown" tag');
});

test('cacheKey: prefers a rowid key; falls back to a hash key when rowid is absent', () => {
  const sig = cache.fieldsSignature(FIELDS);
  const id = cache.modelIdentity(IDENTITY);

  const withRowid = cache.cacheKey({ rowid: 99, handle: 'h', timestampMs: 1, text: 't' }, sig, id);
  const noRowid = cache.cacheKey({ handle: 'h', timestampMs: 1, text: 't' }, sig, id);

  assert.match(withRowid, /^r:99\|/, 'a present rowid is used directly');
  assert.match(noRowid, /^h:[0-9a-f]{40}\|/, 'a rowid-less message hashes handle|timestamp|text');
});
