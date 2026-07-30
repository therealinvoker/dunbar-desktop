'use strict';

// Allow-list predicate for mail WEB-COMPOSE URLs — pure + unit-testable, no Electron.
//
// The embedded app view (dunbar-app on desktop) opens a Gmail/Outlook "compose" URL when the user
// picks one of those clients from the email picker (see dunbar-app's email-client.ts:
// buildGmailComposeUrl / buildOutlookComposeUrl). Those are http(s) URLs, which are normally treated
// as IN-APP navigation and NOT forwarded to the OS. This predicate identifies ONLY the two compose
// endpoints so main.js can open them in the OS default browser (shell.openExternal) while leaving all
// other http(s) navigation untouched. It is deliberately NARROW: it never matches Gmail/Outlook in
// general — only their compose entry points — so it can't become a broad "open every https link
// externally" escape hatch.
//
// Matched:
//   - Gmail web compose:   https://mail.google.com/mail/...?view=cm...       (Gmail's compose-new-mail)
//   - Outlook (work/school): https://outlook.office.com/mail/deeplink/compose?...
//   - Outlook (personal):    https://outlook.live.com/mail/deeplink/compose?...

const COMPOSE_MATCHERS = [
  (u) =>
    u.hostname === 'mail.google.com' &&
    u.pathname.startsWith('/mail') &&
    u.searchParams.get('view') === 'cm',
  (u) =>
    u.hostname === 'outlook.office.com' && u.pathname.startsWith('/mail/deeplink/compose'),
  (u) =>
    u.hostname === 'outlook.live.com' && u.pathname.startsWith('/mail/deeplink/compose'),
];

/** True when `rawUrl` is one of the allow-listed Gmail/Outlook web-compose endpoints. */
function isMailComposeUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  return COMPOSE_MATCHERS.some((match) => {
    try {
      return match(u);
    } catch {
      return false;
    }
  });
}

module.exports = { isMailComposeUrl };
