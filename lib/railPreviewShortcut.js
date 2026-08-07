'use strict';

// Single source of truth for the designer rail-preview shortcut: ⌃⇧P (Control+Shift+P) cycles the
// left-rail CTA preview real→setup→qr→share→real. The renderer's plain `document.keydown` never fired
// in normal use because the app <webview> guest holds keyboard focus, so main.js now intercepts the
// combo via `before-input-event` on BOTH the guest and the shell webContents and forwards it to the
// shell renderer. This pure predicate is the exact match test, factored out so it can be unit-tested
// without spinning up Electron.

/**
 * True when an Electron `before-input-event` input is the rail-preview combo: a Control+Shift key-DOWN
 * of the `P` key with neither Cmd nor Alt held. Chosen because ⌃⇧P has no text-editing meaning, so
 * it's safe to always claim. Defensive against a null/odd `input` (returns false).
 *
 * @param {{ type?: string, key?: string, control?: boolean, shift?: boolean, meta?: boolean, alt?: boolean }} input
 * @returns {boolean}
 */
function isRailPreviewCombo(input) {
  if (!input || typeof input !== 'object') return false;
  return (
    input.type === 'keyDown' &&
    input.control === true &&
    input.shift === true &&
    !input.meta &&
    !input.alt &&
    String(input.key).toLowerCase() === 'p'
  );
}

module.exports = { isRailPreviewCombo };
