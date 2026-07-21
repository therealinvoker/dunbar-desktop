'use strict';

// Unit tests for the Full Disk Access decision logic (node:test, no Electron). Proves the core
// rule the click handler relies on: NOT-readable → open the FDA pane; readable → do NOT; and
// WhatsApp's "not installed/synced" stays distinct from the FDA gate.

const test = require('node:test');
const assert = require('node:assert/strict');

const { FDA_SETTINGS_URL, FDA_SETTINGS_FALLBACK_URL, fdaDecision } = require('../lib/fda');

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
