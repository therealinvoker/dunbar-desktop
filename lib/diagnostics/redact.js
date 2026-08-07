'use strict';

// PII-safe normalizers + log-line parsers for the performance diagnostics.
//
// HARD RULE for this whole subsystem: the diagnostics log records SHAPES, COUNTS, TIMINGS, PIDS and
// CHANNEL NAMES — never data. A Dunbar DB is a person's entire social graph, so a profiling log that
// leaked names, emails, phone numbers or message bodies would be far worse than the CPU bug it was
// meant to catch. Bound parameters are never touched at all (the DB hook only ever sees `sql`), and
// `sqlShape` additionally strips any literal that got inlined into the statement text.
//
// The parsers turn EXISTING, already-emitted diagnostic log lines into structured counters. That is
// deliberate: it lets the desktop side absorb signals that live in code this change does not touch —
// the app bundle's runaway version-bump warning, and the Contacts self-update pass summaries.

/** Cap any free-form key (channel, op, shape) so one pathological string can't bloat the log. */
function safeKey(value, maxLen = 200) {
  const s = String(value == null ? '' : value);
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

/**
 * Normalize a SQL statement into a groupable, literal-free SHAPE.
 *
 * Two jobs at once: privacy (any inlined string/number literal becomes `?`) and aggregation (whitespace
 * collapses, so the same logical query issued from two call sites lands in one bucket and its rate is
 * actually visible).
 *
 * @param {string} sql
 * @param {number} [maxLen]
 * @returns {string}
 */
function sqlShape(sql, maxLen = 160) {
  if (typeof sql !== 'string') return '(non-string sql)';
  const normalized = sql
    // String literals first: this also removes any digits hiding inside them.
    .replace(/'(?:[^']|'')*'/g, "'?'")
    // Bare numeric literals. The word boundary keeps identifiers like `addr2` / `sqlite3` intact.
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
}

/**
 * A memoizing `sqlShape`. The normalization runs three regexes over the statement, which measured at
 * ~700ns — irrelevant per query, but this hook runs on EVERY query and is hottest exactly when the app
 * is already in trouble (a runaway loop can issue tens of thousands per second). Drizzle reuses a
 * small, fixed set of prepared statements, so a plain string-keyed cache hits essentially always and
 * drops the per-query cost to a map lookup.
 *
 * The cache is bounded and clears wholesale when it fills: dynamically generated SQL would otherwise
 * grow it without limit, and for a diagnostic the occasional recompute is free next to that risk.
 *
 * @param {{ maxEntries?: number, maxLen?: number }} [opts]
 * @returns {(sql: string) => string}
 */
function createSqlShaper({ maxEntries = 512, maxLen = 160 } = {}) {
  const cache = new Map();
  return function shape(sql) {
    if (typeof sql !== 'string') return sqlShape(sql, maxLen);
    const hit = cache.get(sql);
    if (hit !== undefined) return hit;
    const shaped = sqlShape(sql, maxLen);
    if (cache.size >= maxEntries) cache.clear();
    cache.set(sql, shaped);
    return shaped;
  };
}

/**
 * Classify a statement as `{ verb, table }`. The table matters because the duplicate-creation bug is
 * literally "the rate of `INSERT INTO people` never came down" — a signal you can read at a glance.
 *
 * @param {string} sql
 * @returns {{ verb: string, table: string }}
 */
function sqlOp(sql) {
  if (typeof sql !== 'string') return { verb: 'other', table: '' };
  const trimmed = sql.trim();
  const verbMatch = /^([a-z]+)/i.exec(trimmed);
  const verb = verbMatch ? verbMatch[1].toLowerCase() : 'other';
  let table = '';
  let m = null;
  if (verb === 'insert' || verb === 'replace') m = /\binto\s+["'`[]?([a-z_][a-z0-9_]*)/i.exec(trimmed);
  else if (verb === 'update') m = /^update\s+(?:or\s+\w+\s+)?["'`[]?([a-z_][a-z0-9_]*)/i.exec(trimmed);
  else if (verb === 'delete' || verb === 'select') m = /\bfrom\s+["'`[]?([a-z_][a-z0-9_]*)/i.exec(trimmed);
  else if (verb === 'create' || verb === 'drop' || verb === 'alter') {
    m = /^\w+\s+(?:table|index|unique\s+index)\s+(?:if\s+not\s+exists\s+)?["'`[]?([a-z_][a-z0-9_]*)/i.exec(
      trimmed,
    );
  }
  if (m) table = m[1].toLowerCase();
  return { verb, table };
}

/**
 * Parse one `[self-update]` poll log line into a structured counter.
 *
 * These are the lines lib/selfUpdatePoll.js already emits through its injected `log` seam; main.js
 * hands it a diagnostics-aware logger so the desktop can count passes and per-pass creates WITHOUT
 * editing the poll. Only counts are extracted — never a contact key, name or handle.
 *
 * @param {string} line
 * @returns {null | { kind: 'contacts', created: number, edited: number, applied: number }
 *   | { kind: 'photos', applied: number }
 *   | { kind: 'seed', seeded: number }
 *   | { kind: 'interactions', source: string, applied: number }
 *   | { kind: 'suppressed', skipped: number }
 *   | { kind: 'error', source: string }}
 */
function parseSelfUpdateLine(line) {
  if (typeof line !== 'string' || !line.includes('[self-update]')) return null;

  let m = /contacts:\s*\+(\d+)\s*new\s*\/\s*~(\d+)\s*edited\s*\((\d+)\s*applied/i.exec(line);
  if (m) return { kind: 'contacts', created: Number(m[1]), edited: Number(m[2]), applied: Number(m[3]) };

  m = /contacts:\s*\+(\d+)\s*photo update/i.exec(line);
  if (m) return { kind: 'photos', applied: Number(m[1]) };

  m = /contacts:\s*seeded\s+(\d+)\s*fingerprint/i.exec(line);
  if (m) return { kind: 'seed', seeded: Number(m[1]) };

  m = /contacts:\s*(\d+)\s*skipped/i.exec(line);
  if (m) return { kind: 'suppressed', skipped: Number(m[1]) };

  m = /\[self-update\]\s*([a-z0-9_-]+):\s*\+(\d+)\s*interaction/i.exec(line);
  if (m) return { kind: 'interactions', source: m[1], applied: Number(m[2]) };

  m = /\[self-update\]\s*([a-z0-9_-]+):[^]*\bfailed\b/i.exec(line);
  if (m) return { kind: 'error', source: m[1] };

  return null;
}

/**
 * Parse the app bundle's runaway version-bump warning out of an app-view console message.
 *
 * dunbar-app/src/data/store.ts already detects a write → bumpVersion → re-render → write feedback loop
 * and `console.warn`s it with the offending call stack. Main already forwards every guest console
 * message, so recognizing that line here ABSORBS the app's ad-hoc detector into the recorded session
 * — no app change, no web rebuild — and turns a line that used to scroll past in a terminal into a
 * durable, timestamped breach record.
 *
 * @param {string} message
 * @returns {null | { bumps: number, stack: string }}
 */
function parseStoreBumpMessage(message) {
  if (typeof message !== 'string' || !message.includes('Runaway version bumps')) return null;
  const m = /Runaway version bumps:\s*(\d+)/i.exec(message);
  if (!m) return null;
  const stackAt = message.indexOf('Offending call stack:');
  const stack = stackAt >= 0 ? message.slice(stackAt + 'Offending call stack:'.length).trim() : '';
  return { bumps: Number(m[1]), stack: redactStack(stack) };
}

/**
 * Trim a captured stack to something loggable: drop blank frames, cap the frame count, and cap each
 * frame's length. Stacks here come from our own bundle (http://127.0.0.1:<port>/_expo/... frames) and
 * from Node, so they carry code locations, not user data — but they are unbounded, and an unbounded
 * string in a rotating log is how a diagnostics feature becomes a disk-space bug.
 *
 * @param {string} stack
 * @param {number} [maxFrames]
 * @returns {string}
 */
function redactStack(stack, maxFrames = 12) {
  if (typeof stack !== 'string' || stack.trim() === '') return '';
  const frames = stack
    .split('\n')
    .map((f) => f.trim())
    .filter(Boolean)
    .slice(0, maxFrames)
    .map((f) => safeKey(f, 240));
  return frames.join('\n');
}

module.exports = {
  safeKey,
  sqlShape,
  createSqlShaper,
  sqlOp,
  parseSelfUpdateLine,
  parseStoreBumpMessage,
  redactStack,
};
