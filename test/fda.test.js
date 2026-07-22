'use strict';

// Unit tests for the Full Disk Access decision logic (node:test, no Electron). Proves the core
// rule the click handler relies on: NOT-readable → open the FDA pane; readable → do NOT; and
// WhatsApp's "not installed/synced" stays distinct from the FDA gate.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FDA_SETTINGS_URL,
  FDA_SETTINGS_FALLBACK_URL,
  fdaDecision,
  probeReadable,
  probeFullDiskAccess,
  defaultGatedProbePaths,
} = require('../lib/fda');

// A fake fs whose openSync throws the given errno code per path (or succeeds if the path maps to
// 'ok'). Lets us model the exact real-Mac situation without touching the filesystem.
function fakeFs(map) {
  return {
    openSync(p) {
      const outcome = map[p];
      if (outcome === 'ok') return 42; // pretend fd
      const err = new Error(outcome);
      err.code = outcome;
      throw err;
    },
    closeSync() {},
  };
}

test('FDA URLs deep-link to the Full Disk Access pane, with the Privacy root as fallback', () => {
  assert.equal(
    FDA_SETTINGS_URL,
    'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFilesAccess',
  );
  assert.equal(
    FDA_SETTINGS_FALLBACK_URL,
    'x-apple.systempreferences:com.apple.preference.security?Privacy',
  );
});

test('readable source → no settings jump (granted)', () => {
  const imessage = fdaDecision({ id: 'imessage', available: true, exists: true, needsFullDiskAccess: false });
  const whatsapp = fdaDecision({ id: 'whatsapp', available: true, exists: true, needsFullDiskAccess: false });

  assert.deepEqual(imessage, { openFda: false, reason: 'granted' });
  assert.deepEqual(whatsapp, { openFda: false, reason: 'granted' });
});

test('present-but-unreadable DB → open the FDA pane (fda-missing)', () => {
  const imessage = fdaDecision({ id: 'imessage', available: false, exists: true, needsFullDiskAccess: true });
  const whatsapp = fdaDecision({ id: 'whatsapp', available: false, exists: true, needsFullDiskAccess: true });

  assert.deepEqual(imessage, { openFda: true, reason: 'fda-missing' });
  assert.deepEqual(whatsapp, { openFda: true, reason: 'fda-missing' });
});

test('iMessage not-readable even when the file probe says missing → treated as an FDA gate', () => {
  // chat.db effectively always exists on macOS; a not-readable iMessage is the FDA symptom.
  const decision = fdaDecision({ id: 'imessage', available: false, exists: false, needsFullDiskAccess: false });

  assert.deepEqual(decision, { openFda: true, reason: 'fda-missing' });
});

test('WhatsApp DB absent → not installed/synced, NOT an FDA jump (distinct state)', () => {
  const decision = fdaDecision({ id: 'whatsapp', available: false, exists: false, needsFullDiskAccess: false });

  assert.deepEqual(decision, { openFda: false, reason: 'not-installed' });
});

// ── probeFullDiskAccess: decide FDA from definitively TCC-gated paths, never app source DBs ────────

test('gated probe paths are the definitively TCC-gated ones (Safari / Messages / TCC store)', () => {
  const paths = defaultGatedProbePaths('/Users/x');
  assert.deepEqual(paths, [
    '/Users/x/Library/Safari/History.db',
    '/Users/x/Library/Messages/chat.db',
    '/Users/x/Library/Application Support/com.apple.TCC/TCC.db',
  ]);
});

test('probeReadable maps errno to states: ok→readable, EPERM/EACCES→blocked, ENOENT→absent', () => {
  const fs = fakeFs({ '/ok': 'ok', '/eperm': 'EPERM', '/eacces': 'EACCES', '/enoent': 'ENOENT', '/eio': 'EIO' });

  assert.equal(probeReadable('/ok', fs), 'readable');
  assert.equal(probeReadable('/eperm', fs), 'blocked');
  assert.equal(probeReadable('/eacces', fs), 'blocked');
  assert.equal(probeReadable('/enoent', fs), 'absent');
  assert.equal(probeReadable('/eio', fs), 'error');
});

test('FALSE-POSITIVE GUARD: a readable WhatsApp container does NOT grant FDA (it is not probed)', () => {
  // Real-Mac situation: every gated path is EPERM (no FDA), even though WhatsApp reads fine elsewhere.
  const paths = ['/g/safari', '/g/chatdb', '/g/tcc'];
  const fs = fakeFs({ '/g/safari': 'EPERM', '/g/chatdb': 'EPERM', '/g/tcc': 'EPERM' });

  const res = probeFullDiskAccess({ paths, fsImpl: fs });

  assert.equal(res.granted, false);
  assert.equal(res.blocked, true); // definitively not granted (present-but-blocked)
  assert.equal(res.evidence, null);
});

test('a readable gated path ⇒ FDA granted, with that path as evidence', () => {
  const paths = ['/g/safari', '/g/chatdb', '/g/tcc'];
  const fs = fakeFs({ '/g/safari': 'ENOENT', '/g/chatdb': 'ok', '/g/tcc': 'EPERM' });

  const res = probeFullDiskAccess({ paths, fsImpl: fs });

  assert.equal(res.granted, true);
  assert.equal(res.evidence, '/g/chatdb');
});

test('all gated paths absent ⇒ not granted but not "blocked" (unknown → offer grant, no false-positive)', () => {
  const paths = ['/g/safari', '/g/chatdb', '/g/tcc'];
  const fs = fakeFs({ '/g/safari': 'ENOENT', '/g/chatdb': 'ENOENT', '/g/tcc': 'ENOENT' });

  const res = probeFullDiskAccess({ paths, fsImpl: fs });

  assert.equal(res.granted, false);
  assert.equal(res.blocked, false);
});
