'use strict';

// Resolve the concrete light/dark color scheme the embedded app <webview> must render.
//
// The app view (the Expo Web build of dunbar-app) reads its light/dark appearance from CSS
// `prefers-color-scheme` via react-native-web's `useColorScheme()` (see dunbar-app
// src/hooks/use-theme.ts → `useResolvedDark`). In the desktop shell's transparent/vibrancy window
// that media query is NOT reliable for the guest webContents — it can resolve dark while the OS and
// the native chrome are light — which darkens the WHOLE app view. So main forces the guest's
// `prefers-color-scheme` deterministically (CDP Emulation.setEmulatedMedia) to the scheme resolved
// here, from the SAME source of truth the chrome uses:
//   1. the QA hard-override `DUNBAR_THEME=light|dark` wins over everything,
//   2. an explicit in-app pref ('light' | 'dark') is honored as-is,
//   3. 'system' (or any unknown pref) follows the real OS appearance.
// Pure + Electron-free so it unit-tests with the OS appearance mocked.

/**
 * @param {'system'|'light'|'dark'|undefined|null} pref  the in-app `theme_pref`
 * @param {object} [opts]
 * @param {boolean} [opts.osDark]  true when the OS is in dark mode; consulted only for 'system'
 * @param {string}  [opts.forced]  the `DUNBAR_THEME` QA override ('light'|'dark' wins over pref+OS)
 * @returns {'light'|'dark'}
 */
function resolveAppViewScheme(pref, opts) {
  const osDark = Boolean(opts && opts.osDark);
  const forced = opts && opts.forced;
  if (forced === 'light' || forced === 'dark') return forced;
  if (pref === 'light' || pref === 'dark') return pref;
  return osDark ? 'dark' : 'light';
}

// The `window` event + global the shell uses to push the resolved scheme into the guest so the app
// can react LIVE. Must stay in lockstep with dunbar-app's use-theme.ts (`DESKTOP_COLOR_SCHEME_EVENT`
// / `window.__dunbarColorScheme`).
const COLOR_SCHEME_EVENT = 'dunbar-color-scheme';

/**
 * Build the tiny script injected into the guest (via executeJavaScript) that publishes the resolved
 * scheme and fires a change event. `Emulation.setEmulatedMedia` keeps `matchMedia(...).matches`
 * truthful but does NOT dispatch a MediaQueryList `change` event, so react-native-web's
 * `useColorScheme()` never re-renders on an OS/pref switch (only a reload picks it up). Publishing an
 * explicit signal here lets the app subscribe directly instead of depending on that missing event.
 * @param {'light'|'dark'} scheme
 * @returns {string} an IIFE safe to run in the guest window
 */
function colorSchemeSignalScript(scheme) {
  const json = JSON.stringify(String(scheme));
  return (
    '(function () {' +
    'try {' +
    'window.__dunbarColorScheme = ' + json + ';' +
    "window.dispatchEvent(new CustomEvent(" + JSON.stringify(COLOR_SCHEME_EVENT) + ', { detail: ' + json + ' }));' +
    '} catch (e) {}' +
    '})();'
  );
}

module.exports = { resolveAppViewScheme, colorSchemeSignalScript, COLOR_SCHEME_EVENT };
