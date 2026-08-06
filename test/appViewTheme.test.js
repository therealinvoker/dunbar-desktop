'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { resolveAppViewScheme } = require('../lib/appViewTheme');

// The embedded app <webview> reads its light/dark from CSS prefers-color-scheme (react-native-web's
// useColorScheme → dunbar-app use-theme.ts). main forces that media to the scheme resolved here so
// the app view follows the SAME source of truth as the native chrome. These cover the mapping with
// the OS appearance mocked as a plain boolean.

test("'system' follows the OS: light OS → light", () => {
  assert.strictEqual(resolveAppViewScheme('system', { osDark: false }), 'light');
});

test("'system' follows the OS: dark OS → dark", () => {
  assert.strictEqual(resolveAppViewScheme('system', { osDark: true }), 'dark');
});

test("an explicit 'light' pref is honored even when the OS is dark", () => {
  assert.strictEqual(resolveAppViewScheme('light', { osDark: true }), 'light');
});

test("an explicit 'dark' pref is honored even when the OS is light", () => {
  assert.strictEqual(resolveAppViewScheme('dark', { osDark: false }), 'dark');
});

test('an unknown / missing pref follows the OS (matches mobile automatic)', () => {
  assert.strictEqual(resolveAppViewScheme(undefined, { osDark: false }), 'light');
  assert.strictEqual(resolveAppViewScheme(undefined, { osDark: true }), 'dark');
  assert.strictEqual(resolveAppViewScheme(null, { osDark: true }), 'dark');
  assert.strictEqual(resolveAppViewScheme('bogus', { osDark: false }), 'light');
});

test('the DUNBAR_THEME QA override wins over the pref AND the OS', () => {
  assert.strictEqual(resolveAppViewScheme('dark', { osDark: true, forced: 'light' }), 'light');
  assert.strictEqual(resolveAppViewScheme('light', { osDark: false, forced: 'dark' }), 'dark');
  assert.strictEqual(resolveAppViewScheme('system', { osDark: false, forced: 'dark' }), 'dark');
});

test('a non-light/dark forced value is ignored (falls back to pref + OS)', () => {
  assert.strictEqual(resolveAppViewScheme('system', { osDark: true, forced: 'nonsense' }), 'dark');
  assert.strictEqual(resolveAppViewScheme('light', { osDark: true, forced: '' }), 'light');
});

test('osDark defaults to false (light) when opts are omitted', () => {
  assert.strictEqual(resolveAppViewScheme('system'), 'light');
  assert.strictEqual(resolveAppViewScheme(undefined), 'light');
});
