'use strict';

// AI-TOOL SCAN — looks in the USUAL places for cloud LLM API keys (OpenAI, Anthropic/Claude) and
// local model runners (Ollama, LM Studio) the user already has set up, so the Assistant's Model
// picker can RECOMMEND them instead of making the user hand-configure a provider.
//
// SECURITY POSTURE (this is the whole reason the module is split from the IPC layer):
//   * scan() runs in the MAIN process and may return the RAW key — the caller uses it to build a
//     provider config (Authorization / x-api-key header). It never persists the key.
//   * toPublic() strips every raw key to a masked preview + a human-readable source label. ONLY the
//     toPublic() shape is allowed to cross the IPC boundary to the renderer. The full key must never
//     reach the renderer / be written to the synced settings table.
//
// A GUI-launched Electron app does NOT inherit the user's interactive shell exports, so scanning the
// shell rc/profile files (where `export OPENAI_API_KEY=…` usually lives) matters as much as reading
// process.env. Command-substitution assignments (`export X=$(op read …)`) are intentionally skipped —
// we only pick up a literal key we can actually use.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Key shapes. OpenAI project/user keys start `sk-` (and `sk-proj-`); Anthropic keys start `sk-ant-`.
// The OpenAI matcher explicitly excludes the Anthropic prefix so the two never cross-detect.
const OPENAI_KEY_RE = /sk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{20,}/;
const ANTHROPIC_KEY_RE = /sk-ant-[A-Za-z0-9_-]{20,}/;

/** Read a file as UTF-8, returning '' on any error (missing/permission/binary). Never throws. */
function readSafe(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/** True when a path exists (file OR dir). Never throws. */
function pathExists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pull a LITERAL env assignment for `name` out of shell-rc-style text: `NAME=…`, `export NAME=…`,
 * with optional single/double quotes. Skips values that reference other things ($VAR, $(…), `…`) —
 * we can only use a concrete literal. Returns the unquoted value or ''.
 */
function parseEnvAssignment(text, name) {
  if (!text) return '';
  const re = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?${name}\\s*=\\s*(.+)`, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    let val = m[1].trim();
    // Strip a trailing inline comment on unquoted values (best-effort) and surrounding quotes.
    const quoted = /^(['"])([\s\S]*?)\1/.exec(val);
    if (quoted) {
      val = quoted[2];
    } else {
      val = val.split(/\s+#/)[0].trim();
    }
    if (!val) continue;
    if (/[$`]/.test(val)) continue; // command/var substitution — not a literal we can use
    return val;
  }
  return '';
}

/** The shell rc / profile files where an `export KEY=…` typically lives. */
function shellRcFiles(home) {
  return [
    '.zshrc',
    '.zshenv',
    '.zprofile',
    '.bashrc',
    '.bash_profile',
    '.profile',
    path.join('.config', 'fish', 'config.fish'),
  ].map((rel) => path.join(home, rel));
}

/**
 * Find the first key matching `keyRe` for env var `envName`, checking (in order):
 *   1. process.env[envName]                       source: 'environment'
 *   2. each explicit file in `keyFiles`           source: that file (~-relative)
 *   3. an assignment / literal key in a shell rc  source: that rc file (~-relative)
 * Returns { key, source } or { key:'', source:null }.
 */
function findKey({ envName, keyRe, keyFiles, home, env }) {
  const fromEnv = env[envName];
  if (typeof fromEnv === 'string' && keyRe.test(fromEnv)) {
    return { key: keyRe.exec(fromEnv)[0], source: 'environment' };
  }
  for (const file of keyFiles) {
    const text = readSafe(file);
    if (!text) continue;
    // A dedicated key file may be the bare key, an ENV assignment, or JSON with the key somewhere.
    const assigned = parseEnvAssignment(text, envName);
    if (assigned && keyRe.test(assigned)) {
      return { key: keyRe.exec(assigned)[0], source: tildify(file, home) };
    }
    const m = keyRe.exec(text);
    if (m) return { key: m[0], source: tildify(file, home) };
  }
  for (const rc of shellRcFiles(home)) {
    const text = readSafe(rc);
    if (!text) continue;
    const assigned = parseEnvAssignment(text, envName);
    if (assigned && keyRe.test(assigned)) {
      return { key: keyRe.exec(assigned)[0], source: tildify(rc, home) };
    }
  }
  return { key: '', source: null };
}

/** Replace the home prefix with `~` for a friendlier source label. */
function tildify(p, home) {
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

/** Detect a local runner by any of its marker dirs/binaries existing. */
function detectRunner({ dirs, bins, home, binDirs }) {
  for (const rel of dirs) {
    const full = path.join(home, rel);
    if (pathExists(full)) return { found: true, source: tildify(full, home) };
  }
  for (const dir of binDirs) {
    for (const bin of bins) {
      const full = path.join(dir, bin);
      if (pathExists(full)) return { found: true, source: full };
    }
  }
  return { found: false, source: null };
}

/** Common install dirs for CLI binaries (Homebrew arm64/intel + /usr/local). */
const DEFAULT_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];

/**
 * Scan the machine. `opts` allow full injection for tests:
 *   { home, env, binDirs }
 * Returns the FULL detail (INCLUDING raw keys) — main-process only. Use toPublic() before IPC.
 */
function scan(opts = {}) {
  const home = opts.home || os.homedir();
  const env = opts.env || process.env;
  const binDirs = opts.binDirs || DEFAULT_BIN_DIRS;

  const openai = findKey({
    envName: 'OPENAI_API_KEY',
    keyRe: OPENAI_KEY_RE,
    keyFiles: [
      path.join(home, '.openai'),
      path.join(home, '.config', 'openai', 'auth.json'),
      path.join(home, '.config', 'openai', 'config'),
      path.join(home, '.codex', 'auth.json'),
    ],
    home,
    env,
  });

  const anthropic = findKey({
    envName: 'ANTHROPIC_API_KEY',
    keyRe: ANTHROPIC_KEY_RE,
    keyFiles: [
      path.join(home, '.anthropic', 'api_key'),
      path.join(home, '.anthropic', 'auth.json'),
      path.join(home, '.config', 'anthropic', 'auth.json'),
    ],
    home,
    env,
  });

  const ollama = detectRunner({
    dirs: ['.ollama'],
    bins: ['ollama'],
    binDirs,
    home,
  });
  const lmstudio = detectRunner({
    dirs: ['.lmstudio', path.join('.cache', 'lm-studio')],
    bins: ['lms'],
    binDirs,
    home,
  });

  return {
    openai: { found: Boolean(openai.key), key: openai.key || null, source: openai.source },
    anthropic: { found: Boolean(anthropic.key), key: anthropic.key || null, source: anthropic.source },
    ollama: { found: ollama.found, endpoint: ollama.found ? 'http://127.0.0.1:11434/v1' : null, source: ollama.source },
    lmstudio: { found: lmstudio.found, endpoint: lmstudio.found ? 'http://127.0.0.1:1234/v1' : null, source: lmstudio.source },
  };
}

/** Mask a key to a safe preview: keep the recognizable prefix + last 4, redact the middle. */
function maskKey(key) {
  if (!key) return null;
  const s = String(key);
  const prefix = s.startsWith('sk-ant-') ? 'sk-ant-' : (s.startsWith('sk-') ? 'sk-' : '');
  const last4 = s.slice(-4);
  return `${prefix}…${last4}`;
}

/**
 * Strip a scan() result to the RENDERER-safe shape — raw keys become masked previews. This is the
 * ONLY scan shape allowed to cross IPC. `found`/`source`/`endpoint` are safe; `key` is dropped.
 */
function toPublic(result) {
  const r = result || {};
  const cloud = (c) => ({ found: Boolean(c && c.found), keyPreview: c && c.found ? maskKey(c.key) : null, source: (c && c.source) || null });
  const runner = (c) => ({ found: Boolean(c && c.found), endpoint: (c && c.endpoint) || null, source: (c && c.source) || null });
  return {
    openai: cloud(r.openai),
    anthropic: cloud(r.anthropic),
    ollama: runner(r.ollama),
    lmstudio: runner(r.lmstudio),
    anyFound: Boolean(
      (r.openai && r.openai.found)
      || (r.anthropic && r.anthropic.found)
      || (r.ollama && r.ollama.found)
      || (r.lmstudio && r.lmstudio.found),
    ),
  };
}

module.exports = {
  OPENAI_KEY_RE,
  ANTHROPIC_KEY_RE,
  parseEnvAssignment,
  findKey,
  detectRunner,
  scan,
  maskKey,
  toPublic,
};
