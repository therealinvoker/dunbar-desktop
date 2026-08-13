'use strict';

// Guards the Connections ▸ Mail row + Contacts write-back relocation in renderer/renderer.js and the
// open-external IPC in main.js. The renderer is a DOM-coupled browser module (no headless entry point),
// so — like importSourcesDefaults.test.js — we assert on the SOURCE of the relevant declarations. Pure
// text checks, so this runs under `node --test` with no Electron/DOM.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const STYLES = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

test('Mail row uses the STANDARD shared checkbox path (renderMailRow(li, checkbox, src))', () => {
  assert.match(
    RENDERER,
    /function renderMailRow\(li, checkbox, src\)/,
    'renderMailRow should take the shared (li, checkbox, src) so it matches the db/Contacts rows',
  );
  assert.match(
    RENDERER,
    /else if \(src\.kind === 'mail'\) renderMailRow\(li, checkbox, src\);/,
    'renderSources should dispatch Mail through the shared checkbox path',
  );
  // The bespoke checkbox-less dispatch (its own <li>) must be gone.
  assert.ok(
    !/renderMailRow\(src\)/.test(RENDERER),
    'the old bespoke renderMailRow(src) call should be removed',
  );
});

test('Mail CATALOG entry drops `steps` (a rich ⓘ replaces the static one-liner)', () => {
  const entry = RENDERER.slice(
    RENDERER.indexOf("id: 'mail'"),
    RENDERER.indexOf("id: 'mail'") + 200,
  );
  assert.ok(!/steps:/.test(entry), 'the Mail catalog entry should not declare a static `steps` string');
});

test('Mail row shows a Ready badge + a compact available-email count', () => {
  assert.match(RENDERER, /badge\('Ready', 'ok'\)/, 'Mail row should reuse the shared green Ready pill');
  assert.match(
    RENDERER,
    /badge\(`\$\{Number\(r\.fullyCached \|\| 0\)\.toLocaleString\(\)\} emails`\)/,
    'Mail row should show the available-email count compactly on the row',
  );
});

test('Mail row shows the email COUNT first, then the Ready pill (swapped order)', () => {
  const countPush = RENDERER.indexOf("badges.push(badge(`${Number(r.fullyCached || 0).toLocaleString()} emails`));");
  const readyPush = RENDERER.indexOf("badges.push(badge('Ready', 'ok'));");
  assert.ok(countPush !== -1 && readyPush !== -1, 'both badges should be pushed');
  assert.ok(countPush < readyPush, 'the email count must be pushed BEFORE the Ready pill (count left, Ready right)');
});

test('Mail row has its own logo (SOURCE_LOGOS.mail + a bundled mail.svg asset)', () => {
  assert.match(
    RENDERER,
    /mail:\s*\{\s*file:\s*'mail\.svg'/,
    'SOURCE_LOGOS should map the mail row to a bundled mail.svg (same convention as the other rows)',
  );
  const svgPath = path.join(__dirname, '..', 'renderer', 'assets', 'logos', 'mail.svg');
  assert.ok(fs.existsSync(svgPath), 'renderer/assets/logos/mail.svg should exist');
  const svg = fs.readFileSync(svgPath, 'utf8');
  assert.match(svg, /viewBox="0 0 24 24"/, 'the mail glyph should use the shared 24×24 viewBox');
  assert.match(svg, /fill="#fff"/, 'the mail glyph should be white-filled to read on the colored tile');
});

test('The ⓘ popover is CLICK-TO-OPEN (pinned) and closes on click-outside/Escape — not hover', () => {
  // Hover-reveal removed from CSS (it dropped the panel while the pointer travelled to it).
  assert.ok(
    !/\.source-info:hover \.info-pop/.test(STYLES),
    'hover should no longer reveal the popover (it must be click-to-open so its buttons stay clickable)',
  );
  assert.match(STYLES, /\.source-info\.open \.info-pop\s*\{/, 'the popover reveals on the pinned .open state');
  // Click toggles; a captured document pointerdown closes on click-outside; Escape closes.
  assert.match(RENDERER, /document\.addEventListener\('pointerdown', onDocPointerDown, true\)/);
  assert.match(RENDERER, /if \(!wrap\.contains\(ev\.target\)\) setOpen\(false\);/);
  assert.match(RENDERER, /if \(e\.key === 'Escape'/);
});

test('Mail row is excluded from the batch-import gate (setActionsEnabled)', () => {
  assert.match(
    RENDERER,
    /c\.dataset\.kind !== 'gcal' && c\.dataset\.kind !== 'mail'/,
    'the Mail opt-in checkbox must not count toward the Import-to-Dunbar batch',
  );
});

test('The Mail ⓘ popover holds the exact required detail copy + the three actions', () => {
  // Live coverage figure (numbers interpolated, not hardcoded).
  assert.match(
    RENDERER,
    /Dunbar can read \$\{full\.toLocaleString\(\)\} of ~\$\{known\.toLocaleString\(\)\} emails already on this Mac \(~\$\{pct\}%\)\./,
  );
  assert.ok(
    RENDERER.includes(
      'This counts mail already synced to this Mac by Apple Mail — which can be fewer than everything on Gmail.',
    ),
    'the caveat line should be present',
  );
  assert.ok(
    RENDERER.includes(
      'To download more of your mail locally, set Gmail’s folder size limits to “Do not limit”, then open Mail and let it finish syncing.',
    ),
    'the download-more guidance should be present',
  );
  for (const label of ['Gmail: don’t limit folder size', 'Gmail: show All Mail in IMAP', 'Manage accounts in System Settings', 'Open Mail']) {
    assert.ok(RENDERER.includes(label), `action "${label}" should be present`);
  }
  // The detail must be built INTO the ⓘ (mailInfoContent → infoAffordance), not left on the row.
  assert.match(RENDERER, /function mailInfoContent\(r\)/);
  assert.match(RENDERER, /li\.append\(infoAffordance\(mailInfoContent\(r\)\)\);/);
});

test('The ⓘ popover lists connected accounts (addresses w/ truthful Gmail-account fallback)', () => {
  assert.match(RENDERER, /function mailAccountsBlock\(r\)/, 'an accounts-list builder should exist');
  assert.match(RENDERER, /const accountsBlock = mailAccountsBlock\(r\);/, 'mailInfoContent should include the accounts block');
  // Real identity when resolvable, otherwise a truthful fallback label.
  assert.match(RENDERER, /a\.address \? a\.address : \(a && a\.isGmail \? 'Gmail account' : 'Mail account'\)/);
  assert.match(RENDERER, /Reading these \$\{accounts\.length\} accounts:/);
});

test('The Internet Accounts deep-link is wired + passes the open-external allowlist', () => {
  assert.ok(
    RENDERER.includes("const INTERNET_ACCOUNTS_URL = 'x-apple.systempreferences:com.apple.Internet-Accounts-Settings.extension';"),
    'the verified Internet Accounts deep-link constant should be present',
  );
  assert.match(RENDERER, /window\.dunbar\.openExternal\(INTERNET_ACCOUNTS_URL\)/, 'the action should open the deep-link via openExternal');
});

test('Gmail deep-links are account-agnostic (no /u/0/) and use the correct settings fragments', () => {
  assert.ok(
    RENDERER.includes("const GMAIL_IMAP_SETTINGS_URL = 'https://mail.google.com/mail/#settings/fwdandpop';"),
    'the folder-size link should omit the /u/0/ account index so it opens the signed-in account',
  );
  assert.ok(
    RENDERER.includes("const GMAIL_LABELS_SETTINGS_URL = 'https://mail.google.com/mail/#settings/labels';"),
    'the All-Mail/labels link should omit the /u/0/ account index',
  );
  assert.ok(!/mail\.google\.com\/mail\/u\/0\/#settings/.test(RENDERER), 'no /u/0/-pinned Gmail settings link should remain');
});

test('The Gmail/Mail actions are wired to the external-open + open-mail IPC', () => {
  assert.match(RENDERER, /window\.dunbar\.openExternal\(GMAIL_IMAP_SETTINGS_URL\)/);
  assert.match(RENDERER, /window\.dunbar\.openExternal\(GMAIL_LABELS_SETTINGS_URL\)/);
  assert.match(RENDERER, /window\.dunbar\.openMailApp\(\)/);
});

test('main.js open-external allowlist now also admits the System Settings (Internet Accounts) scheme', () => {
  assert.match(MAIN, /ipcMain\.handle\('open-external'/, 'the open-external IPC handler must exist');
  assert.match(
    MAIN,
    /\/\^\(https\?\|mailto\|x-apple\\\.systempreferences\):\/i/,
    'open-external must allowlist http/https/mailto + x-apple.systempreferences (for Internet Accounts)',
  );
  assert.match(MAIN, /ipcMain\.handle\('open-mail-app'/, 'the open-mail-app IPC handler must exist');
});

test('Contacts write-back opt-in now rides ON the Contacts row (relocated, not a new setting)', () => {
  assert.match(RENDERER, /function contactsWritebackControl\(\)/, 'the inline write-back control helper should exist');
  assert.ok(RENDERER.includes('Let Dunbar update my Contacts'), 'the write-back label copy is preserved');
  // Same persistence/behaviour: still routed through the existing toggle handler.
  assert.match(RENDERER, /onToggleContactsWriteback\(cb\.checked\)/);
  // The old separate sub-block + its bespoke glyph must be gone.
  assert.ok(!/function renderContactsWritebackBlock\(/.test(RENDERER), 'the old write-back sub-block should be removed');
  assert.ok(!/function dunbarRingGlyph\(/.test(RENDERER), 'the old write-back ring glyph should be removed');
  // It is appended into the Contacts row's controls group (a secondary control), not a full-width block.
  assert.match(RENDERER, /const controls = \[contactsWritebackControl\(\)\];/);
});

test('CSS backs the new inline controls (.wb-inline, .wb-status, .mail-info-actions) and drops dead rules', () => {
  assert.match(STYLES, /\.wb-inline\s*\{/, '.wb-inline should be styled');
  assert.match(STYLES, /\.wb-status\s*\{/, '.wb-status should be styled (unscoped, since the sub-block is gone)');
  assert.match(STYLES, /\.mail-info-actions\s*\{/, 'the Mail ⓘ action row should be styled');
  assert.ok(!/\.contacts-writeback\s*\{/.test(STYLES), 'the dead .contacts-writeback rules should be removed');
});
