'use strict';

// The Dunbar App Store listing — the SINGLE source of truth for the URL the left-rail invite encodes
// (QR when unpaired) and copies to the clipboard (Share Dunbar badge once paired).
//
// LOCALE-NEUTRAL on purpose: `https://apps.apple.com/app/id<appId>` (no `/us/` or `/<lang>/` segment),
// so Apple redirects a scanner to their OWN storefront/locale rather than pinning everyone to one
// country. Kept in lib/ (node-requireable) so main (QR generation) and preload (exposed to the
// sandboxed renderer) share one constant that can't drift, and so it's unit-testable under `node --test`.

/** The App Store numeric id for the Dunbar iOS app. */
const APP_STORE_APP_ID = '6785679511';

/** Locale-neutral App Store listing URL. Apple redirects to the scanner's own storefront. */
const APP_STORE_URL = `https://apps.apple.com/app/id${APP_STORE_APP_ID}`;

module.exports = {
  APP_STORE_APP_ID,
  APP_STORE_URL,
};
