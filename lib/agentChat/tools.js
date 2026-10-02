'use strict';

// AGENT-CHAT TOOL CATALOG — the tools the in-app assistant chat can call. This is the SAME surface the
// MCP server exposes (lib/mcpServer.js), but invoked in-process:
//   • READ tools resolve straight through lib/mcpQueries.js against the live appdb handle (fast, no
//     HTTP, no token) — identical results to the MCP read tools.
//   • WRITE tools (create_friend / update_friend) are NOT executed here. The engine stops and asks the
//     user to confirm; on confirm, main forwards the write through lib/mcpWriteBridge.js (the same
//     app-view repository path the MCP write tools use). So a chat write and an MCP write are the same
//     operation with the same normalization + audit.
//
// Keeping the catalog here (pure, no electron) makes the prompt text, the read dispatch, and the
// write/read classification all unit-testable without a running app.

const queries = require('./../mcpQueries');

// The read tools, in the order they're presented to the model. `run` takes (appdb, args) and returns
// the query payload; `summary(args)` is a short human label for the live "…" progress chip.
const READ_TOOLS = [
  {
    name: 'search_people',
    description:
      'Find people by a name/email/phone/mailing-address substring (case-insensitive). Use this FIRST '
      + 'when the user names someone, to get their id before get_person or update_friend. For a '
      + '"who lives in / who is in <place>" question use find_people_by_location instead. '
      + 'args: { query: string, limit?: number }',
    run: (appdb, a) => queries.searchPeople(appdb, a || {}),
    summary: (a) => `Searching for "${(a && a.query) || ''}"`,
  },
  {
    name: 'find_people_by_location',
    description:
      'Find people connected to a PLACE (city/region/address) — the right tool for "who lives in X", '
      + '"who do I know in X", "who is near X". Matches each person\'s home address, their home-city tag '
      + '(from the Where map), and any calendar meet-up location, and returns a `locationMatches` list '
      + 'tagging HOW each person matched (home_address / home_city / meeting_city_guess / met_here) so you '
      + 'can answer precisely — e.g. met_here means they were there, not that they live there. Returns up '
      + 'to 200 by default (the whole list), plus `total` and `truncated`: only say the list is capped '
      + 'when `truncated` is true. args: { query: string, limit?: number }',
    run: (appdb, a) => queries.findPeopleByLocation(appdb, a || {}),
    summary: (a) => `Finding people in "${(a && a.query) || ''}"`,
  },
  {
    name: 'get_person',
    description:
      'Full detail for ONE person by id, including recent touchpoints and live rhythm status. '
      + 'args: { id: string, touchpointLimit?: number }',
    run: (appdb, a) => queries.getPerson(appdb, a || {}),
    summary: (a) => `Looking up person ${(a && a.id) || ''}`,
  },
  {
    name: 'list_people',
    description:
      'Paginated, name-sorted list of people with live rhythm status. args: { limit?: number, '
      + 'offset?: number, includeHidden?: boolean }',
    run: (appdb, a) => queries.listPeople(appdb, a || {}),
    summary: () => 'Listing people',
  },
  {
    name: 'list_circles',
    description: 'The circles (closest→most-distant) with cadence + member counts. args: {}',
    run: (appdb) => queries.listCircles(appdb),
    summary: () => 'Listing circles',
  },
  {
    name: 'list_birthdays',
    description: 'Everyone with a stored birthday, sorted by upcoming month/day. args: {}',
    run: (appdb) => queries.listBirthdays(appdb),
    summary: () => 'Listing birthdays',
  },
  {
    name: 'list_due_today',
    description:
      "Today's reach-out nudges (~3 due people), 'also this week', a fallback person, and the "
      + 'drifting backlog count. args: {}',
    run: (appdb) => queries.listDueToday(appdb, {}),
    summary: () => "Checking today's reach-outs",
  },
  {
    name: 'list_drifting',
    description:
      'The full overdue/due backlog (relationships past their circle cadence), most-urgent first. '
      + 'args: { limit?: number }',
    run: (appdb, a) => queries.listDrifting(appdb, a || {}),
    summary: () => 'Checking drifting relationships',
  },
  {
    name: 'get_insights',
    description:
      'Aggregate stats: total people, reach-outs this week, drifting count, in-person meetings this '
      + 'year, the new-friends goal, and the per-circle split. args: {}',
    run: (appdb) => queries.getInsights(appdb, {}),
    summary: () => 'Gathering insights',
  },
];

// The write tools. These are NEVER auto-run — the engine surfaces a confirmation proposal and main
// executes the confirmed op. Most forward via mcpWriteBridge.forwardWrite(op, input) into the app's
// real repository; `message_circle` is special: it is a SEND (text via macOS Messages), handled
// directly in main (not the app bridge), and so is deliberately NOT exposed on the external MCP server.
const WRITE_TOOLS = [
  {
    name: 'create_friend',
    op: 'create',
    description:
      'Add a NEW person. `name` is required. Optional: phone, email, mailingAddress, '
      + 'birthday { month:1-12, day:1-31, year?:number|null }, note, circle (a circle key from '
      + 'list_circles; default "network"). args: { name, phone?, email?, mailingAddress?, birthday?, note?, circle? }',
  },
  {
    name: 'update_friend',
    op: 'update',
    description:
      'Add/enrich fields on an EXISTING person by id (find it with search_people first). '
      + 'FILL-EMPTY-ONLY unless overwrite:true. args: { id, phone?, email?, mailingAddress?, '
      + 'birthday?, note?, overwrite?:boolean }',
  },
  {
    name: 'create_circle',
    op: 'groupPeople',
    description:
      'Create (or add to) a named GROUP circle and put the given people in it — the same thing the '
      + 'Where map\'s "Group all as <place>" button does. It groups people WITHOUT changing anyone\'s '
      + 'closeness ring, and is idempotent (re-running only adds the new people). Gather the ids first '
      + '(e.g. find_people_by_location), then propose this. args: { name: string, personIds: string[] }',
  },
  {
    name: 'message_circle',
    op: 'messageCircle',
    send: true,
    description:
      'Send a personalized message to several people at once — e.g. everyone you just put in a circle. '
      + 'Draft it in `body`; use the literal token {firstname} and it is replaced with each person\'s '
      + 'first name. `channel` picks how: "auto" (default) texts anyone with a phone and emails the rest, '
      + '"text" is iMessage/SMS only, "email" is email only (uses `subject`, also {firstname}-aware). On '
      + 'confirm, Dunbar sends each one directly on this Mac (no compose window) via Messages / Mail. '
      + 'Gather the ids first (find_people_by_location / create_circle), then propose this. Someone with '
      + 'no usable phone/email for the channel is skipped and reported. '
      + 'args: { personIds: string[], body: string, channel?: "auto"|"text"|"email", subject?: string }',
  },
];

const READ_BY_NAME = new Map(READ_TOOLS.map((t) => [t.name, t]));
const WRITE_BY_NAME = new Map(WRITE_TOOLS.map((t) => [t.name, t]));

/** True when `name` is a known read tool. */
function isReadTool(name) {
  return READ_BY_NAME.has(name);
}

/** True when `name` is a known write tool (create_friend / update_friend). */
function isWriteTool(name) {
  return WRITE_BY_NAME.has(name);
}

/** True when `name` is any known tool. */
function isKnownTool(name) {
  return isReadTool(name) || isWriteTool(name);
}

/** The write op ('create'|'update'|'groupPeople'|'messageCircle') for a write tool, or null. */
function writeOp(name) {
  const t = WRITE_BY_NAME.get(name);
  return t ? t.op : null;
}

/**
 * True when `name` is a write tool whose "write" is actually a SEND handled directly in main
 * (currently just message_circle) rather than a repository write forwarded through the app bridge.
 */
function isSendTool(name) {
  const t = WRITE_BY_NAME.get(name);
  return Boolean(t && t.send);
}

/**
 * Run a READ tool synchronously against the live appdb handle. Never throws: a bad name or a query
 * error resolves to { ok:false, error } so the engine can feed the model a clean observation.
 * @returns {{ ok:boolean, tool:string, data?:any, error?:string }}
 */
function runReadTool(appdb, name, args) {
  const tool = READ_BY_NAME.get(name);
  if (!tool) return { ok: false, tool: name, error: `unknown read tool '${name}'` };
  try {
    return { ok: true, tool: name, data: tool.run(appdb, args || {}) };
  } catch (err) {
    return { ok: false, tool: name, error: err && err.message ? err.message : String(err) };
  }
}

/** A short human label for a tool call, for the live progress chip. */
function toolLabel(name, args) {
  const tool = READ_BY_NAME.get(name);
  if (tool && typeof tool.summary === 'function') {
    try {
      return tool.summary(args || {});
    } catch {
      /* fall through */
    }
  }
  if (name === 'create_friend') return `Add ${(args && args.name) || 'a friend'}`;
  if (name === 'update_friend') return `Update person ${(args && args.id) || ''}`;
  if (name === 'create_circle') return `Create circle "${(args && args.name) || ''}"`;
  if (name === 'message_circle') {
    const n = args && Array.isArray(args.personIds) ? args.personIds.length : 0;
    return `Message ${n} ${n === 1 ? 'person' : 'people'}`;
  }
  return name;
}

/** The tool catalog block for the system prompt (name + description, read then write). */
function catalogText() {
  const lines = [];
  lines.push('READ TOOLS (run automatically, no confirmation):');
  for (const t of READ_TOOLS) lines.push(`- ${t.name}: ${t.description}`);
  lines.push('');
  lines.push('WRITE TOOLS (the user must confirm before they run):');
  for (const t of WRITE_TOOLS) lines.push(`- ${t.name}: ${t.description}`);
  return lines.join('\n');
}

module.exports = {
  READ_TOOLS,
  WRITE_TOOLS,
  isReadTool,
  isWriteTool,
  isKnownTool,
  writeOp,
  isSendTool,
  runReadTool,
  toolLabel,
  catalogText,
};
