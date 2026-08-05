'use strict';

// Content digest of a `/sync-snapshot.json` body — the DESKTOP mirror of dunbar-app's
// `snapshotDigest` in `src/lib/full-db-wire.ts`.
//
// WHY a mirror rather than a shared module: the desktop is plain Node and can't import the phone's TS,
// exactly as `readSnapshotJson` mirrors the app's `readLocalSnapshotJson`. The two implementations MUST
// agree byte-for-byte, because the whole point is that the phone can compare a digest computed HERE with
// one it computed THERE and conclude "identical body". Both suites pin the algorithm against the same
// shared vectors (`test/snapshotDigest.test.js` here, `src/lib/full-db-wire.test.ts` there) so a drift
// fails loudly in CI. And if one ever did drift undetected, it shows up as a permanent digest MISMATCH
// (→ a full transfer, i.e. today's behaviour), never as a false "unchanged" — a lost optimisation, not
// lost data.
//
// Both sides hash the DECODED JS string (UTF-16 code units via charCodeAt) and fold in `text.length`, so
// the desktop must digest the string `readSnapshotJson()` returns — NOT the utf8 Buffer it is later
// serialized into. `Math.imul` keeps the multiply in 32-bit integer space (matching Hermes on the phone)
// instead of drifting into floats.

/**
 * Version of the DIGEST ALGORITHM (distinct from the snapshot envelope's SYNC_SNAPSHOT_VERSION). Sent as
 * `dv` alongside every served digest so a phone only ever compares digests produced by the same
 * algorithm it runs locally; on a mismatch the phone ignores the digest and does a full transfer. Bump
 * this if {@link snapshotDigest} ever changes. Kept in lockstep with dunbar-app's
 * `SNAPSHOT_DIGEST_VERSION`.
 */
const SNAPSHOT_DIGEST_VERSION = 1;

/**
 * Two independent 32-bit FNV-1a-style accumulators over ONE pass, concatenated to 64 bits, with the
 * character length folded in so a same-hash body of a different size can never match. Deliberately not a
 * cryptographic hash — it guards a performance short-circuit against ACCIDENTAL collision, not an
 * adversary (the payload rides the trusted, token-guarded LAN channel). ~18ms over a 17.7MB body.
 *
 * @param {string} text the snapshot JSON body, as a JS string
 * @returns {string} e.g. `95615865-54f82509-10ec00b`
 */
function snapshotDigest(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}-${text.length.toString(16)}`;
}

module.exports = { SNAPSHOT_DIGEST_VERSION, snapshotDigest };
