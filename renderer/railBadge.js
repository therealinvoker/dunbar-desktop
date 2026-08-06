// Pure decision logic for the bottom-of-left-rail "invite" element.
//
// The rail shows ONE of two things depending on whether a phone is paired with this Mac:
//   - NOT paired → a QR code encoding the App Store URL ("Get Dunbar" / "Scan to download").
//   - PAIRED     → a "Share Dunbar" badge that copies the App Store link to the clipboard.
//
// This module owns only the SIDE-EFFECT-FREE parts — which mode to render for a given paired flag, and
// the confirmation-toast copy for the share/copy action — so renderer.js stays thin DOM glue and the
// decision is unit-testable under `node --test`. It deliberately holds NO url and NO DOM/IPC: the App
// Store URL is the single lib/appStore.js constant (exposed to the renderer as window.dunbar.appStoreUrl),
// and renderer.js does the copy + showToast.
//
// UMD shim: attaches to `window.DunbarRailBadge` in the Electron chrome (loaded via <script> before
// renderer.js) and to `module.exports` under Node for the tests — same pattern as infoReview.js.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DunbarRailBadge = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  /** The two mutually-exclusive things the rail invite can render. */
  const RAIL_MODE = { QR: 'qr', SHARE: 'share' };

  /**
   * Which invite mode to show for a pairing flag. Anything truthy → SHARE (a phone is paired, so offer
   * to share the app); everything else (false/undefined/null on first read) → QR (scan to download).
   *
   * @param {unknown} paired
   * @returns {'qr'|'share'}
   */
  function selectRailMode(paired) {
    return paired ? RAIL_MODE.SHARE : RAIL_MODE.QR;
  }

  /**
   * Toast copy shown after the Share badge copies the App Store link to the clipboard. Keyed so a rapid
   * second click replaces (not stacks) the confirmation. Shape matches renderer.js `showToast`.
   *
   * @returns {{ kind:'success', key:string, title:string, body:string }}
   */
  function shareConfirmationToast() {
    return {
      kind: 'success',
      key: 'rail-share',
      title: 'Link copied',
      body: 'The App Store link is on your clipboard — paste it anywhere to share Dunbar.',
    };
  }

  return {
    RAIL_MODE,
    selectRailMode,
    shareConfirmationToast,
  };
});
