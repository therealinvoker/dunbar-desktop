'use strict';

// APPLE FOUNDATION MODELS provider (WS-D) — the default, bundled provider. It wraps the native
// `fm-extractor` Swift helper (native/fm-helper), reusing lib/fmHelper for path resolution +
// the `--availability` probe, and implementing the REAL `--jsonl` streaming extraction here via the
// shared jsonlStream reader (WS-A left fmHelper.runJsonl as a throwing WS-E seam; the provider is
// where it comes alive).
//
// Protocol (see native/fm-helper/Sources/fm-extractor/main.swift):
//   spawn `fm-extractor --jsonl`; write one {"id","text"} JSON line per candidate to stdin;
//   read one {"id","ok","extraction","ms"} JSON line per candidate from stdout (logs go to stderr).
//
// The child_process is injectable (`spawnImpl`) and the binary path overridable (`binaryPath`) so
// the streaming reader is unit-testable without the real, hardware-gated model — see
// test/modelProviders.test.js.

const { spawn } = require('node:child_process');
const fmHelper = require('../fmHelper');
const { streamJsonl, normalizeInfoLine } = require('./jsonlStream');

/** Serialize one info-mode candidate to its stdin line: {id, text, fields[]} (the requested fields). */
function serializeInfoCandidate(c) {
  return `${JSON.stringify({
    id: String(c.id),
    text: String(c.text || ''),
    fields: Array.isArray(c.fields) ? c.fields : [],
  })}\n`;
}

/**
 * Stream `candidates` through `fm-extractor --jsonl`, resolving one result per candidate in INPUT
 * ORDER. This is the real implementation of the JSONL path WS-A stubbed in fmHelper.runJsonl.
 * @param {Array<{id, text}>} candidates
 * @param {{ binaryPath?: string, spawnImpl?: typeof spawn, onResult?: (r)=>void, signal?: AbortSignal }} [o]
 */
function runJsonl(candidates, {
  binaryPath = fmHelper.resolveBinaryPath(),
  spawnImpl = spawn,
  onResult,
  signal,
  pause,
  ownerName = '',
} = {}) {
  // `--owner <name>` tells the helper WHO the user is, so its prompt preamble can treat vocatives
  // addressed to that name as the user (and never as a contact's relative). Omitted when unknown; an
  // older helper build ignores the unknown flag + its value, so this is always safe to pass.
  const args = ownerName ? ['--jsonl', '--owner', ownerName] : ['--jsonl'];
  return streamJsonl(binaryPath, args, candidates, { spawnImpl, onResult, signal, pause });
}

/**
 * Stream one-or-more TEXT-BACK replies through `fm-extractor --info-jsonl`, resolving one info-guess
 * result per reply in INPUT ORDER. Uses the info-response serializer (carries the requested `fields`)
 * + `normalizeInfoLine` (expects `{id, ok, info}` lines). An older helper build that predates the
 * `--info-jsonl` mode produces no matching lines, so results come back `no-output` → null guess →
 * graceful (no proposal). Requires the native binary to be rebuilt (npm run build:fm-helper).
 * @param {Array<{id, text, fields?}>} candidates
 */
function runInfoJsonl(candidates, {
  binaryPath = fmHelper.resolveBinaryPath(),
  spawnImpl = spawn,
  signal,
} = {}) {
  return streamJsonl(binaryPath, ['--info-jsonl'], candidates, {
    spawnImpl,
    signal,
    serialize: serializeInfoCandidate,
    normalize: normalizeInfoLine,
  });
}

/**
 * Build the Apple FM provider instance.
 * @param {{ binaryPath?: string, spawnImpl?: typeof spawn,
 *           checkAvailability?: typeof fmHelper.checkAvailability }} [config]
 */
function createProvider(config = {}) {
  const binaryPath = config.binaryPath || fmHelper.resolveBinaryPath();
  const spawnImpl = config.spawnImpl || spawn;
  const checkAvailability = config.checkAvailability || fmHelper.checkAvailability;

  return {
    id: 'apple-fm',

    async isAvailable() {
      // fmHelper.checkAvailability already returns { available, reason, detail, enableSteps } and
      // never throws — its shape is a superset of the provider contract, so pass it through.
      return checkAvailability({ binaryPath, spawnImpl });
    },

    async extract(candidates, { onProgress, signal, pause, identity } = {}) {
      const list = Array.isArray(candidates) ? candidates : [];
      if (list.length === 0) return [];
      let processed = 0;
      const total = list.length;
      return runJsonl(list, {
        binaryPath,
        spawnImpl,
        signal,
        pause,
        ownerName: identity && identity.displayName ? String(identity.displayName).trim() : '',
        onResult: (result) => {
          processed += 1;
          if (typeof onProgress === 'function') {
            // `index`/`extraction` are ADDITIVE (existing processed/total/id/result unchanged): they
            // let assistantJob guard THIS candidate's result for a live "teaser" without re-keying by
            // id (ids collide across sources). Results stream in input order, so index = processed-1.
            onProgress({
              processed,
              total,
              index: processed - 1,
              id: result.id,
              extraction: result && result.ok ? result.extraction : null,
              result,
            });
          }
        },
      });
    },

    /**
     * TEXT-BACK info extraction for ONE reply via the native `--info-jsonl` mode. Returns a
     * structured guess ({ email?, phone?, mailing_address?, birthday? }) or null. Every value is
     * re-validated downstream (infoAnswerExtract) before it can become a proposal.
     * @param {string} text  the friend's reply
     * @param {string[]} [requestedFields]  restrict extraction to these fields
     * @param {{ signal?: AbortSignal }} [opts]
     */
    async extractInfoAnswer(text, requestedFields, { signal } = {}) {
      const reply = String(text || '').trim();
      if (!reply) return null;
      const fields = Array.isArray(requestedFields) && requestedFields.length ? requestedFields : [];
      const results = await runInfoJsonl([{ id: '0', text: reply, fields }], {
        binaryPath,
        spawnImpl,
        signal,
      });
      const r = Array.isArray(results) ? results[0] : null;
      return r && r.ok && r.info ? r.info : null;
    },
  };
}

module.exports = {
  runJsonl,
  runInfoJsonl,
  serializeInfoCandidate,
  createProvider,
};
