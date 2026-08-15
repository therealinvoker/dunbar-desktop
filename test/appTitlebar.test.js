'use strict';

// Guards the desktop title-bar drag strip in renderer/index.html + renderer/styles.css.
//
// `.app-titlebar` is the only way to drag the window from the main canvas: that canvas is filled by the
// app <webview>, which cannot be made a drag region without killing its clicks/scroll and whose own
// `-webkit-app-region` doesn't reach the host window. So the strip must stay draggable.
//
// It must also stay INVISIBLE. It once carried the left rail's frosted material (25% surface + an
// 18px backdrop blur) on the theory that rail and top bar should read as one continuous chrome. But the
// rail is an overlay that samples the app board behind it, while this strip lies on transparent
// ancestors over the macOS vibrancy — so the same declarations produced a washed-out milky band across
// the top of the app, reported as "a grey bar over the main canvas".
//
// Those two requirements pull in opposite directions (delete the element and the grey goes with the
// drag), which is exactly why they're pinned here. Static text checks against the markup + CSS, run
// under `node --test` with no Electron/DOM, matching resizeGutters.test.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const INDEX = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const STYLES = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

/**
 * The DECLARATIONS of the generic `.app-titlebar` rule, with comments stripped.
 *
 * Comments are removed on purpose: this file's rule explains at length which properties it must NOT
 * carry, and a test that matched prose would pass or fail on the wording rather than on the CSS.
 */
function titlebarDeclarations() {
  const m = STYLES.match(/(^|\n)\.app-titlebar\s*\{([^}]*)\}/);
  assert.ok(m, 'renderer/styles.css should declare a generic .app-titlebar rule');
  return m[2].replace(/\/\*[\s\S]*?\*\//g, '');
}

test('the title-bar strip stays draggable — it is the ONLY drag handle over the app canvas', () => {
  const decls = titlebarDeclarations();

  assert.match(
    decls,
    /-webkit-app-region:\s*drag/,
    '.app-titlebar must keep -webkit-app-region: drag, or the window cannot be moved from the canvas',
  );
  assert.doesNotMatch(decls, /-webkit-app-region:\s*no-drag/, '.app-titlebar must not opt OUT of dragging');
});

test('the title-bar strip paints NOTHING — no grey band over the canvas', () => {
  const decls = titlebarDeclarations();

  // Every `background`/`background-color` present must be the transparent one. Written as "no
  // non-transparent background" rather than "background: transparent is present" so that adding a
  // second, opaque background declaration below it still fails.
  const backgrounds = decls.match(/background(-color)?:\s*[^;]+/g) ?? [];
  for (const decl of backgrounds) {
    assert.match(decl, /:\s*transparent\s*$/, `.app-titlebar must not paint a background (found "${decl.trim()}")`);
  }

  assert.doesNotMatch(
    decls,
    /color-mix/,
    '.app-titlebar must not tint itself with the surface token — that mix is the rail material, and it read as a grey bar here',
  );
  assert.doesNotMatch(
    decls,
    /backdrop-filter/,
    'no backdrop blur: the backdrop is already the macOS vibrancy material, and blurring it again is what washed the strip to milky grey',
  );
});

test('the strip keeps a real height, so making it invisible did not make it ungrabbable', () => {
  const decls = titlebarDeclarations();

  assert.match(decls, /height:\s*var\(--space-xxl\)/, '.app-titlebar should keep its token-driven title-bar height');
});

test('both places that render the strip still do — the app canvas and the Assistant page', () => {
  const rendered = INDEX.match(/<div class="app-titlebar" aria-hidden="true"><\/div>/g) ?? [];

  assert.strictEqual(rendered.length, 2, 'index.html should render .app-titlebar for the app canvas AND the Assistant page');
});

test('the traffic-light clearance on the rail is untouched', () => {
  // The strip sits right of the 188px rail and must never be the thing clearing the traffic lights —
  // that is the rail's own top padding. Losing it would tuck the window controls under the wordmark.
  const m = STYLES.match(/(^|\n)\.sidenav\s*\{([^}]*)\}/);
  assert.ok(m, 'styles.css should declare a .sidenav rule');

  assert.match(m[2], /padding-top:\s*44px/, '.sidenav must keep the 44px top padding that clears the traffic lights');
});
