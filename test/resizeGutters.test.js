'use strict';

// Guards the desktop window-resize gutters in renderer/index.html + renderer/styles.css. The window's
// draggable chrome (`-webkit-app-region: drag` on .sidenav + .app-titlebar) reaches the window edges
// and, on macOS, swallows the OS resize hit-target/cursor there — so the resize affordance is hard to
// invoke. The fix overlays thin NON-draggable strips with resize cursors along the affected
// edges/corners. There is no JS resize math (the OS performs the resize), so we assert on the static
// markup + CSS instead — pure text checks that run under `node --test` with no Electron/DOM, matching
// importSourcesDefaults.test.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const INDEX = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const STYLES = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

test('index.html renders all five resize gutters, hidden from assistive tech', () => {
  for (const cls of ['wrg-top', 'wrg-left', 'wrg-bottom', 'wrg-tr', 'wrg-bl']) {
    const present = INDEX.includes(`win-resize-gutter ${cls}`) || INDEX.includes(`${cls}"`);
    assert.strictEqual(present, true, `index.html should render the ${cls} gutter`);
  }

  const decorative = /<div aria-hidden="true">\s*<div class="win-resize-gutter wrg-top">/.test(INDEX);
  assert.strictEqual(decorative, true, 'the gutters should live in an aria-hidden container');
});

test('the gutters are non-draggable so the OS can resize from them', () => {
  const block = STYLES.slice(STYLES.indexOf('.win-resize-gutter {'));
  const noDrag = /\.win-resize-gutter\s*\{[^}]*-webkit-app-region:\s*no-drag/.test(block);

  assert.strictEqual(noDrag, true, '.win-resize-gutter must set -webkit-app-region: no-drag');
});

test('each gutter exposes the correct resize cursor for a generous edge hit area', () => {
  const cursorFor = (cls) => {
    const m = STYLES.match(new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`));
    const decls = m ? m[1] : '';
    const c = decls.match(/cursor:\s*([a-z-]+)/);
    return c ? c[1] : null;
  };

  assert.strictEqual(cursorFor('wrg-top'), 'ns-resize', 'top edge → ns-resize');
  assert.strictEqual(cursorFor('wrg-left'), 'ew-resize', 'left edge → ew-resize');
  assert.strictEqual(cursorFor('wrg-bottom'), 'ns-resize', 'bottom edge → ns-resize');
  assert.strictEqual(cursorFor('wrg-tr'), 'nesw-resize', 'top-right corner → nesw-resize');
  assert.strictEqual(cursorFor('wrg-bl'), 'nesw-resize', 'bottom-left corner → nesw-resize');
});

test('the top strip stays thin (6px) so it clears the macOS traffic lights', () => {
  const m = STYLES.match(/\.wrg-top\s*\{([^}]*)\}/);
  const height = m && m[1].match(/height:\s*(\d+)px/);

  assert.ok(height, '.wrg-top should declare a pixel height');
  assert.ok(Number(height[1]) <= 8, 'the top gutter must stay a thin edge strip (<= 8px)');
});

test('the gutters sit above every chrome layer so the edge is always grabbable', () => {
  const m = STYLES.match(/\.win-resize-gutter\s*\{([^}]*)\}/);
  const z = m && m[1].match(/z-index:\s*(\d+)/);

  assert.ok(z, '.win-resize-gutter should declare a z-index');
  assert.ok(Number(z[1]) >= 400, 'gutters must sit above rail/overlays/toasts (>= 400)');
});
