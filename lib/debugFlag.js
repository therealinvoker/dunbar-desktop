'use strict';

// Single source of truth for the DUNBAR_DEBUG verbose-logging flag.
//
// The assistant/sweep diagnostics ([assistant]/[textback]/[vcard] gate + count lines in main.js) and
// the app-side [linkedin-geo] resolve trace are OFF by default so a normal `npm start` stays quiet.
// Turn them on for a session with `DUNBAR_DEBUG=1 npm start` (also accepts `true`; unset/empty/`0`/
// `false` = off). Read on the MAIN process here, and mirrored into the embedded app view by
// preload-app.js as `globalThis.__dunbarDebug` (the Expo Web bundle can't read process.env at runtime).
// Only VERBOSE diagnostics are gated — genuine error logging (console.warn/console.error) stays on.

/** True when DUNBAR_DEBUG is set to a truthy value (anything other than unset/empty/"0"/"false"). */
function isDebugEnabled() {
  const v = process.env.DUNBAR_DEBUG;
  return typeof v === 'string' && v !== '' && v !== '0' && v.toLowerCase() !== 'false';
}

module.exports = { isDebugEnabled };
