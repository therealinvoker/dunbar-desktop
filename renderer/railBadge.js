// Pure decision logic for the bottom-of-left-rail "invite" element.
//
// The rail shows ONE of these depending on whether a phone is paired with this Mac:
//   - NOT paired → the TWO-STEP "download → pair" QR block:
//                    ① the App Store URL QR ("Get Dunbar" / "Scan to download"), and
//                    ② the Mac's reusable pairing/Sync QR ("Already installed? / Scan to pair").
//                  We can't detect an App Store install (no install telemetry — the only phone signal is
//                  a completed pairing sync), so we show BOTH steps rather than guess. This module still
//                  resolves this whole state to the single 'qr' mode; renderer.js renders the two steps.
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
  /** The three mutually-exclusive things the rail invite (bottom-of-rail CTA) can render:
   *   - SETUP: "Set up Assistant" pill  — the Assistant isn't set up yet (fda && llm are the gate).
   *   - QR:    two-step download→pair    — Assistant is set up but NO phone is paired with this Mac.
   *            (renderer.js renders both the App Store QR and the pairing QR under this one mode.)
   *   - SHARE: "Share Dunbar" badge      — Assistant is set up AND a phone is paired.
   */
  const RAIL_MODE = { SETUP: 'setup', QR: 'qr', SHARE: 'share' };

  /** The valid preview-override values a designer can force via window.__dunbarRailPreview(mode). */
  const RAIL_MODES = [RAIL_MODE.SETUP, RAIL_MODE.QR, RAIL_MODE.SHARE];

  /**
   * Which invite mode to show for a pairing flag. Anything truthy → SHARE (a phone is paired, so offer
   * to share the app); everything else (false/undefined/null on first read) → QR (scan to download).
   *
   * Kept for back-compat with the original two-state rail; new call sites should prefer selectRailCta.
   *
   * @param {unknown} paired
   * @returns {'qr'|'share'}
   */
  function selectRailMode(paired) {
    return paired ? RAIL_MODE.SHARE : RAIL_MODE.QR;
  }

  /**
   * Pure 3-state selector for the bottom-of-rail CTA. Precedence:
   *   1. previewOverride WINS when it is one of 'setup'|'qr'|'share' (the designer preview hook —
   *      window.__dunbarRailPreview). Any other value (null/undefined/garbage) is ignored → real state.
   *   2. else NOT set up            → 'setup'  (open the Assistant view)
   *   3. else set up but NOT paired → 'qr'     (two-step download→pair block)
   *   4. else set up and paired     → 'share'  (copy the App Store link)
   *
   * Defaults for missing inputs preserve TODAY's UX: `assistantSetUp` defaults to `true` when undefined
   * (an existing/already-configured user should never be bumped back to the setup pill just because the
   * capability probe hasn't resolved yet — they land on qr/share exactly like the old two-state rail).
   * `paired` defaults to falsy → 'qr', matching selectRailMode's scan-to-download fallback.
   *
   * @param {{ paired?: unknown, assistantSetUp?: unknown, previewOverride?: unknown }} [state]
   * @returns {'setup'|'qr'|'share'}
   */
  function selectRailCta(state) {
    const s = state || {};
    if (RAIL_MODES.indexOf(s.previewOverride) !== -1) return s.previewOverride;
    const assistantSetUp = s.assistantSetUp === undefined ? true : Boolean(s.assistantSetUp);
    if (!assistantSetUp) return RAIL_MODE.SETUP;
    return s.paired ? RAIL_MODE.SHARE : RAIL_MODE.QR;
  }

  /** The designer-preview cycle: OFF (real state) → setup → qr → share → OFF, so the on-screen shortcut
   *  can step through every state and back. `null` represents "off" (no override). */
  const RAIL_PREVIEW_CYCLE = [null, RAIL_MODE.SETUP, RAIL_MODE.QR, RAIL_MODE.SHARE];

  /**
   * Next mode in the preview cycle for the current override. Advances OFF→setup→qr→share→OFF. Any
   * unknown/invalid `current` (garbage, undefined) is treated as OFF, so the first press lands on
   * 'setup'. Pure + side-effect-free so the cycle order is unit-testable.
   *
   * @param {unknown} current  the current override ('setup'|'qr'|'share'|null)
   * @returns {'setup'|'qr'|'share'|null}
   */
  function nextRailPreviewMode(current) {
    const i = RAIL_PREVIEW_CYCLE.indexOf(current);
    const idx = i === -1 ? 0 : i;
    return RAIL_PREVIEW_CYCLE[(idx + 1) % RAIL_PREVIEW_CYCLE.length];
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
    RAIL_MODES,
    RAIL_PREVIEW_CYCLE,
    selectRailMode,
    selectRailCta,
    nextRailPreviewMode,
    shareConfirmationToast,
  };
});
