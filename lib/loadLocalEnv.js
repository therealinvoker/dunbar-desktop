'use strict';

// Dev convenience: load local, GITIGNORED secret files (e.g. .env.notary / .env.gcal) into the
// process environment at startup so `npm start` "just works" without the caller having to
// `set -a; . ./.env.notary; set +a` first. Kept as a tiny, dependency-free, unit-testable helper
// (no `dotenv`) — the file format we support is the same `export KEY="value"` shell-sourceable form
// the notary file already uses, so ONE file works both when sourced by a shell AND when read here.
//
// Rules:
//  - Only keys NOT already present (unset or empty) in the target env are filled, so an explicitly
//    exported env var always wins over the file (lets a one-off `KEY=… npm start` override).
//  - Missing/unreadable files are silently skipped (these files don't exist in packaged builds).
//  - Values are never logged — callers should only ever log the KEY NAMES that were applied.

/**
 * Parse the contents of a shell-sourceable env file into a plain `{ KEY: value }` object.
 * Supports blank lines, `#` full-line comments, an optional `export ` prefix, and single/double
 * quoted values (surrounding matching quotes are stripped). Malformed lines are ignored.
 * @param {string} contents
 * @returns {Record<string,string>}
 */
function parseEnvFile(contents) {
  const out = {};
  if (typeof contents !== 'string') return out;
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let s = line;
    if (s.startsWith('export ')) s = s.slice('export '.length).trim();
    const eq = s.indexOf('=');
    if (eq <= 0) continue;
    const key = s.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = s.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value[0] === '"' && value[value.length - 1] === '"') ||
        (value[0] === "'" && value[value.length - 1] === "'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Read each file in order and fill the target env with any keys it doesn't already have.
 * @param {string[]} files absolute paths to try, in order
 * @param {{ env?: NodeJS.ProcessEnv, fs?: { readFileSync: Function } }} [options]
 * @returns {string[]} the key names that were applied (never the values)
 */
function loadLocalEnv(files, options = {}) {
  const env = options.env || process.env;
  // eslint-disable-next-line global-require
  const fsImpl = options.fs || require('node:fs');
  const applied = [];
  for (const file of files || []) {
    let contents;
    try {
      contents = fsImpl.readFileSync(file, 'utf8');
    } catch {
      continue; // missing / unreadable → skip
    }
    const parsed = parseEnvFile(contents);
    for (const [key, value] of Object.entries(parsed)) {
      const current = env[key];
      if (current === undefined || current === '') {
        env[key] = value;
        applied.push(key);
      }
    }
  }
  return applied;
}

module.exports = { parseEnvFile, loadLocalEnv };
