'use strict';

// AGENT-CHAT HISTORY STORE — device-local persistence for the assistant chat. Deliberately a plain
// JSON file under Electron's userData (NOT the synced dunbar.db): the chat is a local convenience and
// must not sync across devices or require an app-schema migration. Small, synchronous, and crash-safe
// (atomic write via a temp file + rename). Pure aside from the injected fs, so it's unit-testable.

const nodeFs = require('node:fs');
const nodePath = require('node:path');

const VERSION = 1;
const MAX_CONVERSATIONS = 100; // rolling cap — oldest-updated are pruned beyond this
const TITLE_MAX = 60;

function emptyStore() {
  return { version: VERSION, conversations: [] };
}

/** Derive a short title from the first user message. */
function deriveTitle(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return 'New chat';
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

/**
 * Build a store bound to `filePath`. `fs` is injectable for tests.
 * @param {{ filePath: string, fs?: typeof import('node:fs') }} opts
 */
function createStore({ filePath, fs = nodeFs } = {}) {
  if (!filePath) throw new Error('agentChat store requires a filePath');

  function readAll() {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.conversations)) {
        return emptyStore();
      }
      return { version: VERSION, conversations: parsed.conversations };
    } catch {
      // missing / unreadable / corrupt → start clean (never throw at the caller)
      return emptyStore();
    }
  }

  function writeAll(data) {
    const dir = nodePath.dirname(filePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* dir may already exist */
    }
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  function prune(data) {
    if (data.conversations.length > MAX_CONVERSATIONS) {
      data.conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      data.conversations = data.conversations.slice(0, MAX_CONVERSATIONS);
    }
    return data;
  }

  return {
    /** Conversation summaries, most-recently-updated first. */
    list() {
      const data = readAll();
      return data.conversations
        .map((c) => ({
          id: c.id,
          title: c.title || 'New chat',
          createdAt: c.createdAt || 0,
          updatedAt: c.updatedAt || 0,
          messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
        }))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },

    /** One full conversation (with messages) or null. */
    get(id) {
      const data = readAll();
      return data.conversations.find((c) => c.id === id) || null;
    },

    /** Create + persist a new empty conversation; returns it. */
    create({ id, title } = {}) {
      const data = readAll();
      const now = Date.now();
      const convo = {
        id: id || `c_${now}_${Math.random().toString(36).slice(2, 8)}`,
        title: title || 'New chat',
        createdAt: now,
        updatedAt: now,
        messages: [],
      };
      data.conversations.push(convo);
      writeAll(prune(data));
      return convo;
    },

    /**
     * Append a message to a conversation (creating it if `id` is unknown). Auto-titles from the first
     * user message. Returns the updated conversation.
     * @param {string} id
     * @param {{ role:'user'|'assistant', content:string, meta?:object }} message
     */
    append(id, message) {
      const data = readAll();
      let convo = data.conversations.find((c) => c.id === id);
      const now = Date.now();
      if (!convo) {
        convo = { id: id || `c_${now}`, title: 'New chat', createdAt: now, updatedAt: now, messages: [] };
        data.conversations.push(convo);
      }
      const entry = {
        role: message.role,
        content: String(message.content == null ? '' : message.content),
        ts: now,
      };
      if (message.meta && typeof message.meta === 'object') entry.meta = message.meta;
      convo.messages.push(entry);
      convo.updatedAt = now;
      if ((!convo.title || convo.title === 'New chat') && message.role === 'user') {
        convo.title = deriveTitle(message.content);
      }
      writeAll(prune(data));
      return convo;
    },

    /** Rename a conversation. Returns the conversation or null. */
    rename(id, title) {
      const data = readAll();
      const convo = data.conversations.find((c) => c.id === id);
      if (!convo) return null;
      convo.title = deriveTitle(title);
      convo.updatedAt = Date.now();
      writeAll(data);
      return convo;
    },

    /** Delete a conversation. Returns true when something was removed. */
    remove(id) {
      const data = readAll();
      const before = data.conversations.length;
      data.conversations = data.conversations.filter((c) => c.id !== id);
      const removed = data.conversations.length < before;
      if (removed) writeAll(data);
      return removed;
    },
  };
}

module.exports = { createStore, deriveTitle, VERSION, MAX_CONVERSATIONS };
