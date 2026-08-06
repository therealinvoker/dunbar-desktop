'use strict';

const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');

const { resolveAppViewScheme, colorSchemeSignalScript, COLOR_SCHEME_EVENT } = require('../lib/appViewTheme');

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

// ── colorSchemeSignalScript ───────────────────────────────────────────────────────────────────────
// CDP media emulation keeps matchMedia().matches truthful but fires no MediaQueryList `change` event,
// so react-native-web's useColorScheme() wouldn't update live. The shell injects this script to
// publish the resolved scheme + fire an explicit event the app subscribes to. Run it against a fake
// guest `window` to prove BOTH effects fire together (that is what makes the app re-resolve live).

/** Run the injected script in a sandbox with a minimal fake `window`, capturing what it does. */
function runSignalScript(scheme) {
  const events = [];
  const sandbox = {};
  sandbox.window = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(ev) {
      events.push(ev);
      return true;
    },
  };
  // A minimal CustomEvent stand-in (jsdom-free sandbox) that records type + detail like the DOM one.
  sandbox.CustomEvent = class CustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init && init.detail;
    }
  };
  vm.runInNewContext(colorSchemeSignalScript(scheme), sandbox);
  return { window: sandbox.window, events };
}

test('the signal script publishes __dunbarColorScheme AND fires the change event', () => {
  const { window, events } = runSignalScript('dark');
  assert.strictEqual(window.__dunbarColorScheme, 'dark');
  assert.strictEqual(events.length, 1, 'exactly one event is dispatched');
  assert.strictEqual(events[0].type, COLOR_SCHEME_EVENT);
  assert.strictEqual(events[0].detail, 'dark', 'the event carries the resolved scheme as its detail');
});

test('the signal script carries the light scheme too', () => {
  const { window, events } = runSignalScript('light');
  assert.strictEqual(window.__dunbarColorScheme, 'light');
  assert.strictEqual(events[0].detail, 'light');
});

test('the signal script never throws even if the guest lacks dispatchEvent/CustomEvent', () => {
  // A guest window with no dispatchEvent (e.g. a pre-load blank context) must not crash the injection.
  const sandbox = { window: {} };
  assert.doesNotThrow(() => vm.runInNewContext(colorSchemeSignalScript('dark'), sandbox));
  // The global is still published — only the (best-effort) event is skipped.
  assert.strictEqual(sandbox.window.__dunbarColorScheme, 'dark');
});
