'use strict';

// Unit tests for the mail web-compose allow-list predicate. Pure — no Electron. Verifies it matches
// ONLY the Gmail/Outlook compose endpoints the app view opens, and rejects every other http(s) URL
// (so it can never become a broad "open all https externally" hatch) and every non-URL input.

const test = require('node:test');
const assert = require('node:assert');

const { isMailComposeUrl } = require('../lib/mailCompose');

test('matches the Gmail web-compose URL (view=cm)', () => {
  const url =
    'https://mail.google.com/mail/?view=cm&fs=1&to=jane%40example.com&su=Hi&body=Hello';
  assert.equal(isMailComposeUrl(url), true);
});

test('matches the Outlook (work/school) web-compose URL', () => {
  const url =
    'https://outlook.office.com/mail/deeplink/compose?to=jane%40example.com&subject=Hi&body=Hello';
  assert.equal(isMailComposeUrl(url), true);
});

test('matches the Outlook (personal) web-compose URL', () => {
  const url =
    'https://outlook.live.com/mail/deeplink/compose?to=jane%40example.com&subject=Hi';
  assert.equal(isMailComposeUrl(url), true);
});

test('rejects the Gmail inbox (no compose view)', () => {
  assert.equal(isMailComposeUrl('https://mail.google.com/mail/u/0/#inbox'), false);
});

test('rejects the Outlook inbox (not the compose deep link)', () => {
  assert.equal(isMailComposeUrl('https://outlook.office.com/mail/inbox'), false);
});

test('rejects unrelated https URLs', () => {
  assert.equal(isMailComposeUrl('https://example.com/mail/deeplink/compose'), false);
  assert.equal(isMailComposeUrl('https://mail.google.com.evil.com/mail/?view=cm'), false);
  assert.equal(isMailComposeUrl('https://thedunbar.app/'), false);
});

test('rejects custom schemes and the loopback app origin', () => {
  assert.equal(isMailComposeUrl('mailto:jane@example.com'), false);
  assert.equal(isMailComposeUrl('imessage:jane@example.com'), false);
  assert.equal(isMailComposeUrl('http://127.0.0.1:51234/'), false);
});

test('rejects non-URL / empty / nullish input without throwing', () => {
  assert.equal(isMailComposeUrl(''), false);
  assert.equal(isMailComposeUrl('not a url'), false);
  assert.equal(isMailComposeUrl(null), false);
  assert.equal(isMailComposeUrl(undefined), false);
});
