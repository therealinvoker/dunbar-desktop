'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// THE SAFETY NET for crash/error reports sent off this Mac — the DESKTOP mirror of
// dunbar-app's `src/lib/diagnostics/scrub.ts`.
//
// WHY a mirror rather than a shared module: the desktop is plain Node and can't
// import the phone's TS, exactly as `lib/deviceLocalSettings.js` mirrors the app's
// `src/data/device-local-settings.ts` and `snapshotDigest` mirrors its
// `snapshotDigest`. THE RULES MUST STAY IDENTICAL. Both suites assert the same
// behaviour on the same fixtures (`test/errorReportScrub.test.js` here,
// `src/lib/diagnostics/scrub.test.ts` there), so a rule that drifts on one side
// fails that side's suite immediately.
//
// NOTE THE OTHER `diagnostics`: `lib/diagnostics/` in this repo is the OPT-IN local
// performance profiler (`DUNBAR_PROFILE=1`), which writes to disk and never
// transmits. This module is the separate thing that DOES transmit, so it lives
// apart and carries its own, stricter rules. `lib/diagnostics/redact.js` states the
// same hard rule for the same reason.
//
// HARD RULE: a report carries SHAPES, TYPES, COUNTS, CODE LOCATIONS and TIMINGS —
// never data. A Dunbar DB is a person's entire social graph, and this app's own
// Assistant panel promises the user that message and email text never leaves the
// computer, so a report naming a real person would break the product's central
// claim to catch a bug.
// ─────────────────────────────────────────────────────────────────────────────

/** Hard cap on any single scrubbed string. Bounds both payload size and blast radius. */
const MAX_TEXT_LENGTH = 512;

/** Hard cap on a scrubbed URL, which can carry long signed tokens. */
const MAX_URL_LENGTH = 256;

/** Upper bound on vocabulary entries, so a large address book can't stall a report. */
const MAX_VOCABULARY = 2000;

/**
 * Technical vocabulary allowed to stay capitalized mid-sentence. See the app-side
 * mirror for the full rationale: the blanket rule rewrites every mid-sentence
 * capitalized word as `[name]` because that is the only reliable way to catch a
 * bare interpolated first name, and this list buys back the words that actually
 * help diagnose a report. Keep ordinary given names and surnames OUT of it.
 */
const TECHNICAL_WORDS = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError',
  'URIError', 'AbortError', 'AggregateError', 'Object', 'Array', 'String', 'Number',
  'Boolean', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'Math', 'JSON',
  'NaN', 'Infinity', 'Function', 'Symbol', 'BigInt', 'RegExp', 'Proxy', 'Reflect',
  'Buffer', 'Blob', 'File', 'FormData', 'Headers', 'Request', 'Response', 'URL',
  'URLSearchParams', 'AbortSignal', 'AbortController', 'TextEncoder', 'TextDecoder',
  'HTTP', 'HTTPS', 'TCP', 'UDP', 'DNS', 'TLS', 'SSL', 'API', 'URI', 'UUID', 'SQL',
  'SQLite', 'WAL', 'CORS', 'CSS', 'HTML', 'DOM', 'XHR', 'IPC', 'LAN', 'QR', 'OTA',
  'PII', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'OK',
  'iOS', 'macOS', 'Android', 'Apple', 'Darwin', 'Node', 'React', 'Native', 'Expo',
  'Metro', 'Hermes', 'JavaScriptCore', 'Electron', 'Chromium', 'Sentry', 'PostHog',
  'Cloudflare', 'Worker', 'Workers', 'Drizzle', 'Reanimated', 'Dunbar',
  'Google', 'Calendar', 'Contacts', 'Messages', 'Mail', 'WhatsApp', 'Instagram',
  'Facebook', 'LinkedIn', 'Microsoft', 'Outlook', 'iMessage', 'FaceTime', 'Maps',
  'Intelligence', 'Foundation', 'Models', 'MLX', 'Keychain', 'Bonjour', 'Wi',
  'Cannot', 'Could', 'Failed', 'Unable', 'Missing', 'Invalid', 'Unexpected',
  'Unknown', 'Network', 'Timeout', 'Timed', 'Aborted', 'Refused', 'Denied',
  'Permission', 'Not', 'No', 'None', 'The', 'This', 'That', 'It', 'A', 'An',
]);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE =
  /(?:\+\d[\d\s().-]{6,}\d)|(?:\(\d{3}\)\s?\d{3}[\s.-]?\d{4})|(?:\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b)|(?:\b\d{7,15}\b)/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_RE = /\b[0-9a-f]{16,}\b/gi;
const TOKEN_RE = /\b[A-Za-z0-9_-]{24,}\b/g;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)'"<>]+/gi;
const DATA_URI_RE = /\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9-]+)*,[^\s)'"<>]*/gi;
const QUOTED_RE = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
const IDENTIFIER_QUOTED_RE = /^[a-z_$@][A-Za-z0-9_$.:/-]{0,63}$/;

/**
 * Home-directory prefixes whose next segment is the account holder's real name.
 * This matters far more on the desktop than on the phone: every main-process stack
 * frame in a dev run is rooted at `/Users/<realname>/`, and a packaged app's paths
 * and log locations are too.
 */
const HOME_DIR_RES = [
  { re: /(\/Users\/)[^/\s'"`)]+/g, replacement: '$1[user]' },
  { re: /(\/home\/)[^/\s'"`)]+/g, replacement: '$1[user]' },
  { re: /(\/var\/mobile\/Users\/)[^/\s'"`)]+/g, replacement: '$1[user]' },
  { re: /([A-Za-z]:\\Users\\)[^\\\s'"`)]+/g, replacement: '$1[user]' },
];

const NAME_PREPOSITIONS =
  'for|of|from|to|with|by|about|on|at|as|named|called|person|contact|friend';
const PREPOSITION_NAME_RE = new RegExp(
  `\\b(${NAME_PREPOSITIONS})\\s+([A-Z][\\w'’-]*(?:\\s+[A-Z][\\w'’-]*)*)`,
  'g',
);
const CAPITALIZED_RUN_RE = /\b[A-Z][\w'’-]*(?:\s+[A-Z][\w'’-]*)+\b/g;
const CAPITALIZED_WORD_RE = /\b[A-Z][A-Za-z'’-]*\b/g;

/** See the app-side mirror: `^at ` or a trailing `:line:col` — a bare `@` is NOT enough. */
const FRAME_LINE_RE = /^at\s|:\d+:\d+\)?$/;

/** Exact strings to destroy on sight, primed from the local database. */
let vocabulary = [];

/**
 * Register literal strings that must never appear in a report — in practice the
 * person names read out of the local database. Matched case-insensitively as whole
 * words; entries shorter than 3 characters are dropped and the list is capped.
 * Each call REPLACES the previous vocabulary.
 *
 * @param {readonly string[]} values
 */
function setRedactionVocabulary(values) {
  const seen = new Set();
  if (Array.isArray(values)) {
    for (const raw of values) {
      if (typeof raw !== 'string') continue;
      for (const part of raw.split(/[\s,]+/)) {
        const token = part.trim();
        if (token.length < 3) continue;
        seen.add(token.toLowerCase());
        if (seen.size >= MAX_VOCABULARY) break;
      }
      if (seen.size >= MAX_VOCABULARY) break;
    }
  }
  vocabulary = [...seen].sort((a, b) => b.length - a.length);
}

/** Drop the vocabulary, leaving the mechanical rules in place. */
function clearRedactionVocabulary() {
  vocabulary = [];
}

/** Current vocabulary size, so a test can assert the cap without reaching inside. */
function redactionVocabularySize() {
  return vocabulary.length;
}

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyVocabulary(text) {
  if (vocabulary.length === 0) return text;
  let out = text;
  for (const entry of vocabulary) {
    if (out.length === 0) break;
    if (!out.toLowerCase().includes(entry)) continue;
    out = out.replace(new RegExp(`\\b${escapeRegExp(entry)}\\b`, 'gi'), '[name]');
  }
  return out;
}

/** Whether a URL path segment looks like an identifier rather than a route word. */
function looksLikeId(segment) {
  if (segment === '') return false;
  if (/^\d+$/.test(segment)) return true;
  if (/^[0-9a-f]{8,}$/i.test(segment)) return true;
  if (segment.length >= 16) return true;
  if (segment.length >= 8 && /\d/.test(segment) && /[a-z]/i.test(segment)) return true;
  if (segment.includes('@') || segment.includes('%40')) return true;
  return false;
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function scrubPathish(text) {
  let out = text;
  for (const { re, replacement } of HOME_DIR_RES) out = out.replace(re, replacement);
  return out;
}

/**
 * Rewrite a URL to its SHAPE: scheme, host, id-free path. Query string and fragment
 * are dropped WHOLESALE — that is where capability tokens and invite tokens live,
 * including the relay URLs that embed a circle id
 * (`/api/circle/<id>/members`). Hosts are kept: "which host failed" is often the
 * whole finding, and a host is not user data.
 *
 * @param {string} raw
 * @returns {string}
 */
function scrubUrl(raw) {
  const full = String(raw == null ? '' : raw);
  if (full === '') return '';
  // Preserve a trailing `:line:col` (a stack frame's position) across the
  // query-string rule; it is what a source map is matched against.
  const positioned = /^(.*?)(:\d+:\d+)$/.exec(full);
  if (positioned) return `${scrubUrl(positioned[1])}${positioned[2]}`;
  const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(full);
  if (!schemeMatch) return truncate(scrubPathish(full), MAX_URL_LENGTH);
  const scheme = schemeMatch[1];
  const rest = full.slice(scheme.length);
  const stop = rest.search(/[?#]/);
  const beforeQuery = stop === -1 ? rest : rest.slice(0, stop);
  const hadQuery = stop !== -1;
  const slash = beforeQuery.indexOf('/');
  const authority = slash === -1 ? beforeQuery : beforeQuery.slice(0, slash);
  const path = slash === -1 ? '' : beforeQuery.slice(slash);
  const at = authority.lastIndexOf('@');
  const host = at === -1 ? authority : authority.slice(at + 1);
  const scrubbedPath = path
    .split('/')
    .map((segment) => (looksLikeId(segment) ? '[id]' : segment))
    .join('/');
  return truncate(`${scheme}${host}${scrubbedPath}${hadQuery ? '?[redacted]' : ''}`, MAX_URL_LENGTH);
}

function scrubCapitalizedWord(word, sentenceInitial) {
  if (TECHNICAL_WORDS.has(word)) return word;
  if (word.length >= 2 && word === word.toUpperCase()) return word;
  if (sentenceInitial) return word;
  return '[name]';
}

function scrubCapitalization(text) {
  let out = text.replace(CAPITALIZED_RUN_RE, (run) => {
    const words = run.split(/\s+/);
    if (words.every((w) => TECHNICAL_WORDS.has(w) || w === w.toUpperCase())) return run;
    return '[name]';
  });
  out = out.replace(PREPOSITION_NAME_RE, (_m, prep) => `${prep} [name]`);
  out = out.replace(CAPITALIZED_WORD_RE, (word, offset, whole) => {
    const before = whole.slice(0, offset).replace(/[\s([{<"'`]*$/, '');
    const sentenceInitial = before === '' || /[.:!?;→|]$/.test(before);
    return scrubCapitalizedWord(word, sentenceInitial);
  });
  return out;
}

/**
 * Scrub one free-form string. The rule ORDER is load-bearing — see the app-side
 * mirror's comment for why each step must run where it does.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function scrubText(raw) {
  if (raw == null) return '';
  let out = typeof raw === 'string' ? raw : String(raw);
  if (out === '') return '';
  out = out.replace(DATA_URI_RE, '[data-uri]');
  out = out.replace(URL_RE, (url) => scrubUrl(url));
  out = scrubPathish(out);
  out = out.replace(EMAIL_RE, '[email]');
  out = out.replace(UUID_RE, '[id]');
  out = out.replace(HEX_RE, '[id]');
  out = out.replace(TOKEN_RE, '[token]');
  out = out.replace(PHONE_RE, '[phone]');
  out = out.replace(/\b\d{5,}\b/g, '[num]');
  out = out.replace(QUOTED_RE, (match, quote, inner) =>
    IDENTIFIER_QUOTED_RE.test(inner) ? match : `${quote}[redacted]${quote}`,
  );
  out = applyVocabulary(out);
  out = scrubCapitalization(out);
  return truncate(out, MAX_TEXT_LENGTH);
}

/**
 * Scrub a stack-frame location (a file path or bundle URL). No capitalization or
 * quoting rules run here: `mailTouchpoints.js` is a filename, not a person.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function scrubFrameLocation(raw) {
  if (raw == null) return '';
  const text = typeof raw === 'string' ? raw : String(raw);
  if (text === '') return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return scrubUrl(text);
  return truncate(scrubPathish(text).replace(EMAIL_RE, '[email]'), MAX_URL_LENGTH);
}

/**
 * Scrub a multi-line stack into FRAMES ONLY, capped. Non-frame lines are DROPPED
 * rather than scrubbed: `error.stack` starts with `Error: <message>`, so keeping
 * that line would smuggle an unscrubbed copy of the message past `scrubText`
 * through a field whose rules are deliberately looser.
 *
 * @param {unknown} raw
 * @param {number} [maxFrames]
 * @returns {string}
 */
function scrubStack(raw, maxFrames = 24) {
  if (raw == null) return '';
  const text = typeof raw === 'string' ? raw : String(raw);
  if (text.trim() === '') return '';
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && FRAME_LINE_RE.test(line))
    .slice(0, maxFrames)
    .map((line) => {
      const withLocations = line.replace(URL_RE, (url) => scrubUrl(url));
      return truncate(scrubPathish(withLocations).replace(EMAIL_RE, '[email]'), 240);
    })
    .join('\n');
}

/**
 * Scrub an arbitrary value. Objects are NEVER walked — a thrown API response or a
 * person record would serialize its whole contents — so only the SHAPE is reported.
 *
 * @param {unknown} value
 * @returns {string}
 */
function scrubValue(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const type = typeof value;
  if (type === 'string') return scrubText(value);
  if (type === 'number' || type === 'boolean' || type === 'bigint') return scrubText(String(value));
  if (type === 'symbol') return '(symbol)';
  if (type === 'function') return '(function)';
  if (Array.isArray(value)) return `(array length=${value.length})`;
  const name = value.constructor && value.constructor.name;
  const keys = Object.keys(value).length;
  return `(${typeof name === 'string' && name !== '' ? name : 'object'} keys=${keys})`;
}

module.exports = {
  scrubText,
  scrubUrl,
  scrubFrameLocation,
  scrubStack,
  scrubValue,
  setRedactionVocabulary,
  clearRedactionVocabulary,
  redactionVocabularySize,
};
