'use strict';

// OPENAI CLOUD provider — a thin wrapper over the BYO (OpenAI-compatible) transport pointed at
// api.openai.com with a Bearer key. Unlike BYO's local-only default, this is DELIBERATELY a cloud
// egress path: the Assistant surfaces it only when a key is found on this Mac (aiKeyScan) and shows a
// data-leaves-your-Mac warning before it can be selected. The key is injected by main.js from the
// scan — it never comes from the renderer or the synced settings.

const byo = require('./byo');

const OPENAI_ENDPOINT = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';

const NO_KEY = {
  available: false,
  reason: 'no-key',
  detail: 'No OpenAI API key found on this Mac. Set OPENAI_API_KEY (or add it to your shell profile), then rescan.',
  cloud: true,
};

/**
 * @param {{ apiKey?: string, model?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [config]
 */
function createProvider(config = {}) {
  const apiKey = config.apiKey || '';
  const model = config.model || DEFAULT_MODEL;
  // allowNonLoopback:true because the whole point of this provider is the cloud endpoint — the UI has
  // already shown (and the user accepted) the egress warning before it can be picked.
  const inner = byo.createProvider({
    endpoint: OPENAI_ENDPOINT,
    model,
    apiKey,
    allowNonLoopback: true,
    fetchImpl: config.fetchImpl,
    timeoutMs: config.timeoutMs,
  });

  return {
    id: 'openai',

    async isAvailable() {
      if (!apiKey) return { ...NO_KEY };
      const a = await inner.isAvailable();
      return { ...a, id: 'openai', cloud: true };
    },

    extract(candidates, options) {
      if (!apiKey) throw new Error('No OpenAI API key configured.');
      return inner.extract(candidates, options);
    },

    extractInfoAnswer(text, requestedFields, options) {
      if (!apiKey) throw new Error('No OpenAI API key configured.');
      return inner.extractInfoAnswer(text, requestedFields, options);
    },

    confirmInfoAnswer(text, field, value, options) {
      if (!apiKey) throw new Error('No OpenAI API key configured.');
      return inner.confirmInfoAnswer(text, field, value, options);
    },

    chat(opts) {
      if (!apiKey) throw new Error('No OpenAI API key configured.');
      return inner.chat(opts);
    },
  };
}

module.exports = { createProvider, OPENAI_ENDPOINT, DEFAULT_MODEL };
