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

module.exports = { resolveAppViewScheme };
