'use strict';

// A tiny in-process async mutex used to SERIALIZE the two things that mutate the live sql.js handle
// against each other:
//   1. MCP writes (create_friend / update_friend) — which round-trip THROUGH the app view via
//      webContents.executeJavaScript, issuing a burst of synchronous appdb.handle() calls; and
//   2. a mid-session full-DB sync (appdb.hydrateFromBytes), which CLOSES the old Database and adopts
//      a brand-new one from the synced bytes.
//
// Both are async and share main's single event loop, so without a mutex a hydrateFromBytes could run
// DURING the await of an in-flight write's executeJavaScript — swapping the db handle out from under a
// half-applied multi-field update (e.g. phone written, then the DB is replaced before the birthday).
// runExclusive() chains callers on a single promise so at most one runs at a time, FIFO.
//
// This is deliberately a module singleton: there is one desktop DB, so one queue guards it. It is NOT
// re-entrant — never call runExclusive() from inside another runExclusive() callback (that self-deadlocks).

let tail = Promise.resolve();

/**
 * Run `fn` with exclusive access to the DB, after any previously-queued work settles. Returns a
 * promise for `fn`'s result. `fn`'s rejection propagates to THIS caller but never wedges the queue
 * (the chain swallows it so the next caller still runs).
 *
 * @template T
 * @param {() => (T | Promise<T>)} fn
 * @returns {Promise<T>}
 */
function runExclusive(fn) {
  const run = tail.then(() => fn());
  // Advance the tail regardless of success/failure so one rejected job can't block the queue forever.
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

module.exports = { runExclusive };
