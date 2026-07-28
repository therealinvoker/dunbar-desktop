'use strict';

// Generate renderer/theme.generated.css from the APP's source of truth:
// dunbar-app/src/constants/theme.ts. This keeps the desktop helper's chrome (colors, spacing,
// radius, fonts, card-lift shadow) visually identical to the mobile app and prevents hand-picked
// hex from drifting. Run: `npm run gen:theme` (also runs on `npm start` via prestart).
//
// The theme.ts objects are flat `key: value` literals, so we extract each named block and regex the
// pairs — no TS toolchain needed. If theme.ts changes shape, re-run this rather than editing CSS.

const fs = require('node:fs');
const path = require('node:path');

const THEME_TS = path.join(__dirname, '..', '..', 'dunbar-app', 'src', 'constants', 'theme.ts');
const OUT = path.join(__dirname, '..', 'renderer', 'theme.generated.css');
const OUT_JSON = path.join(__dirname, '..', 'renderer', 'theme.generated.json');

function readTheme() {
  if (!fs.existsSync(THEME_TS)) {
    throw new Error(`theme.ts not found at ${THEME_TS} — is dunbar-app a sibling checkout?`);
  }
  return fs.readFileSync(THEME_TS, 'utf8');
}

/** Extract the body of `export const NAME = { ... }` (up to the matching `}`), or null. */
function extractBlock(src, name) {
  const start = src.indexOf(`export const ${name}`);
  if (start === -1) return null;
  const open = src.indexOf('{', start);
  const close = src.indexOf('}', open);
  if (open === -1 || close === -1) return null;
  return src.slice(open + 1, close);
}

/** Parse `key: 'value'` string pairs from a block into an object. */
function parseStringPairs(block) {
  const out = {};
  const re = /(\w+):\s*'([^']*)'/g;
  let m;
  while ((m = re.exec(block))) out[m[1]] = m[2];
  return out;
}

/** Parse `key: 123` numeric pairs from a block into an object. */
function parseNumberPairs(block) {
  const out = {};
  const re = /(\w+):\s*(\d+)\b/g;
  let m;
  while ((m = re.exec(block))) out[m[1]] = Number(m[2]);
  return out;
}

const camelToKebab = (s) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function colorVars(palette, indent) {
  return Object.entries(palette)
    .map(([k, v]) => `${indent}--c-${camelToKebab(k)}: ${v};`)
    .join('\n');
}

function main() {
  const src = readTheme();

  // Use the app's DEFAULT palette: the embedded app view defaults to the "Bright" circle theme
  // (see dunbar-app use-theme.ts `circleTheme = 'bright'` → useColors returns BrightColors /
  // BrightDarkColors), i.e. crisp white in light, cool near-black in dark, blue accent. The chrome
  // MUST mirror that or Connections looks off-palette (the earlier Earthtone LightColors/DarkColors
  // rendered a warm-beige/terracotta chrome that didn't match the white/blue app).
  const light = parseStringPairs(extractBlock(src, 'BrightColors'));
  const dark = parseStringPairs(extractBlock(src, 'BrightDarkColors'));
  const spacing = parseNumberPairs(extractBlock(src, 'Spacing'));
  const radius = parseNumberPairs(extractBlock(src, 'Radius'));
  const fonts = parseStringPairs(extractBlock(src, 'Fonts'));

  // lightCardLift(): pull the shadow numbers to reconstruct the CSS box-shadow.
  const liftBlock = src.slice(src.indexOf('function lightCardLift'));
  const opacity = (liftBlock.match(/shadowOpacity:\s*([\d.]+)/) || [])[1] || '0.14';
  const radiusPx = (liftBlock.match(/shadowRadius:\s*(\d+)/) || [])[1] || '9';
  const offsetY = (liftBlock.match(/height:\s*(\d+)/) || [])[1] || '3';

  const spacingVars = Object.entries(spacing)
    .map(([k, v]) => `  --space-${k}: ${v}px;`)
    .join('\n');
  const radiusVars = Object.entries(radius)
    .map(([k, v]) => `  --radius-${k}: ${v}px;`)
    .join('\n');

  // theme.ts serif is the loaded Newsreader family; map to a web-loadable stack (index.html pulls
  // Newsreader from Google Fonts). System sans maps to the platform UI stack.
  const serif = /Newsreader/.test(fonts.serif || '') ? "'Newsreader', Georgia, serif" : fonts.serif;
  const sans = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

  // The dark token set, emitted twice: once under the OS `prefers-color-scheme` media query (the
  // default when the chrome hasn't been explicitly pinned) and once under `:root[data-theme='dark']`
  // (the deterministic pin renderer.js sets from the app's theme_pref). Same values both times — a
  // single source of truth (theme.ts), NOT a parallel palette.
  const darkVarsMedia = colorVars(dark, '    ');
  const darkVarsPinned = colorVars(dark, '  ');

  const css = `/* AUTO-GENERATED from ../dunbar-app/src/constants/theme.ts by scripts/generate-theme.js.
   Do NOT edit by hand — run \`npm run gen:theme\`. Light = BrightColors, dark = BrightDarkColors (the
   app's DEFAULT circle theme). Light is the :root default; dark applies via the OS
   \`prefers-color-scheme\` media query AND via an explicit \`:root[data-theme='dark']\` pin that
   renderer.js sets from the app's in-app theme preference. The pin exists because this window uses
   macOS vibrancy, where the renderer's \`prefers-color-scheme\` can lag \`nativeTheme.themeSource\`;
   the opaque chrome surfaces (Connect/Sync overlays + toasts) would otherwise paint the wrong-scheme
   tokens while the translucent nav (which reveals the correctly-themed frost) looked fine. */
:root {
${colorVars(light, '  ')}

${spacingVars}

${radiusVars}

  --font-serif: ${serif};
  --font-sans: ${sans};

  /* lightCardLift() surface treatment (light mode only). */
  --card-shadow: 0 ${offsetY}px ${radiusPx}px rgba(0, 0, 0, ${opacity});

  /* UA color-scheme (native form controls, scrollbars); the dark rules below flip it. */
  color-scheme: light;
}

/* OS-driven dark — applies only while the chrome has NOT been explicitly pinned to a scheme by
   renderer.js (\`data-theme\`). Once a pin is present the \`:root[data-theme='dark']\` /
   \`:root[data-theme='light']\` rules win, so an explicit in-app light/dark choice is honored even if
   this vibrancy window's \`prefers-color-scheme\` is stuck on the OS value. */
@media (prefers-color-scheme: dark) {
  :root:not([data-theme='light']) {
${darkVarsMedia}

    /* Dark mode is intentionally flat (no card lift) — mirrors the app. */
    --card-shadow: none;
    color-scheme: dark;
  }
}

/* Explicit pin (renderer.js resolves 'system' via matchMedia, and light/dark straight from the
   app's theme_pref). Deterministic: independent of prefers-color-scheme. */
:root[data-theme='dark'] {
${darkVarsPinned}

  --card-shadow: none;
  color-scheme: dark;
}
`;

  fs.writeFileSync(OUT, css);
  console.log(`Wrote ${path.relative(process.cwd(), OUT)} (${Object.keys(light).length} colors, light+dark)`);

  // Machine-readable subset so the main process can paint the native window chrome (backgroundColor)
  // in the same tokens — no hand-picked hex that drifts from theme.ts.
  const meta = {
    light: { bg: light.bg, surface: light.surface },
    dark: { bg: dark.bg, surface: dark.surface },
  };
  fs.writeFileSync(OUT_JSON, `${JSON.stringify(meta, null, 2)}\n`);
  console.log(`Wrote ${path.relative(process.cwd(), OUT_JSON)}`);
}

main();
