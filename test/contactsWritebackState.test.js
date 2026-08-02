'use strict';

// Tests for the desktop-local write-back state store (lib/contactsWritebackState.js): the toggle, the
// last-known auth status, and the per-person watermark + baseline. Uses a temp file (configure) so it
// never touches real userData, and asserts the store is safe on a missing/garbage file.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const state = require('../lib/contactsWritebackState');

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-cwb-')), 'contacts-writeback.json');
}

test('state: defaults to feature OFF when the file is absent', () => {
  state.configure(tempFile());

  const loaded = state.load();

  assert.strictEqual(loaded.enabled, false);
  assert.deepStrictEqual(loaded.watermarks, {});
});

test('state: setEnabled + isEnabled round-trip through the file', () => {
  state.configure(tempFile());

  state.setEnabled(true);

  assert.strictEqual(state.isEnabled(), true);
});

test('state: advanceWatermark takes the max `at` and merges per-field baselines', () => {
  state.configure(tempFile());

  state.advanceWatermark('p1', 100, { phone: '+15551110000' });
  state.advanceWatermark('p1', 50, { email: 'a@b.com' }); // older `at` must not regress

  const wm = state.getWatermark('p1');

  assert.strictEqual(wm.at, 100, 'watermark never moves backwards');
  assert.deepStrictEqual(wm.baseline, { phone: '+15551110000', email: 'a@b.com' });
});

test('state: advanceWatermark persists a mailingAddress baseline (regression: was dropped)', () => {
  state.configure(tempFile());

  state.advanceWatermark('p1', 200, { mailingAddress: '123 Main St, Vancouver, BC V6B 1A1' });

  const wm = state.getWatermark('p1');

  // The mailingAddress baseline MUST survive so the next edit reconciles as card===baseline → update
  // instead of falsely conflicting on an empty baseline.
  assert.strictEqual(wm.baseline.mailingAddress, '123 Main St, Vancouver, BC V6B 1A1');
});

test('state: a mailingAddress baseline round-trips through load/normalize', () => {
  const file = tempFile();
  state.configure(file);
  state.advanceWatermark('p1', 200, { mailingAddress: '9 Old Rd, Reno, NV 89501' });

  // Force a fresh read from disk (exercises normalizeWatermarks, not the in-flight object).
  state.configure(file);
  const wm = state.getWatermark('p1');

  assert.strictEqual(wm.baseline.mailingAddress, '9 Old Rd, Reno, NV 89501');
});

test('state: BASELINE_FIELDS includes mailingAddress alongside name/phone/email', () => {
  assert.deepStrictEqual(state.BASELINE_FIELDS, ['name', 'phone', 'email', 'mailingAddress']);
});

test('state: a corrupt file degrades to defaults instead of throwing', () => {
  const file = tempFile();
  fs.writeFileSync(file, '{ not json');
  state.configure(file);

  const loaded = state.load();

  assert.strictEqual(loaded.enabled, false);
});

test('state: setAuthStatus persists the last-known Contacts write authorization', () => {
  state.configure(tempFile());

  state.setAuthStatus('denied');

  assert.strictEqual(state.load().authStatus, 'denied');
});
