'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// Crash/error reporting for the Electron MAIN process. Reports go to Sentry.
//
// SCOPE: main only. The renderer chrome (`renderer/*.js`) and the embedded Expo Web
// export of dunbar-app run in browser contexts; the app view reports through
// dunbar-app's own `src/lib/diagnostics`, which is the SAME code on iOS and here.
// This module covers what that cannot see: the Node half — sync, the LAN server,
// Contacts/Mail readers, the Assistant job runner, and the two global handlers in
// main.js that until now only wrote to a local console.
//
// ── WHY THERE IS NO `@sentry/electron` HERE ─────────────────────────────────
// This module speaks Sentry's documented envelope HTTP API directly. Three reasons,
// all specific to this app:
//
//   1. NO NEW DEPENDENCY IN A NATIVELY-REBUILT APP. This package pins
//      `better-sqlite3` to the Electron ABI via `npm run rebuild`, and adding a
//      dependency means an install that can silently leave that ABI mismatched —
//      the failure mode is `npm start` not booting. Zero dependencies, zero risk.
//   2. PRIVACY BY CONSTRUCTION. `@sentry/electron`'s value is automatic capture:
//      console breadcrumbs, `net`/XHR breadcrumbs, renderer crash dumps, `extra`
//      context. On this product that is precisely the liability — a console
//      breadcrumb here would carry contact names and relay URLs, and a Crashpad
//      minidump carries process memory, which on this app IS the social graph.
//      Building the payload by hand means the promise is enforced by what the code
//      CAN send, not by configuration that must be re-audited on every upgrade.
//   3. ONE SET OF RULES. The scrubber and the consent semantics are already
//      mirrored from the app; a second SDK with its own defaults would be a second
//      thing to keep in step.
//
// WHAT THIS COSTS, on the record: no NATIVE crash capture (a main-process hard
// crash, a renderer/GPU Crashpad crash, or an OOM kill leaves no report — the
// process is gone before JS runs). JS exceptions and unhandled rejections are
// captured. See `docs/error-reporting.md` ("Deferred") for the upgrade path if native
// crashes turn out to matter. NOT `docs/diagnostics.md` — that one is the unrelated
// local profiler.
//
// ── THE FOUR GATES ─────────────────────────────────────────────────────────
// Nothing leaves this Mac unless ALL hold: a DSN is configured; the user has not
// opted out (the SYNCED `diagnostics_opt_out` setting, on by default, toggled in
// Settings ▸ Privacy ▸ Diagnostics on either device); the payload is assembled by
// the allowlist below; and every free-form string went through ./scrub.js.
// ─────────────────────────────────────────────────────────────────────────────

const {
  scrubStack,
  scrubText,
  scrubValue,
  scrubFrameLocation,
  setRedactionVocabulary,
} = require('./scrub');

/**
 * Stored setting key backing the Diagnostics toggle. Records the OPT-OUT, so an
 * absent row means ON — which is what "on by default" has to mean for an existing
 * install. MUST match dunbar-app's `DIAGNOSTICS_OPT_OUT_SETTING`; the row lives in
 * the synced `settings` table (deliberately NOT in `deviceLocalSettings.js`, because
 * a privacy preference is a decision about the person, not about one device).
 */
const DIAGNOSTICS_OPT_OUT_SETTING = 'diagnostics_opt_out';

/** Stored value that means "the user turned diagnostics off". */
const OPTED_OUT = '1';

/** Network budget for one report. Diagnostics must never hold up real work. */
const SEND_TIMEOUT_MS = 8000;

/**
 * Cap on reports per app run. A runaway loop in a poll can throw thousands of times;
 * without a cap the reporter becomes the outage. The first handful of reports carry
 * essentially all the information anyway.
 */
const MAX_EVENTS_PER_RUN = 20;

/** Diagnostics are ON unless the stored opt-out flag is explicitly '1'. Pure. */
function isDiagnosticsOn(storedRaw) {
  return storedRaw !== OPTED_OUT;
}

/**
 * Parse a Sentry DSN (`https://<publicKey>@<host>/<projectId>`) into its ingest
 * endpoint. Total: returns null for anything malformed rather than throwing, because
 * every caller is an error path and must not add a second failure to the first.
 *
 * @param {string} dsn
 * @returns {null | { envelopeUrl: string, publicKey: string, projectId: string }}
 */
function parseDsn(dsn) {
  if (typeof dsn !== 'string' || dsn.trim() === '') return null;
  const match = /^(https?):\/\/([^:@/]+)(?::[^@/]*)?@([^/]+)\/(.+)$/.exec(dsn.trim());
  if (!match) return null;
  const [, scheme, publicKey, host, path] = match;
  const segments = path.split('/').filter(Boolean);
  const projectId = segments.pop();
  if (!projectId || !/^\d+$/.test(projectId)) return null;
  const prefix = segments.length > 0 ? `/${segments.join('/')}` : '';
  return { envelopeUrl: `${scheme}://${host}${prefix}/api/${projectId}/envelope/`, publicKey, projectId };
}

const V8_FRAME_RE = /^at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/;

/** Whether a frame is Dunbar's own code rather than a dependency or Electron itself. */
function isInApp(filename) {
  if (filename === '') return false;
  if (filename.includes('/node_modules/')) return false;
  if (filename.startsWith('node:') || filename.includes('electron/js2c')) return false;
  return true;
}

/**
 * Parse a scrubbed stack into structured frames, oldest first (Sentry's order).
 * Structure is what lets Sentry group reports and point at a line.
 *
 * @param {string} stack
 * @returns {{ filename: string, function?: string, lineno?: number, colno?: number, in_app: boolean }[]}
 */
function parseFrames(stack) {
  if (typeof stack !== 'string' || stack.trim() === '') return [];
  const frames = [];
  for (const raw of stack.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const match = V8_FRAME_RE.exec(line);
    if (!match) {
      frames.push({ filename: scrubFrameLocation(line), in_app: false });
      continue;
    }
    const fn = (match[1] || '').trim();
    const filename = scrubFrameLocation(match[2]);
    const frame = { filename, lineno: Number(match[3]), colno: Number(match[4]), in_app: isInApp(filename) };
    if (fn !== '') frame.function = fn;
    frames.push(frame);
  }
  return frames.reverse();
}

/** 32 lowercase hex characters, as Sentry's `event_id` requires. */
function randomEventId() {
  let out = '';
  for (let i = 0; i < 32; i += 1) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

/** The exception type + scrubbed message for any thrown value. */
function describeThrown(error) {
  if (error instanceof Error) {
    return {
      type: typeof error.name === 'string' && error.name !== '' ? error.name : 'Error',
      value: scrubText(error.message),
      stack: scrubStack(error.stack),
    };
  }
  return { type: 'NonError', value: scrubValue(error), stack: '' };
}

/**
 * THE ALLOWLIST. Every field a report can contain is written out here.
 *
 * DELIBERATELY ABSENT, and must stay absent: breadcrumbs of any kind, `request`,
 * `extra`, `modules`, `user.email`/`username`/`ip_address`, and `server_name` — a
 * Mac's hostname is very often the owner's real name ("Jane's MacBook Pro"), which
 * makes it the single most likely accidental identifier on this surface.
 *
 * @returns {Record<string, unknown>}
 */
function buildEvent(input) {
  const { type, value, stack } = describeThrown(input.error);
  const frames = parseFrames(stack);
  const now = typeof input.now === 'number' ? input.now : Date.now();
  return {
    event_id: input.eventId || randomEventId(),
    timestamp: now / 1000,
    platform: 'node',
    level: input.level || 'error',
    logger: 'dunbar-desktop',
    release: `dunbar-desktop@${input.appVersion || '0.0.0'}`,
    environment: input.isPackaged ? 'production' : 'development',
    user: { id: input.installId || 'unknown', ip_address: null },
    tags: {
      surface: 'desktop-main',
      platform: 'darwin',
      handled: input.handled ? 'yes' : 'no',
      origin: String(input.origin || 'manual'),
      app_version: input.appVersion || 'unknown',
      electron: input.electronVersion || 'unknown',
      packaged: input.isPackaged ? 'yes' : 'no',
    },
    contexts: {
      app: { app_version: input.appVersion || 'unknown' },
      // Platform name + the macOS RELEASE version ('15.6'), which is what makes "only breaks on 26"
      // answerable and is what the public privacy page tells users a report contains. Still no
      // hostname, no machine model, and no full build string — a release version is shared by
      // millions of Macs, whereas the build/serial narrows towards one.
      os: { name: 'macOS', ...(input.osVersion ? { version: String(input.osVersion) } : {}) },
      runtime: { name: 'electron', version: input.electronVersion || 'unknown' },
    },
    exception: {
      values: [
        {
          type,
          value,
          mechanism: { type: String(input.origin || 'manual'), handled: Boolean(input.handled) },
          ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
        },
      ],
    },
  };
}

/**
 * Serialize an event into a Sentry ENVELOPE (header line, item header, payload).
 *
 * @param {Record<string, unknown>} event
 * @param {string} sentAt ISO timestamp
 * @returns {string}
 */
function buildEnvelope(event, sentAt) {
  const header = JSON.stringify({ event_id: event.event_id, sent_at: sentAt });
  const itemHeader = JSON.stringify({ type: 'event', content_type: 'application/json' });
  return `${header}\n${itemHeader}\n${JSON.stringify(event)}\n`;
}

/** Keys that must never appear at the top level. Exported so the suite can pin them. */
const FORBIDDEN_EVENT_KEYS = ['breadcrumbs', 'request', 'server_name', 'extra', 'modules', 'threads'];

/**
 * Build a reporter over injected seams, so the whole thing is unit-testable without
 * Electron, without a database and without a network.
 *
 * @param {{
 *   dsn?: string,
 *   getSetting?: (key: string) => string | undefined,
 *   fetchImpl?: typeof fetch,
 *   appVersion?: string,
 *   electronVersion?: string,
 *   osVersion?: string,
 *   isPackaged?: boolean,
 *   installId?: string | null | (() => string | null | undefined),
 *   getRedactionNames?: () => readonly string[],
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} deps
 */
function createErrorReporter(deps = {}) {
  const parsed = parseDsn(deps.dsn || '');
  const getSetting = typeof deps.getSetting === 'function' ? deps.getSetting : () => undefined;
  const fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  let sent = 0;
  const seen = new Set();

  /**
   * The anonymous install id. Resolved LAZILY (the caller may pass a function)
   * because the value lives in the database, which is not open when this reporter is
   * constructed — and because it is the SAME `anon_id` row the app already mints for
   * PostHog, so a report and a product event describe one install without a second
   * identifier being invented for this feature. Never an account or an email.
   */
  function resolveInstallId() {
    try {
      const raw = typeof deps.installId === 'function' ? deps.installId() : deps.installId;
      return typeof raw === 'string' && raw !== '' ? raw : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether transmission is permitted RIGHT NOW.
   *
   * The consent row is read on EVERY report rather than cached at boot, and that is
   * the point: the toggle lives in the app view (or on the phone, arriving by sync),
   * so main is never told it changed. Reading per report is what makes switching it
   * off actually stop transmission here instead of at the next relaunch. It is a
   * single indexed read against an already-open in-memory database on a path that
   * only runs when something has already gone wrong.
   */
  function isEnabled() {
    if (!parsed) return false;
    try {
      return isDiagnosticsOn(getSetting(DIAGNOSTICS_OPT_OUT_SETTING));
    } catch {
      // Database not up, or a read hiccup. Fail CLOSED: the safe answer to
      // "may I transmit?" while the user's choice is unknown is no.
      return false;
    }
  }

  let vocabularyPrimed = false;

  /**
   * Hand the scrubber the person names in THIS database, once, on the first report.
   *
   * This is the scrubber's strongest rule because it does not guess — it deletes the
   * actual names by exact match, however they were interpolated. It is primed lazily
   * rather than at boot for two reasons: the database is not open when this reporter
   * is constructed, and an app run with no errors should never pay for it at all.
   *
   * The names are used ONLY to recognize and delete themselves from outgoing strings;
   * nothing here transmits them. Best-effort — a failure leaves the mechanical rules
   * in place, which is the design.
   */
  function primeVocabularyOnce() {
    if (vocabularyPrimed) return;
    vocabularyPrimed = true;
    if (typeof deps.getRedactionNames !== 'function') return;
    try {
      const names = deps.getRedactionNames();
      if (Array.isArray(names)) setRedactionVocabulary(names);
    } catch {
      // Mechanical rules only.
    }
  }

  /** A cheap identity for an error, so one repeating fault reports once per run. */
  function fingerprint(error, origin) {
    const name = error instanceof Error ? error.name : typeof error;
    const message = error instanceof Error ? String(error.message || '') : '';
    return `${origin}|${name}|${message.slice(0, 120)}`;
  }

  /**
   * Send one report. Fire-and-forget and TOTAL: every failure path is swallowed. A
   * reporter that can throw — especially one wired into `uncaughtException` — is a
   * bug generator, not a bug finder.
   *
   * @param {unknown} error
   * @param {{ origin?: string, level?: string, handled?: boolean }} [options]
   */
  function report(error, options = {}) {
    try {
      if (!isEnabled() || !fetchImpl) return;
      if (sent >= MAX_EVENTS_PER_RUN) return;
      const origin = options.origin || 'manual';
      const key = fingerprint(error, origin);
      if (seen.has(key)) return;
      seen.add(key);
      sent += 1;
      primeVocabularyOnce();

      const event = buildEvent({
        error,
        origin,
        level: options.level || 'error',
        handled: options.handled !== false,
        appVersion: deps.appVersion,
        electronVersion: deps.electronVersion,
        osVersion: deps.osVersion,
        isPackaged: Boolean(deps.isPackaged),
        installId: resolveInstallId(),
        now: now(),
      });
      const body = buildEnvelope(event, new Date(now()).toISOString());
      const url = `${parsed.envelopeUrl}?sentry_key=${encodeURIComponent(parsed.publicKey)}&sentry_version=7`;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), SEND_TIMEOUT_MS) : null;
      Promise.resolve(
        fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-sentry-envelope' },
          body,
          ...(controller ? { signal: controller.signal } : {}),
        }),
      )
        .then(() => {
          log(`[diagnostics] reported ${event.event_id} (${origin})`);
        })
        .catch(() => {
          // Offline, rate-limited, or the project was deleted — all expected.
        })
        .finally(() => {
          if (timer) clearTimeout(timer);
        });
    } catch {
      // Never let the reporter become the failure.
    }
  }

  return { report, isEnabled, isConfigured: () => parsed !== null };
}

module.exports = {
  DIAGNOSTICS_OPT_OUT_SETTING,
  FORBIDDEN_EVENT_KEYS,
  MAX_EVENTS_PER_RUN,
  buildEnvelope,
  buildEvent,
  createErrorReporter,
  isDiagnosticsOn,
  parseDsn,
  parseFrames,
  randomEventId,
};
