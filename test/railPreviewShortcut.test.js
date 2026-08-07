'use strict';

// Unit tests for lib/railPreviewShortcut.js — the PURE match test behind the ⌃⇧P (Control+Shift+P)
// designer rail-preview shortcut that main.js runs on `before-input-event`. No Electron/DOM is
// exercised; we feed it plain input-shaped objects.

const test = require('node:test');
const assert = require('node:assert/strict');

const { isRailPreviewCombo } = require('../lib/railPreviewShortcut');

const base = { type: 'keyDown', key: 'p', control: true, shift: true, meta: false, alt: false };

test('matches Control+Shift+P key-down (lower- and upper-case key)', () => {
  assert.equal(isRailPreviewCombo({ ...base, key: 'p' }), true);
  assert.equal(isRailPreviewCombo({ ...base, key: 'P' }), true);
});

test('ignores key-up (only claims the key-down)', () => {
  assert.equal(isRailPreviewCombo({ ...base, type: 'keyUp' }), false);
});

test('requires BOTH Control and Shift', () => {
  assert.equal(isRailPreviewCombo({ ...base, control: false }), false);
  assert.equal(isRailPreviewCombo({ ...base, shift: false }), false);
});

test('rejects when Cmd or Alt is also held', () => {
  assert.equal(isRailPreviewCombo({ ...base, meta: true }), false);
  assert.equal(isRailPreviewCombo({ ...base, alt: true }), false);
});

test('rejects other keys', () => {
  assert.equal(isRailPreviewCombo({ ...base, key: 'o' }), false);
  assert.equal(isRailPreviewCombo({ ...base, key: 'Enter' }), false);
});

test('is defensive against null/odd input', () => {
  assert.equal(isRailPreviewCombo(null), false);
  assert.equal(isRailPreviewCombo(undefined), false);
  assert.equal(isRailPreviewCombo('p'), false);
  assert.equal(isRailPreviewCombo({}), false);
});
