'use strict';

// DETERMINISTIC, SINGLE-SOURCE touchpoint ids for the desktop self-update poll.
//
// WHY this exists (see dunbar-app/docs/paired-sync-plan.md §7.1): the phone↔desktop merge
// (`db-merge.ts` `mergeTouchpoints`) unions touchpoints BY `id`. A touchpoint that Dunbar derives
// from a source message (an iMessage / WhatsApp interaction) must therefore get an id that is a
// pure function of the interaction itself — NOT a random uuid — so the same real interaction always
// collapses to ONE row under the union instead of double-counting. The desktop is the designated,
// single-source interaction miner; the phone does not independently mine the same messages. Even so,
// a deterministic id is the belt-and-suspenders contract that keeps the union idempotent.
//
// Contract: id = `tp_` + sha1_hex(`${source}:${guid}`), where
//   * `source` is the miner's source tag ('imessage' | 'whatsapp' | 'calendar' | 'contacts'), and
//   * `guid` is the source message's STABLE identifier — the iMessage `message.guid` / WhatsApp
//     `ZSTANZAID` when present (globally stable across devices), falling back to the per-DB ROWID.
// Same (source, guid) ⇒ same id, always; a different guid ⇒ a different id. Centralized here so the
// scheme is obvious, reusable, and unit-testable in isolation.

const crypto = require('node:crypto');

/**
 * The deterministic touchpoint id for an interaction derived from `source` message `guid`.
 * Stable hash — the same input always yields the same id; different guids yield different ids.
 *
 * @param {string} source  the miner source tag, e.g. 'imessage' | 'whatsapp'
 * @param {string|number} guid  the source message's stable identifier (message guid / stanza id /
 *                               ROWID). Coerced to a string; `${source}:${guid}` is the hashed key.
 * @returns {string} the `tp_<sha1hex>` touchpoint id
 */
function touchpointIdFor(source, guid) {
  const key = `${String(source)}:${String(guid)}`;
  return `tp_${crypto.createHash('sha1').update(key, 'utf8').digest('hex')}`;
}

module.exports = { touchpointIdFor };
