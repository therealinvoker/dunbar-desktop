'use strict';

// Thin Node wrapper around the native `contacts-writer` Swift helper (native/contacts-writer) — the
// desktop's ONLY path to WRITE the macOS Contacts address book (Phase B step 1).
//
// WHY a native helper (not a direct SQLite write, not node-mac-contacts):
//   * The existing reader (dunbar-helper/src/contacts.js) opens AddressBook's SQLite file read-only;
//     writing that file directly is unsupported and corrupts the store. Writes MUST go through Apple's
//     Contacts.framework (CNContactStore + CNSaveRequest).
//   * `node-mac-contacts` wraps the framework, but its `updateContact()` REPLACES the whole
//     phoneNumbers/emailAddresses arrays and REQUIRES firstName — it cannot do the surgical,
//     per-labeled-value update this feature demands ("never replace the whole set"). So we use a small
//     signed Swift CLI (mirrors native/fm-helper) that we fully control, and which is trivially
//     mockable in tests (inject `spawnImpl`) without touching real Contacts in CI.
//
// Protocol: the helper prints exactly one JSON line to stdout (logs go to stderr) and exits 0.
//   auth-status     -> { status: 'authorized'|'denied'|'restricted'|'notDetermined' }
//   request-access  -> same shape, after showing the system prompt the first time
//   write   (stdin) -> { ok:true, updated:[...], contactId } | { ok:false, code, error }
//
// Everything is dependency-injectable (binaryPath + spawnImpl) so nothing here needs the real binary
// to be unit-tested — see test/contactsWrite.test.js.

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

// Electron's `app` is only present in the packaged/dev main process; requiring 'electron' from plain
// Node (e.g. `node --test`) yields the binary path string (no `.isPackaged`), so this degrades to the
// dev binary path without throwing (same trick as lib/fmHelper.js).
let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch {
  electronApp = null;
}

// Dev: the SwiftPM release product. `.build/release` is a stable symlink SwiftPM maintains to the
// arch-specific release dir, so this path is correct regardless of host architecture.
const DEV_BINARY = path.join(__dirname, '..', 'native', 'contacts-writer', '.build', 'release', 'contacts-writer');

// A write is a fast local Contacts.framework call; keep a generous ceiling so a first call that also
// triggers a TCC decision still resolves rather than hanging the IPC forever.
const WRITE_TIMEOUT_MS = 15000;
// request-access can block on the user answering the system prompt — give it much longer.
const ACCESS_TIMEOUT_MS = 120000;

/** True when running inside a packaged Electron app (binary lives in Contents/Resources). */
function isPackaged() {
  return Boolean(electronApp && electronApp.isPackaged);
}

/** Packaged binary location: Contents/Resources/contacts-writer/contacts-writer (see electron-builder.cjs). */
function prodBinary() {
  const base = process.resourcesPath || '';
  return path.join(base, 'contacts-writer', 'contacts-writer');
}

/**
 * Child environment for the helper. In DEV (not packaged) we set `DUNBAR_CW_DISCLAIM=1` so the helper
 * re-execs disclaiming its TCC "responsibility" and becomes its OWN responsibility root (see
 * native/contacts-writer/Sources/contacts-writer/main.swift). Without this, macOS attributes the
 * Contacts request to whatever app launched `npm start` (the terminal/IDE that spawned Electron as a
 * child) — which usually lacks a Contacts usage string or is already denied — so `requestAccess`
 * returns `.denied` INSTANTLY with no prompt (CNErrorDomain 100). Disclaiming makes TCC attribute the
 * request to the helper's own stable, prompt-capable identity (bound NSContactsUsageDescription +
 * addressbook entitlement) so the prompt actually appears. MUST be applied to EVERY helper command
 * (auth-status / request-access / write) so they all evaluate the SAME identity's grant.
 *
 * PACKAGED builds deliberately do NOT set it: the helper then keeps inheriting Dunbar.app (a real,
 * LaunchServices-launched responsibility root with the usage string), which is the correct, already-
 * working path and keeps the grant under the app's name in System Settings.
 * @param {{ packaged?: boolean }} [o]
 */
function helperEnv({ packaged = isPackaged() } = {}) {
  const env = { ...process.env };
  if (!packaged) env.DUNBAR_CW_DISCLAIM = '1';
  return env;
}

/**
 * Resolve the `contacts-writer` path for the current context: the SwiftPM release product in dev, the
 * `extraResources`-embedded binary when packaged.
 * @param {{ packaged?: boolean }} [o]
 */
function resolveBinaryPath({ packaged = isPackaged() } = {}) {
  return packaged ? prodBinary() : DEV_BINARY;
}

/** Does the helper binary exist? Never throws. */
function binaryExists(binaryPath = resolveBinaryPath()) {
  try {
    return fs.existsSync(binaryPath);
  } catch {
    return false;
  }
}

/** The first non-empty, JSON-looking line of stdout (the helper prints logs to stderr, JSON to stdout). */
function firstJsonLine(stdout) {
  if (typeof stdout !== 'string') return null;
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('{')) return line;
  }
  return null;
}

/**
 * Spawn the helper with `args`, optionally feed `input` on stdin, collect stdout/stderr, enforce a
 * timeout, and resolve `{ code, stdout, stderr, timedOut }`. Rejects only on a spawn/`error` event.
 * Injecting `spawnImpl` keeps this unit-testable without the real binary.
 *
 * @param {string[]} args
 * @param {{ binaryPath?: string, input?: string, timeoutMs?: number, spawnImpl?: typeof spawn }} [o]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
function runHelper(args, { binaryPath = resolveBinaryPath(), input, timeoutMs, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(binaryPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env: helperEnv() });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, timeoutMs);
    }

    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, stdout, stderr, timedOut });
    });

    if (child.stdin) {
      try {
        if (input != null) child.stdin.write(input);
        child.stdin.end();
      } catch {
        /* ignore — the child may have exited already */
      }
    }
  });
}

/** Canonicalize any string into one of the four known auth statuses (else 'unknown'). */
function normalizeStatus(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return ['authorized', 'denied', 'restricted', 'notDetermined'].includes(s) ? s : 'unknown';
}

// ── Single-line mailing-address parser ─────────────────────────────────────────────────────────────
// Dunbar stores a mailing address as ONE composed line built by mobile's `formatDeviceAddress` (and
// the desktop helper's `formatPostalAddress`): "street, city, region postal, country" — empty parts
// dropped, and the region/postal segment is `[region, postalCode].filter(Boolean).join(' ')`. To write
// a `CNMutablePostalAddress` the Swift helper needs the STRUCTURED components back, so we invert that
// format here. This is a heuristic (not a geocoder); when a line can't be cleanly split we FALL BACK
// to putting the whole string in `street` (lossless — the full text is preserved on the card, just
// unlabeled — never wiping the other components blind).

/** Canadian (`A1A 1A1`) or US (`12345` / `12345-6789`) postal/ZIP code. Mirrors the app's POSTAL_RE. */
const POSTAL_RE = /\b([A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d|\d{5}(?:-\d{4})?)\b/;
/** A state/province ABBREVIATION token ("BC", "WA", "ON", "NSW"). */
const REGION_RE = /^[A-Za-z]{2,3}$/;
/** A small set of country names/aliases recognised so they aren't mistaken for a city/region. */
const COUNTRY_TOKENS = new Set([
  'canada', 'usa', 'us', 'u.s.a.', 'u.s.', 'united states', 'united states of america',
  'uk', 'u.k.', 'united kingdom', 'england', 'scotland', 'wales', 'australia', 'mexico',
  'france', 'germany', 'ireland',
]);

/**
 * PURE: split a trailing "region postal" segment (e.g. "BC V6B 1A1", "WA 98101", "98101", "BC") into
 * `{ region?, postalCode? }`, or null when the segment is a plain word (a city, not a region/postal).
 */
function splitRegionPostal(part) {
  const pm = part.match(POSTAL_RE);
  let postalCode;
  let rest = part;
  if (pm) {
    postalCode = pm[0].replace(/\s+/g, ' ').trim();
    rest = (part.slice(0, pm.index) + part.slice(pm.index + pm[0].length)).replace(/\s+/g, ' ').trim();
  }
  let region;
  if (rest && REGION_RE.test(rest)) region = rest;
  else if (rest && !postalCode) return null; // a non-region word with no postal → it's a city
  if (!region && !postalCode) return null;
  return { region, postalCode };
}

/**
 * PURE: invert the composed mailing-address line into `{ street?, city?, state?, postalCode?, country? }`
 * (only the components it can confidently extract are present). Empty input → `{}`. A line that can't be
 * cleanly split (single token, or leftover unclassifiable parts) → `{ street: <whole line> }` so no data
 * is lost. Exported + unit-tested (see test/contactsWrite.test.js). `state` mirrors the app's `region`.
 *
 * @param {string} line
 * @returns {{ street?:string, city?:string, state?:string, postalCode?:string, country?:string }}
 */
function parsePostalAddress(line) {
  const s = (line == null ? '' : String(line)).replace(/\s+/g, ' ').trim();
  if (!s) return {};
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return { street: s };

  const out = {};
  const work = parts.slice();

  // Trailing country token (only when it's a recognised country name/alias).
  if (COUNTRY_TOKENS.has(work[work.length - 1].toLowerCase())) {
    out.country = work.pop();
  }
  // Trailing "region postal" segment — only pull it when a street part would still remain.
  if (work.length >= 2) {
    const rp = splitRegionPostal(work[work.length - 1]);
    if (rp) {
      if (rp.region) out.state = rp.region;
      if (rp.postalCode) out.postalCode = rp.postalCode;
      work.pop();
    }
  }
  // Nothing left to be a street, or too many unclassifiable parts → fall back to whole-line street.
  if (work.length === 0 || work.length > 2) return { street: s };
  out.street = work[0];
  if (work.length === 2) out.city = work[1];
  return out;
}

/**
 * Build the exact JSON payload string handed to `contacts-writer write` on stdin. PURE + exported so a
 * test can assert the mapping without spawning anything. Includes ONLY the fields the caller supplied
 * (a null/empty/whitespace value is dropped, so an unspecified field is never touched on the card).
 * Each field carries `{ value, previous? }`: `value` is Dunbar's new value; `previous` (the card
 * baseline) lets the helper target the exact labeled value to update for multi-value phone/email.
 * `address` is special: Dunbar stores it as one composed line, so its `value` is the PARSED structured
 * postal address (see {@link parsePostalAddress}) while `previous` stays the composed baseline line the
 * helper uses to locate the one postal address to update.
 *
 * @param {{ contactId:string, name?:string|{value:string,previous?:string},
 *           phone?:string|{value:string,previous?:string},
 *           email?:string|{value:string,previous?:string},
 *           address?:string|{value:string,previous?:string} }} fields
 * @returns {string} JSON
 */
function buildWritePayload(fields) {
  const f = fields || {};
  const out = { contactId: String(f.contactId == null ? '' : f.contactId).trim() };
  for (const key of ['name', 'phone', 'email']) {
    const edit = normalizeEdit(f[key]);
    if (edit) out[key] = edit;
  }
  const addr = normalizeEdit(f.address);
  if (addr) {
    out.address = {
      value: parsePostalAddress(addr.value),
      ...(addr.previous ? { previous: addr.previous } : {}),
    };
  }
  return JSON.stringify(out);
}

/** Normalize a field input (string or { value, previous }) to `{ value, previous? }`, or null. */
function normalizeEdit(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const v = raw.trim();
    return v ? { value: v } : null;
  }
  if (typeof raw === 'object' && typeof raw.value === 'string') {
    const v = raw.value.trim();
    if (!v) return null;
    const prev = typeof raw.previous === 'string' ? raw.previous.trim() : '';
    return prev ? { value: v, previous: prev } : { value: v };
  }
  return null;
}

/**
 * Read the current Contacts write authorization → one of 'authorized'|'denied'|'restricted'|
 * 'notDetermined'|'unknown'|'helper-missing'|'error'. Never rejects. Does NOT prompt.
 * @param {{ binaryPath?: string, spawnImpl?: typeof spawn }} [o]
 */
async function getAuthStatus({ binaryPath = resolveBinaryPath(), spawnImpl = spawn } = {}) {
  if (!binaryExists(binaryPath)) return 'helper-missing';
  try {
    const res = await runHelper(['auth-status'], { binaryPath, timeoutMs: WRITE_TIMEOUT_MS, spawnImpl });
    if (res.timedOut) return 'error';
    const line = firstJsonLine(res.stdout);
    if (!line) return 'error';
    return normalizeStatus(JSON.parse(line).status);
  } catch {
    return 'error';
  }
}

/**
 * Request Contacts write authorization (shows the system prompt the FIRST time only), resolving the
 * resulting status. Never rejects; a missing binary → 'helper-missing', any failure → 'error'.
 * @param {{ binaryPath?: string, spawnImpl?: typeof spawn }} [o]
 */
async function requestAccess({ binaryPath = resolveBinaryPath(), spawnImpl = spawn } = {}) {
  if (!binaryExists(binaryPath)) {
    console.warn(`[contacts-writeback] request-access: helper binary missing at ${binaryPath}`);
    return 'helper-missing';
  }
  try {
    const res = await runHelper(['request-access'], { binaryPath, timeoutMs: ACCESS_TIMEOUT_MS, spawnImpl });
    // Surface the helper's stderr (e.g. a `request-access error: …` line, or a TCC tear-down) so a
    // missing prompt in dev is diagnosable rather than silently swallowed.
    const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
    if (stderr) {
      console.warn(`[contacts-writeback] request-access helper stderr: ${stderr}`);
    }
    if (res.timedOut) return 'error';
    const line = firstJsonLine(res.stdout);
    if (!line) return 'error';
    return normalizeStatus(JSON.parse(line).status);
  } catch (err) {
    console.warn(`[contacts-writeback] request-access spawn error: ${err && err.message ? err.message : String(err)}`);
    return 'error';
  }
}

/**
 * Push ONLY the provided fields onto the card matched by `contactId` (the stored ZUNIQUEID). Never
 * deletes a card or wipes a field/value set; for multi-value phone/email the helper updates the
 * specific labeled value (matched via `previous`) or inserts a new one, never replacing the whole set.
 * All-or-nothing per card (one CNSaveRequest). Never rejects — every failure maps to
 * `{ ok:false, code, error }`.
 *
 * @param {{ contactId:string, name?, phone?, email?, address? }} fields
 * @param {{ binaryPath?: string, spawnImpl?: typeof spawn, timeoutMs?: number }} [o]
 * @returns {Promise<{ ok:boolean, updated?:string[], contactId?:string, code?:string, error?:string }>}
 */
async function writeContactFields(fields, { binaryPath = resolveBinaryPath(), spawnImpl = spawn, timeoutMs = WRITE_TIMEOUT_MS } = {}) {
  const payload = buildWritePayload(fields);
  const parsed = JSON.parse(payload);
  if (!parsed.contactId) {
    return { ok: false, code: 'bad-input', error: 'writeContactFields requires a non-empty contactId.' };
  }
  // Nothing to write (no provided fields) → succeed as a no-op so callers can still advance watermarks.
  if (!parsed.name && !parsed.phone && !parsed.email && !parsed.address) {
    return { ok: true, updated: [], contactId: parsed.contactId };
  }
  if (!binaryExists(binaryPath)) {
    return {
      ok: false,
      code: 'helper-missing',
      error: 'The Contacts write helper is not installed in this build. Rebuild with scripts/build-contacts-writer.sh (dev) or reinstall Dunbar (packaged).',
    };
  }
  let res;
  try {
    res = await runHelper(['write'], { binaryPath, input: payload, timeoutMs, spawnImpl });
  } catch (err) {
    return { ok: false, code: 'spawn-error', error: err && err.message ? err.message : String(err) };
  }
  if (res.timedOut) return { ok: false, code: 'timeout', error: 'The Contacts write timed out.' };
  const line = firstJsonLine(res.stdout);
  if (!line) return { ok: false, code: 'bad-output', error: 'The Contacts write helper returned no result.' };
  try {
    const obj = JSON.parse(line);
    if (obj.ok === true) {
      return { ok: true, updated: Array.isArray(obj.updated) ? obj.updated : [], contactId: obj.contactId };
    }
    return { ok: false, code: typeof obj.code === 'string' ? obj.code : 'failed', error: typeof obj.error === 'string' ? obj.error : 'The write failed.' };
  } catch {
    return { ok: false, code: 'bad-output', error: 'The Contacts write helper returned malformed JSON.' };
  }
}

module.exports = {
  DEV_BINARY,
  WRITE_TIMEOUT_MS,
  ACCESS_TIMEOUT_MS,
  isPackaged,
  prodBinary,
  helperEnv,
  resolveBinaryPath,
  binaryExists,
  firstJsonLine,
  normalizeStatus,
  normalizeEdit,
  splitRegionPostal,
  parsePostalAddress,
  buildWritePayload,
  runHelper,
  getAuthStatus,
  requestAccess,
  writeContactFields,
};
