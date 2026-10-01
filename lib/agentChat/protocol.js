'use strict';

// AGENT-CHAT JSON TOOL-PROTOCOL — a provider-agnostic ReAct loop that works over any plain
// /chat/completions-style `chat()` (BYO-local, OpenAI, Anthropic). Instead of relying on each
// provider's native function-calling (which differs, and which the on-device extract-only providers
// don't have), the model is instructed to emit a SINGLE JSON object per turn:
//
//   • a tool call:   {"action":"tool","tool":"<name>","arguments":{...}}
//   • a final reply: {"action":"final","message":"<text for the user>"}
//
// The engine parses that object (tolerantly — models love to wrap JSON in prose/fences), runs read
// tools, pauses on write tools for user confirmation, feeds results back as OBSERVATION turns, and
// loops until the model emits a final answer. This module owns the prompt text and the parser; the
// loop lives in ./engine.js. Both are pure + unit-tested.

const { extractJson } = require('./../modelProviders/byo');
const { catalogText } = require('./tools');

/**
 * Build the system prompt: persona, the honest-answers rules, the tool catalog, and the strict JSON
 * protocol contract. `ownerName` (optional) tells the model whose relationships these are.
 * `today` (optional Date) stamps the current date so "who's overdue" / birthday math is grounded.
 */
function buildSystemPrompt({ ownerName, today } = {}) {
  const owner = ownerName ? String(ownerName).trim() : '';
  const dateStr = (today instanceof Date ? today : new Date()).toDateString();
  return [
    'You are Dunbar\'s assistant. Dunbar is a private, local-first app that helps the user keep up with '
      + 'the people who matter. You answer questions about the user\'s connections and, when asked, help '
      + 'add or update a friend\'s details, group people into a named circle, or send them a text.',
    owner ? `The user (account owner) is "${owner}".` : '',
    `Today is ${dateStr}.`,
    '',
    'You have TOOLS that read (and, with confirmation, write) the user\'s LOCAL Dunbar database. Always '
      + 'get facts from the tools — never invent people, numbers, dates, or ids. If a tool returns nothing, '
      + 'say so plainly.',
    '',
    catalogText(),
    '',
    'PROTOCOL — every message you send MUST be a SINGLE JSON object and NOTHING else (no prose, no '
      + 'markdown, no code fences). Use exactly one of these shapes:',
    '  1. To call a tool:  {"action":"tool","tool":"<tool name>","arguments":{ ... }}',
    '  2. To reply to the user:  {"action":"final","message":"<your answer>"}',
    '',
    'Rules:',
    '- Call ONE tool at a time. After each tool call you will receive an OBSERVATION with the result; '
      + 'use it to decide the next step.',
    '- To act on a specific person, first find their id with search_people, then use get_person / update_friend.',
    '- For a "who lives in / who\'s in <place>" question, use find_people_by_location (not search_people).',
    '- All write/send tools (create_friend, update_friend, create_circle, message_circle) require the '
      + 'user\'s confirmation, which happens automatically — just call the tool with what you intend, and '
      + 'the user is asked to approve it first. Only propose an action the user actually asked for.',
    '- To group people (e.g. "make a circle of everyone in Vancouver"): first gather their ids with '
      + 'find_people_by_location, then call create_circle with { name, personIds }. This is a named group '
      + 'circle and does not change anyone\'s closeness ring.',
    '- To message several people (e.g. "text everyone in that circle"): gather their ids, then call '
      + 'message_circle with { personIds, body }. Draft a warm, specific `body` and use {firstname} where '
      + 'their name should go. On approval Dunbar sends each TEXT directly on this Mac; people with no phone '
      + 'are skipped (report that), and it does not send email. Never claim a text was sent before approval.',
    '- When you have enough to answer, reply with the "final" shape. Keep answers warm, concise, and specific; '
      + 'use names and concrete numbers from the tools. Never dump raw JSON at the user.',
    '- If the request is unrelated to the user\'s relationships/Dunbar data, answer briefly with the "final" '
      + 'shape without calling tools.',
  ]
    .filter((l) => l !== '')
    .join('\n')
    // collapse the intentional blank-line separators we DID want (we filtered '' above, so re-add spacing
    // by joining on newline — the double blanks are cosmetic and not required for the model).
    .replace(/\n(READ TOOLS|PROTOCOL|Rules:)/g, '\n\n$1');
}

/**
 * Parse one model turn into a structured step. Tolerant of prose/fences around the JSON.
 * @returns {{ kind:'tool', tool:string, arguments:object }
 *          | { kind:'final', message:string }
 *          | { kind:'invalid', reason:string, raw:string }}
 */
function parseStep(text) {
  const raw = typeof text === 'string' ? text : '';
  const obj = extractJson(raw);
  if (!obj || typeof obj !== 'object') {
    // Some models answer plainly when they think no tool is needed — treat a non-JSON reply as a final
    // message rather than erroring, so the chat degrades gracefully.
    const trimmed = raw.trim();
    if (trimmed) return { kind: 'final', message: trimmed };
    return { kind: 'invalid', reason: 'empty response', raw };
  }
  const action = typeof obj.action === 'string' ? obj.action.toLowerCase() : '';
  if (action === 'final' || (obj.message != null && obj.action == null && obj.tool == null)) {
    const message = obj.message != null ? String(obj.message) : '';
    if (!message.trim()) return { kind: 'invalid', reason: 'final with empty message', raw };
    return { kind: 'final', message };
  }
  if (action === 'tool' || obj.tool != null) {
    const tool = typeof obj.tool === 'string' ? obj.tool.trim() : '';
    if (!tool) return { kind: 'invalid', reason: 'tool call with no tool name', raw };
    const args = obj.arguments && typeof obj.arguments === 'object' ? obj.arguments : {};
    return { kind: 'tool', tool, arguments: args };
  }
  return { kind: 'invalid', reason: 'unrecognized action', raw };
}

/** Encode a tool result as the OBSERVATION user-turn the model reads next. */
function observationTurn(payload) {
  return { role: 'user', content: `OBSERVATION: ${JSON.stringify(payload)}` };
}

/** A short, human-readable summary of a proposed write, for the confirmation card. */
function describeWrite(tool, args) {
  const a = args || {};
  const fieldParts = [];
  if (a.phone) fieldParts.push(`phone ${a.phone}`);
  if (a.email) fieldParts.push(`email ${a.email}`);
  if (a.mailingAddress) fieldParts.push('mailing address');
  if (a.birthday && a.birthday.month && a.birthday.day) {
    fieldParts.push(`birthday ${a.birthday.month}/${a.birthday.day}${a.birthday.year ? `/${a.birthday.year}` : ''}`);
  }
  if (a.note) fieldParts.push('note');
  if (a.circle) fieldParts.push(`circle "${a.circle}"`);
  const fields = fieldParts.length ? fieldParts.join(', ') : 'no extra fields';
  if (tool === 'create_friend') {
    return `Add a new friend "${a.name || '(unnamed)'}" (${fields}).`;
  }
  if (tool === 'update_friend') {
    const mode = a.overwrite ? 'overwriting existing values' : 'filling only empty fields';
    return `Update person ${a.id || '(missing id)'}: ${fields} — ${mode}.`;
  }
  if (tool === 'create_circle') {
    const n = Array.isArray(a.personIds) ? a.personIds.length : 0;
    return `Create the circle "${a.name || '(unnamed)'}" and add ${n} ${n === 1 ? 'person' : 'people'}.`;
  }
  if (tool === 'message_circle') {
    const n = Array.isArray(a.personIds) ? a.personIds.length : 0;
    const preview = typeof a.body === 'string' ? a.body.trim().replace(/\s+/g, ' ') : '';
    const short = preview.length > 140 ? `${preview.slice(0, 139)}…` : preview;
    return `Send a text to ${n} ${n === 1 ? 'person' : 'people'}: “${short}”`;
  }
  return `${tool}(${JSON.stringify(a)})`;
}

module.exports = {
  buildSystemPrompt,
  parseStep,
  observationTurn,
  describeWrite,
};
