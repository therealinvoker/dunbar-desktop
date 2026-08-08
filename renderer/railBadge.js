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
//   - NOT KNOWN YET → NEITHER. Pairing status arrives asynchronously (an IPC into main), so "unpaired"
//                  and "we haven't been told yet" are separate states here; guessing during the gap is
//                  what made the QR block flash past paired users on every launch.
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
   *
   * "We don't know yet" is deliberately NOT a member here: there is nothing to draw for it, so it's the
   * absence of a mode (RAIL_UNRESOLVED) rather than a fourth thing every render path has to learn.
   */
  const RAIL_MODE = { SETUP: 'setup', QR: 'qr', SHARE: 'share' };

  /** The valid preview-override values a designer can force via window.__dunbarRailPreview(mode). */
  const RAIL_MODES = [RAIL_MODE.SETUP, RAIL_MODE.QR, RAIL_MODE.SHARE];

  /** What selectRailCta returns while pairing status is still unknown: no mode at all, so renderer.js
   *  hides every block AND the invite container. Showing the wrong invite for the few frames before the
   *  probe answers is what made the QR block flash past paired users at every launch. */
  const RAIL_UNRESOLVED = null;

  /**
   * Which invite mode to show for a pairing flag. Anything truthy → SHARE (a phone is paired, so offer
   * to share the app); everything else → QR (scan to download).
   *
   * Kept for back-compat with the original two-state rail; new call sites should prefer selectRailCta.
   * This signature CANNOT express "pairing status not known yet" — a missing flag is indistinguishable
   * from a real `false` — which is exactly why selectRailCta takes `paired` as a tri-state instead.
   *
   * @param {unknown} paired
   * @returns {'qr'|'share'}
   */
  function selectRailMode(paired) {
    return paired ? RAIL_MODE.SHARE : RAIL_MODE.QR;
  }

  /**
   * Is the pairing probe's answer actually in? `paired` is TRI-state for the rail: `undefined`/`null`
   * mean "not known yet" (the boot state, and the state after a probe that hasn't come back), and any
   * other value is a real answer. Treating a missing flag as `false` is the bug this separates out.
   *
   * @param {unknown} paired
   * @returns {boolean}
   */
  function isRailPairingResolved(paired) {
    return paired !== undefined && paired !== null;
  }

  /** How long the rail waits for the FIRST pairing answer before giving up on it. The real probe is a
   *  directory read in main that answers in milliseconds, so this only covers the environmental ways it
   *  can never answer at all (no preload API, an unregistered handler, an IPC that hangs). Sized at two
   *  full 2s poll ticks so a merely slow answer is never mistaken for a missing one. */
  const RAIL_PAIRING_GRACE_MS = 4000;

  /**
   * The pairing flag to render with, given the last probe result and how long we've waited for it. A
   * resolved flag passes straight through; an unresolved one STAYS unresolved (rail shows nothing)
   * until the grace window closes, after which it settles to `false` — a resolved "not paired" → 'qr'.
   *
   * Settling on unpaired rather than paired is deliberate: someone who genuinely has no phone paired
   * and is shown no QR codes has no way to onboard at all, while a paired user looking at the
   * download→pair block is merely looking at the wrong (harmless) thing. That's the same asymmetry the
   * original always-'qr' fallback encoded — it just no longer fires during the milliseconds when the
   * answer is simply in flight.
   *
   * @param {unknown} paired    the last probe result (undefined/null = still unknown)
   * @param {unknown} waitedMs  ms since the first probe was kicked off
   * @returns {boolean|undefined}  a resolved flag, or undefined while it's still worth waiting
   */
  function settleRailPaired(paired, waitedMs) {
    if (isRailPairingResolved(paired)) return Boolean(paired);
    return Number(waitedMs) >= RAIL_PAIRING_GRACE_MS ? false : undefined;
  }

  /**
   * Pure selector for the bottom-of-rail CTA. Precedence:
   *   1. previewOverride WINS when it is one of 'setup'|'qr'|'share' (the designer preview hook —
   *      window.__dunbarRailPreview). Any other value (null/undefined/garbage) is ignored → real state.
   *      It wins even while pairing is unresolved, so ⌃⇧P can force any state from the first frame.
   *   2. else NOT set up            → 'setup'  (open the Assistant view)
   *   3. else pairing NOT resolved  → null     (render NOTHING — we don't yet know which invite is right)
   *   4. else set up but NOT paired → 'qr'     (two-step download→pair block)
   *   5. else set up and paired     → 'share'  (copy the App Store link)
   *
   * The unresolved gate sits BELOW the setup rule on purpose: "not set up" already answers the question
   * without consulting the pairing flag, so an unresolved probe shouldn't blank a rail we could fill.
   *
   * `assistantSetUp` defaults to `true` when undefined (an existing/already-configured user should never
   * be bumped back to the setup pill just because the capability probe hasn't resolved yet). `paired`
   * gets NO such default — undefined/null mean "not known yet" and resolve to null, not 'qr'. A caller
   * that has genuinely established the phone is unpaired passes `false`; renderer.js reaches that via
   * settleRailPaired, which also converts a probe that never answers into a plain `false`.
   *
   * @param {{ paired?: unknown, assistantSetUp?: unknown, previewOverride?: unknown }} [state]
   * @returns {'setup'|'qr'|'share'|null}
   */
  function selectRailCta(state) {
    const s = state || {};
    if (RAIL_MODES.indexOf(s.previewOverride) !== -1) return s.previewOverride;
    const assistantSetUp = s.assistantSetUp === undefined ? true : Boolean(s.assistantSetUp);
    if (!assistantSetUp) return RAIL_MODE.SETUP;
    if (!isRailPairingResolved(s.paired)) return RAIL_UNRESOLVED;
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
    RAIL_UNRESOLVED,
    RAIL_PAIRING_GRACE_MS,
    RAIL_PREVIEW_CYCLE,
    selectRailMode,
    isRailPairingResolved,
    settleRailPaired,
    selectRailCta,
    nextRailPreviewMode,
    shareConfirmationToast,
  };
});
