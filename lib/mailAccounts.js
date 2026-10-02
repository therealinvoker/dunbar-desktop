'use strict';

// Pure helpers for choosing WHICH macOS Mail account message_circle emails are sent FROM. Listing the
// real accounts is a main-side AppleScript read (needs Mail Automation); this module only decides a
// sensible DEFAULT sender from a list of addresses — preferring a personal account over a work /
// corporate one — so that logic is unit-tested without touching Mail. See main.js (resolveMailFromAccount)
// for how the derived default combines with the user's explicit choice (lib/mcpServer SETTING_MAIL_FROM_ACCOUNT).

// Common consumer email providers. An address on one of these is treated as "personal"; anything else
// (a company domain) is treated as work and only chosen as a last resort.
const PERSONAL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'aol.com',
  'gmx.com',
  'fastmail.com',
]);

/** The lowercased domain of an email address, or '' when it has no `@`. */
function domainOf(address) {
  const s = typeof address === 'string' ? address.trim().toLowerCase() : '';
  const at = s.lastIndexOf('@');
  return at >= 0 ? s.slice(at + 1) : '';
}

/** True when `address` is on a known consumer email provider (see PERSONAL_DOMAINS). */
function isPersonalAddress(address) {
  return PERSONAL_DOMAINS.has(domainOf(address));
}

/**
 * Choose a default "send from" address from the user's Mail accounts, preferring a personal account
 * over a work/corporate one. Returns the chosen address, or '' when the list has no clearly-personal
 * account (the caller then leaves Mail's own default account, rather than silently picking a work one).
 *
 * @param {string[]} addresses the email addresses of the user's Mail accounts
 * @returns {string}
 */
function pickDefaultSenderAccount(addresses) {
  const list = Array.isArray(addresses)
    ? addresses.map((a) => (typeof a === 'string' ? a.trim() : '')).filter(Boolean)
    : [];
  if (list.length === 0) return '';
  const personal = list.find(isPersonalAddress);
  return personal || '';
}

module.exports = { PERSONAL_DOMAINS, domainOf, isPersonalAddress, pickDefaultSenderAccount };
