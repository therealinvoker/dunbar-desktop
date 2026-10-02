'use strict';

// In-app, READ-ONLY MCP (Model Context Protocol) server for Dunbar Desktop.
//
// Transport: MCP Streamable HTTP, bound to 127.0.0.1 ONLY (loopback), on a fixed default port
// (8722) with ephemeral fallback when taken. Mirrors the long-lived loopback pattern of
// lib/appServer.js (a plain node:http server started at launch, stopped on before-quit).
//
// Security (defence in depth):
//   1. Loopback bind — the socket is reachable only from this Mac.
//   2. Bearer token — every request must carry `Authorization: Bearer <token>`. The token is
//      crypto-random and persisted in the Dunbar `settings` table (via appdb) so it's stable across
//      launches. Missing/wrong ⇒ 401. (Copied conceptually from dbServe.js's token gate, but the
//      token lives in a header, not the URL, and the bind is 127.0.0.1 not 0.0.0.0.)
//   3. DNS-rebinding hardening — the SDK transport validates the Host/Origin headers against a
//      loopback allow-list, so a malicious web page can't rebind a hostname to 127.0.0.1 and reach us.
//
// DB access: strictly read-only, in-process, through the LIVE appdb handle (lib/mcpQueries.js →
// appdb.handle). We never open a second connection to userData/dunbar.db. Electron main stays the
// single DB owner. The handle is read lazily per request, so a mid-session full-DB sync
// (appdb.hydrateFromBytes) is picked up automatically.
//
// The SDK is loaded LAZILY (inside start) so its transitive deps (express/hono/zod/…) aren't paid
// for at launch when the server is disabled (the default).

const http = require('node:http');
const crypto = require('node:crypto');

const queries = require('./mcpQueries');
const { probeFullDiskAccess } = require('./fda');
const { buildPermissions } = require('./mcpPermissions');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8722;
const MCP_PATH = '/mcp';

// settings keys (stored in the Dunbar `settings` table via appdb)
const SETTING_ENABLED = 'mcp_server_enabled';
const SETTING_TOKEN = 'mcp_bearer_token';
// SEPARATE write-consent gate, distinct from SETTING_ENABLED (read-enable). Default ON (see
// areWritesEnabled): both ship enabled by default; either can be turned off independently in the MCP
// menu, and an explicit '0' keeps create_friend/update_friend rejected even while the server runs.
const SETTING_WRITES_ENABLED = 'mcp_writes_enabled';

// The Mail account `message_circle` emails are SENT FROM (an email address matching one of the user's
// macOS Mail accounts). Empty/unset → main derives a sensible default (a personal account over a work
// one) and lets Mail pick if there's nothing better. Persisted so the choice sticks across relaunches.
const SETTING_MAIL_FROM_ACCOUNT = 'mcp_mail_from_account';

const SERVER_INFO = { name: 'dunbar-desktop', version: '1', title: 'Dunbar' };

// How many recent applied writes to keep in the rolling in-memory audit log (surfaced via mcp-get-info
// and the MCP menu). In-memory only — it resets on relaunch; it's an at-a-glance activity view, not a
// durable audit trail.
const WRITE_LOG_LIMIT = 50;

// Live server state (module singleton — there is one MCP endpoint per app instance).
let httpServer = null;
let activePort = null;
let activeToken = null;
// The main-provided async write executor: (op:'create'|'update', input) => Promise<{ ok, ... }>.
// Forwards a write INTO the app view (lib/mcpWriteBridge.js). Null when writes aren't wired.
let activeWriteBridge = null;
// Rolling audit of applied writes (newest last), capped at WRITE_LOG_LIMIT.
const writeLog = [];
// Per-session { server, transport } for the stateful Streamable HTTP flow, keyed by mcp-session-id.
const sessions = new Map();

// ── settings helpers (read/write via the appdb synchronous bridge) ───────────────────────────────
function readSetting(appdb, key) {
  try {
    const res = appdb.handle({ op: 'all', sql: 'SELECT value FROM settings WHERE key = ?', params: [key] });
    const rows = (res && res.rows) || [];
    return rows.length > 0 ? rows[0].value : undefined;
  } catch {
    return undefined;
  }
}

function writeSetting(appdb, key, value) {
  appdb.handle({
    op: 'run',
    sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    params: [key, value],
  });
}

/** Whether the MCP server is enabled in settings. Default ON — only OFF when explicitly disabled ('0'). */
function isEnabled(appdb) {
  return readSetting(appdb, SETTING_ENABLED) !== '0';
}

/** Persist the enable flag (does not itself start/stop — the caller wires that). */
function setEnabled(appdb, enabled) {
  writeSetting(appdb, SETTING_ENABLED, enabled ? '1' : '0');
}

/** Whether MCP WRITES (create_friend/update_friend) are permitted. Default ON — only OFF when explicitly disabled ('0'). */
function areWritesEnabled(appdb) {
  return readSetting(appdb, SETTING_WRITES_ENABLED) !== '0';
}

/** Persist the write-consent flag. Independent of the read-enable toggle. */
function setWritesEnabled(appdb, enabled) {
  writeSetting(appdb, SETTING_WRITES_ENABLED, enabled ? '1' : '0');
}

/** The user's explicit "send circle emails from" address, or '' when unset (main derives a default). */
function getMailFromAccount(appdb) {
  const v = readSetting(appdb, SETTING_MAIL_FROM_ACCOUNT);
  return typeof v === 'string' ? v : '';
}

/** Persist the chosen sender address (pass '' to clear it and fall back to the derived default). */
function setMailFromAccount(appdb, address) {
  writeSetting(appdb, SETTING_MAIL_FROM_ACCOUNT, typeof address === 'string' ? address.trim() : '');
}

/** Register the main-provided write executor that forwards writes into the app view. */
function setWriteBridge(bridge) {
  activeWriteBridge = typeof bridge === 'function' ? bridge : null;
}

// The main-provided permissions adapter for the `check_permissions` tool. FDA is probed directly
// (lib/fda is pure), but Accessibility status and opening a System Settings pane need Electron, so main
// injects them here: { probeAccessibility?: () => boolean, openSettings?: (which) => void }. Null until
// wired (then Accessibility reads as 'unknown' and openSettings is a no-op).
let permissionsAdapter = null;

/** Register the main-provided permissions adapter (Accessibility probe + System Settings opener). */
function setPermissionsAdapter(adapter) {
  permissionsAdapter = adapter && typeof adapter === 'object' ? adapter : null;
}

// The main-provided sender behind the `message_circle` tool. Unlike create/update (repository writes
// forwarded via activeWriteBridge), message_circle is a macOS Messages SEND that lives in main, so main
// injects the executor here: (args:{ personIds, body }) => Promise<summary>. Null until wired (then the
// tool reports the desktop window must be open).
let messageCircleSender = null;

/** Register the main-provided message_circle sender (background iMessage/SMS broadcast). */
function setMessageCircleSender(fn) {
  messageCircleSender = typeof fn === 'function' ? fn : null;
}

/**
 * Gather the live permission report for the `check_permissions` tool: probe Full Disk Access, read
 * Accessibility via the adapter (if wired), and — when the caller passed openSettings — open that
 * System Settings pane on the user's Mac. macOS can't grant these programmatically, so this only
 * REPORTS status + the reason to share, and at most opens the right pane.
 */
async function buildPermissionsResult(args) {
  let fda = { granted: false, blocked: false };
  try {
    fda = probeFullDiskAccess();
  } catch {
    /* default not-granted on any probe failure */
  }
  let accessibilityTrusted = null;
  if (permissionsAdapter && typeof permissionsAdapter.probeAccessibility === 'function') {
    try {
      accessibilityTrusted = permissionsAdapter.probeAccessibility() === true;
    } catch {
      accessibilityTrusted = null;
    }
  }
  const report = buildPermissions({ fda, accessibilityTrusted });

  // Optional side effect: open the requested privacy pane (nothing is granted automatically).
  const which = args && args.openSettings;
  let opened = null;
  if (which && permissionsAdapter && typeof permissionsAdapter.openSettings === 'function') {
    try {
      permissionsAdapter.openSettings(which);
      opened = which;
    } catch {
      opened = null;
    }
  }
  return jsonToolResult({ ...report, requestedOpen: which || null, opened });
}

/** Append one applied write to the rolling in-memory audit log (capped). */
function recordWrite(entry) {
  writeLog.push({ at: Date.now(), ...entry });
  if (writeLog.length > WRITE_LOG_LIMIT) writeLog.splice(0, writeLog.length - WRITE_LOG_LIMIT);
}

/** A shallow copy of the rolling write log (newest last), for the info IPC / MCP menu. */
function getWriteLog() {
  return writeLog.map((e) => ({ ...e }));
}

/** The persisted bearer token, minting + storing a fresh one on first use so it's stable across launches. */
function getBearerToken(appdb) {
  let token = readSetting(appdb, SETTING_TOKEN);
  if (!token || typeof token !== 'string' || token.length < 32) {
    token = crypto.randomBytes(24).toString('hex');
    writeSetting(appdb, SETTING_TOKEN, token);
  }
  return token;
}

// ── auth ─────────────────────────────────────────────────────────────────────────────────────────
/** Constant-time equality for two ASCII strings (avoids leaking the token via timing). */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Extract the presented bearer token from a request: `Authorization: Bearer <t>` (preferred) or a
 * `?token=<t>` query param (fallback for clients that can't set headers). Returns '' when absent.
 */
function presentedToken(req) {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  try {
    const url = new URL(req.url, `http://${HOST}`);
    return url.searchParams.get('token') || '';
  } catch {
    return '';
  }
}

function isAuthorized(req, token) {
  const presented = presentedToken(req);
  return presented !== '' && safeEqual(presented, token);
}

// ── tool/resource registration ────────────────────────────────────────────────────────────────────
/** Wrap query data as a text CallToolResult (pretty JSON). */
function jsonToolResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

/** Wrap query data as a JSON ReadResourceResult for a given uri. */
function jsonResource(uri, data) {
  return {
    contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
  };
}

/** A CallToolResult flagged as an error (clean message, no throw) for the MCP client to surface. */
function errorToolResult(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/**
 * Shared body for the write tools. Enforces (in order): the write-consent gate (SETTING_WRITES_ENABLED,
 * default ON — unset reads as enabled; the user can turn it off), the presence of the app-view write
 * bridge, then forwards the call and records applied writes to the rolling audit log. Any bridge
 * rejection or `{ ok:false }` becomes a clean error result.
 */
async function runWriteTool(appdb, toolName, op, input) {
  if (!areWritesEnabled(appdb)) {
    return errorToolResult(
      'Dunbar writes are disabled. They are ON by default, so someone turned them off — re-enable them in ' +
        'the desktop app menu → MCP → "Enable Writes (add/update friends)" and try again.',
    );
  }
  if (!activeWriteBridge) {
    return errorToolResult('The write bridge is not available (the Dunbar desktop window must be open).');
  }
  let result;
  try {
    result = await activeWriteBridge(op, input);
  } catch (err) {
    result = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  if (!result || result.ok !== true) {
    return errorToolResult((result && result.error) || 'The write failed.');
  }
  const fields = Array.isArray(result.fields) ? result.fields : [];
  recordWrite({
    tool: toolName,
    id: result.id,
    name: result.name,
    fields: fields.map((f) => `${f.field}:${f.status}`),
  });
  return jsonToolResult(result);
}

/**
 * Execute the `message_circle` tool: a consent-gated, main-side macOS Messages SEND (not a repository
 * write, so it uses the injected messageCircleSender rather than activeWriteBridge). Returns the rich
 * send summary verbatim — including partial outcomes and `needsAutomationPermission` — so the agent can
 * tell the user who was texted, who was skipped (no phone), and whether a macOS Automation grant is
 * blocking the send.
 */
async function runMessageCircleTool(appdb, args) {
  if (!areWritesEnabled(appdb)) {
    return errorToolResult(
      'Dunbar writes are disabled. They are ON by default, so someone turned them off — re-enable them in ' +
        'the desktop app menu → MCP → "Enable Writes (add/update friends)" and try again.',
    );
  }
  if (!messageCircleSender) {
    return errorToolResult('Messaging is not available (the Dunbar desktop window must be open).');
  }
  const personIds = Array.isArray(args && args.personIds) ? args.personIds : [];
  const body = typeof (args && args.body) === 'string' ? args.body : '';
  const channel = typeof (args && args.channel) === 'string' ? args.channel : undefined;
  const subject = typeof (args && args.subject) === 'string' ? args.subject : undefined;
  let summary;
  try {
    summary = await messageCircleSender({ personIds, body, channel, subject });
  } catch (err) {
    summary = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  recordWrite({
    tool: 'message_circle',
    name: `${(summary && summary.sentCount) || 0}/${(summary && summary.total) || personIds.length} sent`,
    fields: [`sent:${(summary && summary.sentCount) || 0}`, `failed:${(summary && summary.failedCount) || 0}`],
  });
  return jsonToolResult(summary || { ok: false, error: 'no result' });
}

/**
 * Build a fresh McpServer with all READ-ONLY tools + resources registered against `appdb`. One is
 * created per MCP session. `sdk` and `z` are the lazily-imported SDK module + zod.
 */
function buildServer(sdk, z, appdb) {
  const server = new sdk.McpServer(SERVER_INFO, {
    // Advertise what we expose so clients can list tools/resources.
    capabilities: { tools: {}, resources: {} },
    instructions:
      'Dunbar relationship data. Read tools query the local Dunbar database (people, circles, ' +
      'touchpoints) and rhythm/overdue derivations. Write tools (create_friend, update_friend, ' +
      'create_circle, message_circle) add/enrich friend info or send texts, and are gated by a separate ' +
      'write-consent toggle (default ON, can be turned off); update_friend is fill-empty-only unless ' +
      'overwrite:true. To edit an existing person, first find their id with search_people or get_person, ' +
      'then call update_friend. message_circle background-sends a personalized message to the given ' +
      'people — by default texting anyone with a phone and emailing the rest (needs macOS Automation ' +
      'permission for Messages and/or Mail). Call check_permissions to see which macOS permissions ' +
      '(Full Disk Access to read iMessage/WhatsApp, Automation to send iMessage/email, Accessibility for ' +
      'WhatsApp send) are granted and WHY they are needed — share its reasoning with the user before ' +
      'asking them to grant.',
  });

  server.registerTool(
    'list_people',
    {
      title: 'List people',
      description: 'Paginated list of people (excludes hidden by default), name-sorted, with live rhythm status.',
      inputSchema: {
        limit: z.number().int().min(1).max(500).optional().describe('Max rows to return (default 50).'),
        offset: z.number().int().min(0).optional().describe('Rows to skip for pagination (default 0).'),
        includeHidden: z.boolean().optional().describe('Include soft-deleted/hidden people (default false).'),
      },
    },
    async (args) => jsonToolResult(queries.listPeople(appdb, args || {})),
  );

  server.registerTool(
    'get_person',
    {
      title: 'Get person',
      description: 'One person by id, including their most-recent touchpoints and live rhythm status.',
      inputSchema: {
        id: z.string().describe('The person id.'),
        touchpointLimit: z.number().int().min(1).max(200).optional().describe('Max recent touchpoints (default 20).'),
      },
    },
    async (args) => jsonToolResult(queries.getPerson(appdb, args || {})),
  );

  server.registerTool(
    'search_people',
    {
      title: 'Search people',
      description:
        'Case-insensitive substring search across name, email, phone, and mailing address (excludes '
        + 'hidden). For a "who lives in <place>" question, prefer find_people_by_location.',
      inputSchema: {
        query: z.string().describe('Substring to match against name/email/phone/mailing-address.'),
        limit: z.number().int().min(1).max(200).optional().describe('Max rows to return (default 25).'),
      },
    },
    async (args) => jsonToolResult(queries.searchPeople(appdb, args || {})),
  );

  server.registerTool(
    'find_people_by_location',
    {
      title: 'Find people by location',
      description:
        'Find people connected to a PLACE (city/region/address) via their home address, home-city tag '
        + '(the Where map), or a calendar meet-up location. Each result carries a `locationMatches` list '
        + 'tagging HOW it matched (home_address / home_city / meeting_city_guess / met_here), plus `total` '
        + 'and `truncated`. Excludes hidden.',
      inputSchema: {
        query: z.string().describe('A place substring — a city, region, or address fragment.'),
        limit: z.number().int().min(1).max(200).optional().describe('Max rows to return (default 200 — the whole list).'),
      },
    },
    async (args) => jsonToolResult(queries.findPeopleByLocation(appdb, args || {})),
  );

  // ── write tools (gated by the separate write-consent setting; default ON, user can turn off) ──
  // Shared birthday shape for create/update: month + day required, year optional (null = unknown year).
  const birthdaySchema = z
    .object({
      month: z.number().int().min(1).max(12).describe('Month 1-12.'),
      day: z.number().int().min(1).max(31).describe('Day 1-31.'),
      year: z.number().int().nullable().optional().describe('Optional year (omit/null if unknown).'),
    })
    .describe('Birthday (month + day required; year optional).');

  server.registerTool(
    'create_friend',
    {
      title: 'Create friend',
      description:
        'Add a NEW person to Dunbar. `name` is required; phone/email/circle flow through the real app ' +
        'creator (phone normalized to E.164, email normalized, initials derived). Extra fields ' +
        '(mailingAddress, birthday, note) are applied afterward. Returns the new id and a per-field ' +
        'applied/skipped/invalid summary. Requires the write-consent toggle to be ON.',
      inputSchema: {
        name: z.string().describe('Full name (required).'),
        phone: z.string().optional().describe('Phone; stored canonically as E.164.'),
        email: z.string().optional().describe('Email; normalized on save.'),
        mailingAddress: z.string().optional().describe('Postal/mailing address.'),
        birthday: birthdaySchema.optional(),
        note: z.string().optional().describe('Freeform contact note.'),
        circle: z.string().optional().describe('Circle key (default "network"). Use list_circles for keys.'),
      },
    },
    async (args) => runWriteTool(appdb, 'create_friend', 'create', args || {}),
  );

  server.registerTool(
    'update_friend',
    {
      title: 'Update friend',
      description:
        'Add/enrich fields on an EXISTING person by id. FILL-EMPTY-ONLY by default: each provided ' +
        'field is written only when the current value is empty; pass `overwrite: true` to replace a ' +
        'field that already has a value. Returns a per-field applied/skipped/invalid summary; an ' +
        'unknown id returns a clear error. Requires the write-consent toggle to be ON. Typical flow: ' +
        'search_people / get_person to find the id, then update_friend.',
      inputSchema: {
        id: z.string().describe('The person id to update (required). Find it via search_people/get_person.'),
        phone: z.string().optional().describe('Phone; stored canonically as E.164.'),
        email: z.string().optional().describe('Email; normalized on save.'),
        mailingAddress: z.string().optional().describe('Postal/mailing address.'),
        birthday: birthdaySchema.optional(),
        note: z.string().optional().describe('Freeform contact note.'),
        overwrite: z
          .boolean()
          .optional()
          .describe('When true, replace fields that already have a value (default false = fill-empty-only).'),
      },
    },
    async (args) => runWriteTool(appdb, 'update_friend', 'update', args || {}),
  );

  server.registerTool(
    'create_circle',
    {
      title: 'Create circle',
      description:
        'Create (or add to) a named GROUP circle and put the given people in it — the same action as ' +
        'the Where map\'s "Group all as <place>" button. It groups people WITHOUT changing their ' +
        'closeness ring and is idempotent (re-running only adds the new people). Gather ids first with ' +
        'find_people_by_location / search_people. Requires the write-consent toggle to be ON.',
      inputSchema: {
        name: z.string().describe('The circle name, e.g. a place like "Vancouver" (required).'),
        personIds: z.array(z.string()).describe('The ids of the people to add to the circle.'),
      },
    },
    async (args) => runWriteTool(appdb, 'create_circle', 'groupPeople', args || {}),
  );

  server.registerTool(
    'list_circles',
    {
      title: 'List circles',
      description: 'The circle registry in closest→most-distant order, each with its per-circle member count.',
      inputSchema: {},
    },
    async () => jsonToolResult(queries.listCircles(appdb)),
  );

  server.registerTool(
    'list_birthdays',
    {
      title: 'List birthdays',
      description: 'Everyone with a stored birthday (month + day), sorted by upcoming month/day.',
      inputSchema: {},
    },
    async () => jsonToolResult(queries.listBirthdays(appdb)),
  );

  server.registerTool(
    'list_due_today',
    {
      title: "List today's reach-outs",
      description:
        "Today's rhythm nudges (the ~3 due-today people), plus 'also this week', a fallback reconnect " +
        'person when nobody is due, and the drifting backlog count. Ported from the app rhythm math.',
      inputSchema: {},
    },
    async () => jsonToolResult(queries.listDueToday(appdb, {})),
  );

  server.registerTool(
    'list_drifting',
    {
      title: 'List drifting relationships',
      description: 'The full overdue/due backlog (relationships past their circle cadence), most-urgent first.',
      inputSchema: {
        limit: z.number().int().min(1).max(1000).optional().describe('Cap the returned rows (the count is always the full total).'),
      },
    },
    async (args) => jsonToolResult(queries.listDrifting(appdb, args || {})),
  );

  server.registerTool(
    'get_insights',
    {
      title: 'Get insights',
      description:
        'Aggregate relationship insights: total people, reach-outs this week, drifting count, in-person ' +
        'meetings this year, the new-friends goal, and the per-circle split.',
      inputSchema: {},
    },
    async () => jsonToolResult(queries.getInsights(appdb, {})),
  );

  server.registerTool(
    'check_permissions',
    {
      title: 'Check Dunbar permissions',
      description:
        'Report the macOS permissions Dunbar needs: Full Disk Access to READ the full iMessage (chat.db) ' +
        '+ WhatsApp databases on this Mac, Automation to SEND an iMessage/SMS (e.g. message_circle), and ' +
        'Accessibility to SEND on WhatsApp — each with its live status (granted / not-granted / unknown) ' +
        'and a plain-language REASON to share with the user on why it is needed. Read-only (grants ' +
        'nothing). Optionally pass openSettings:"full-disk-access" | "automation" | "accessibility" to ' +
        'open the matching System Settings privacy pane on the user’s Mac — macOS cannot grant these ' +
        'programmatically, so the user flips the switch there (Full Disk Access also needs a relaunch).',
      inputSchema: {
        openSettings: z
          .enum(['full-disk-access', 'automation', 'accessibility'])
          .optional()
          .describe('Open this System Settings privacy pane on the user’s Mac (nothing is granted automatically).'),
      },
    },
    async (args) => buildPermissionsResult(args || {}),
  );

  server.registerTool(
    'message_circle',
    {
      title: 'Message a circle',
      description:
        'Send a personalized message to several people at once — e.g. everyone in a circle. Draft it in ' +
        '`body`; the literal token {firstname} is replaced with each person’s first name. `channel` picks ' +
        'how: "auto" (default) TEXTS anyone with a phone and EMAILS the rest, "text" is iMessage/SMS only, ' +
        '"email" is email only. For email, `subject` is used (also {firstname}-personalized; defaults to a ' +
        'simple greeting if omitted). On this Mac, Dunbar sends each one in the background (no compose ' +
        'window) via macOS Messages / Mail and logs a reach-out touchpoint (text or email) on everyone ' +
        'reached. Gather the ids first (search_people / find_people_by_location / list_circles). Someone ' +
        'with no usable phone/email for the chosen channel is skipped and reported; WhatsApp is not used. ' +
        'Requires the write-consent toggle ON, plus macOS Automation permission to control Messages ' +
        '(texts) and/or Mail (emails) — see check_permissions; a blocked send comes back with ' +
        'needsAutomationPermission / needsMailAutomationPermission. Returns a per-person ' +
        'sent/skipped/failed summary with the channel each used.',
      inputSchema: {
        personIds: z.array(z.string()).describe('The ids of the people to message. Find them via the read tools.'),
        body: z
          .string()
          .describe('The message. Use the literal token {firstname} to personalize per recipient.'),
        channel: z
          .enum(['auto', 'text', 'email'])
          .optional()
          .describe('How to send: "auto" (default — text if they have a phone, else email), "text", or "email".'),
        subject: z
          .string()
          .optional()
          .describe('Email subject (only used for emailed recipients). Supports {firstname}; defaults to a simple greeting.'),
      },
    },
    async (args) => runMessageCircleTool(appdb, args || {}),
  );

  // ── resources ──
  server.registerResource(
    'people',
    'dunbar://people',
    { title: 'People', description: 'First page of people (name-sorted).', mimeType: 'application/json' },
    async (uri) => jsonResource(uri.href, queries.listPeople(appdb, {})),
  );
  server.registerResource(
    'circles',
    'dunbar://circles',
    { title: 'Circles', description: 'Circle registry with member counts.', mimeType: 'application/json' },
    async (uri) => jsonResource(uri.href, queries.listCircles(appdb)),
  );
  server.registerResource(
    'today',
    'dunbar://today',
    { title: 'Today', description: "Today's reach-out nudges and drifting count.", mimeType: 'application/json' },
    async (uri) => jsonResource(uri.href, queries.listDueToday(appdb, {})),
  );
  server.registerResource(
    'person',
    new sdk.ResourceTemplate('dunbar://person/{id}', { list: undefined }),
    { title: 'Person', description: 'One person (with recent touchpoints) by id.', mimeType: 'application/json' },
    async (uri, variables) => jsonResource(uri.href, queries.getPerson(appdb, { id: variables.id })),
  );

  return server;
}

// ── HTTP request handling (stateful Streamable HTTP) ───────────────────────────────────────────────
function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

/**
 * Send a terminal error response for a request whose body we deliberately did NOT read (401/404/
 * malformed). We drain the incoming body and close the connection so the socket tears down cleanly
 * instead of resetting mid-upload (which surfaces as ECONNRESET on the client).
 */
function sendError(req, res, status, obj) {
  req.resume(); // drain any unread request body
  res.setHeader('Connection', 'close');
  sendJson(res, status, obj);
}

function unauthorized(req, res) {
  res.setHeader('WWW-Authenticate', 'Bearer realm="dunbar-mcp"');
  sendError(req, res, 401, {
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Unauthorized: missing or invalid bearer token' },
    id: null,
  });
}

/** Read + JSON-parse a request body (POST). Returns undefined for an empty body. */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Build the node:http request listener. Uses the SDK's Streamable HTTP transport with per-session
 * transports (sessionIdGenerator = randomUUID). `initialize` (no session id) creates a session;
 * subsequent requests route by the `mcp-session-id` header; DELETE tears a session down.
 */
function makeListener(sdk, sdkTypes, z, appdb, getPort) {
  const { StreamableHTTPServerTransport } = sdk;
  return async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || HOST}`);
      if (url.pathname !== MCP_PATH) {
        sendError(req, res, 404, { error: 'not found' });
        return;
      }
      if (!isAuthorized(req, activeToken)) {
        unauthorized(req, res);
        return;
      }

      const port = getPort();
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, '127.0.0.1', 'localhost'];
      const allowedOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

      const sessionId = req.headers['mcp-session-id'];
      const existing = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      let body;
      if (req.method === 'POST') body = await readJsonBody(req);

      let transport;
      if (existing) {
        transport = existing.transport;
      } else if (req.method === 'POST' && sdkTypes.isInitializeRequest(body)) {
        // New session: fresh server + transport wired together.
        const transportOptions = {
          sessionIdGenerator: () => crypto.randomUUID(),
          enableDnsRebindingProtection: true,
          allowedHosts,
          allowedOrigins,
          onsessioninitialized: (sid) => {
            sessions.set(sid, { server, transport });
          },
          onsessionclosed: (sid) => {
            sessions.delete(sid);
          },
        };
        transport = new StreamableHTTPServerTransport(transportOptions);
        const server = buildServer(sdk, z, appdb);
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        await server.connect(transport);
      } else {
        // No session and not an initialize request → protocol error.
        sendError(req, res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: no valid session id (send initialize first)' },
          id: null,
        });
        return;
      }

      await transport.handleRequest(req, res, body);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: `Internal error: ${err && err.message ? err.message : String(err)}` },
          id: null,
        });
      }
    }
  };
}

/** Try to listen on `port`; on EADDRINUSE fall back to an ephemeral port (0). */
function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err && err.code === 'EADDRINUSE' && port !== 0) {
        server.removeListener('error', onError);
        // Retry on an OS-assigned free port.
        listen(server, 0).then(resolve, reject);
      } else {
        reject(err);
      }
    };
    server.once('error', onError);
    server.listen(port, HOST, () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    });
  });
}

/**
 * Start the MCP server. Idempotent-ish: if already running, returns the current status. Mints/loads
 * the bearer token from settings. Binds 127.0.0.1 on DEFAULT_PORT (or an ephemeral port if taken).
 *
 * @param {{ appdb: object, port?: number }} opts
 * @returns {Promise<{ running:boolean, host:string, port:number, token:string, url:string, mcpPath:string }>}
 */
async function start(opts = {}) {
  const appdb = opts.appdb;
  if (!appdb || typeof appdb.handle !== 'function') {
    throw new Error('mcpServer.start requires { appdb } with a handle() method');
  }
  // Register the write executor (if provided) so the write tools can forward into the app view. Set it
  // before the (idempotent) running check so re-enabling after it was wired late still takes effect.
  if (opts.writeBridge !== undefined) setWriteBridge(opts.writeBridge);
  if (httpServer) return getStatus();

  // Lazy-load the SDK (and zod) only when actually starting — keeps launch light when disabled.
  const sdkMcp = require('@modelcontextprotocol/sdk/server/mcp.js');
  const sdkHttp = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const sdkTypes = require('@modelcontextprotocol/sdk/types.js');
  const z = require('zod');
  const sdk = {
    McpServer: sdkMcp.McpServer,
    ResourceTemplate: sdkMcp.ResourceTemplate,
    StreamableHTTPServerTransport: sdkHttp.StreamableHTTPServerTransport,
  };

  activeToken = getBearerToken(appdb);
  const server = http.createServer();
  const listener = makeListener(sdk, sdkTypes, z, appdb, () => activePort);
  server.on('request', listener);

  const desired = Number.isInteger(opts.port) ? opts.port : DEFAULT_PORT;
  const port = await listen(server, desired);
  httpServer = server;
  activePort = port;
  return getStatus();
}

/** Stop the MCP server + tear down any live sessions. Idempotent. */
async function stop() {
  for (const { transport } of sessions.values()) {
    try {
      await transport.close();
    } catch {
      // best-effort
    }
  }
  sessions.clear();
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(() => resolve()));
    httpServer = null;
  }
  activePort = null;
}

/** Current status (safe to call anytime). */
function getStatus() {
  const running = Boolean(httpServer);
  return {
    running,
    host: HOST,
    port: running ? activePort : null,
    token: activeToken,
    url: running ? `http://${HOST}:${activePort}${MCP_PATH}` : null,
    mcpPath: MCP_PATH,
  };
}

module.exports = {
  start,
  stop,
  getStatus,
  isEnabled,
  setEnabled,
  areWritesEnabled,
  setWritesEnabled,
  setWriteBridge,
  setPermissionsAdapter,
  setMessageCircleSender,
  getMailFromAccount,
  setMailFromAccount,
  SETTING_MAIL_FROM_ACCOUNT,
  getWriteLog,
  getBearerToken,
  isAuthorized,
  presentedToken,
  HOST,
  DEFAULT_PORT,
  MCP_PATH,
  SETTING_ENABLED,
  SETTING_TOKEN,
  SETTING_WRITES_ENABLED,
};
