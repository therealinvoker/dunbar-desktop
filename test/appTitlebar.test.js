'use strict';

// Guards the desktop title-bar drag strip in renderer/index.html + renderer/styles.css.
//
// `.app-titlebar` is the only way to drag the window from the main canvas: that canvas is filled by the
// app <webview>, which cannot be made a drag region without killing its clicks/scroll and whose own
// `-webkit-app-region` doesn't reach the host window. So the strip must stay draggable.
//
// It must also stay INVISIBLE, which here means matching the canvas rather than painting nothing. Two
// attempts failed first: the rail's frosted material (25% surface + an 18px backdrop blur) washed out
// to a milky band, because the rail samples the app board behind it while this strip has only
// transparent ancestors over the macOS vibrancy; and then full transparency, which swapped the milky
// band for a raw-vibrancy one, because the canvas below is opaque. The strip now paints the canvas
// colour itself.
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

test('the title-bar strip paints the CANVAS colour, so it reads as the top of the app', () => {
  const decls = titlebarDeclarations();

  // Matching the canvas is the whole fix, and the canvas is opaque `--c-bg` (dunbar-app paints
  // `colors.bg` on every normal route; theme.generated.css maps that same `bg` onto --c-bg). Anything
  // else here is a band in a different tone — which is exactly how the first two attempts failed.
  const backgrounds = decls.match(/background(-color)?:\s*[^;]+/g) ?? [];
  assert.strictEqual(backgrounds.length, 1, '.app-titlebar should declare exactly one background');
  assert.match(
    backgrounds[0],
    /:\s*var\(--c-bg\)\s*$/,
    `.app-titlebar must paint the canvas colour var(--c-bg) (found "${backgrounds[0].trim()}")`,
  );
});

test('the strip never goes back to the rail material that caused the grey bar', () => {
  const decls = titlebarDeclarations();

  assert.doesNotMatch(
    decls,
    /color-mix/,
    'no color-mix here: the 25% rail mix is what read as a grey bar, and any translucency lets vibrancy tint the strip away from the opaque canvas',
  );
  assert.doesNotMatch(
    decls,
    /--c-surface/,
    'surface is the raised-card colour and sits lighter than the canvas — matching it would shift the band, not remove it',
  );
  assert.doesNotMatch(
    decls,
    /backdrop-filter/,
    'no backdrop blur: nothing to frost through an opaque fill, and blurring the vibrancy is what washed the strip to milky grey',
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
