'use strict';

// Pure match test for the on-demand CPU-profile capture shortcut: ⌃⇧D (Control+Shift+D).
//
// Same mechanism and the same reason as lib/railPreviewShortcut.js — the app <webview> guest usually
// owns keyboard focus, so a plain renderer keydown never fires and the combo has to be claimed at the
// main process via `before-input-event`. ⌃⇧D was picked because it has no text-editing meaning and
// doesn't collide with ⌃⇧P (the designer rail-preview cycle) or any menu accelerator.
//
// The listener is only ever attached when DUNBAR_PROFILE=1, so with diagnostics off the key does
// nothing and costs nothing.

/**
 * True when an Electron `before-input-event` input is the profile-capture combo: a Control+Shift
 * key-DOWN of the `D` key with neither Cmd nor Alt held. Defensive against a null/odd `input`.
 *
 * @param {{ type?: string, key?: string, control?: boolean, shift?: boolean, meta?: boolean, alt?: boolean }} input
 * @returns {boolean}
 */
function isProfileCaptureCombo(input) {
  if (!input || typeof input !== 'object') return false;
  return (
    input.type === 'keyDown' &&
    input.control === true &&
    input.shift === true &&
    !input.meta &&
    !input.alt &&
    String(input.key).toLowerCase() === 'd'
  );
}

module.exports = { isProfileCaptureCombo };
