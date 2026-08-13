'use strict';

// Unit tests for lib/mailStore.js — version-folder globbing (V* drift), mailbox URL classification,
// and the `.emlx` filesystem indexer. Uses a SYNTHETIC store built under a temp dir; never the real
// ~/Library/Mail.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  findActiveVersionDir,
  accountFolders,
  indexAccountEmlx,
  accountUuidFromUrl,
  mailboxLeaf,
  isExcludedMailbox,
  isAllMail,
  isSentMailbox,
  isVersionDirName,
} = require('../lib/mailStore');

function tmpMailRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dunbar-mail-'));
}

test('isVersionDirName: matches V<digits> only', () => {
  assert.ok(isVersionDirName('V10'));
  assert.ok(isVersionDirName('V8'));
  assert.ok(!isVersionDirName('MailData'));
  assert.ok(!isVersionDirName('V10x'));
});

test('mailbox URL helpers: uuid, leaf, all-mail/sent/excluded classification', () => {
  const allMail = 'imap://ACCT-UUID/%5BGmail%5D/All%20Mail';
  assert.strictEqual(accountUuidFromUrl(allMail), 'ACCT-UUID');
  assert.strictEqual(mailboxLeaf(allMail), 'all mail');
  assert.ok(isAllMail(allMail));
  assert.ok(isSentMailbox('imap://U/%5BGmail%5D/Sent%20Mail'));
  assert.ok(isExcludedMailbox('imap://U/%5BGmail%5D/Spam'));
  assert.ok(isExcludedMailbox('imap://U/%5BGmail%5D/Trash'));
  assert.ok(isExcludedMailbox('imap://U/Drafts'));
  assert.ok(isExcludedMailbox('imap://U/%5BSuperhuman%5D/Muted'));
  assert.ok(!isExcludedMailbox(allMail));
  assert.ok(!isExcludedMailbox('imap://U/INBOX'));
});

test('findActiveVersionDir: picks the HIGHEST V<n> that has an Envelope Index', () => {
  const root = tmpMailRoot();
  // V8 has no Envelope Index; V10 does; V11 exists but WITHOUT an Envelope Index → skipped.
  fs.mkdirSync(path.join(root, 'V8'));
  fs.mkdirSync(path.join(root, 'V10', 'MailData'), { recursive: true });
  fs.writeFileSync(path.join(root, 'V10', 'MailData', 'Envelope Index'), 'x');
  fs.mkdirSync(path.join(root, 'V11', 'MailData'), { recursive: true });

  const active = findActiveVersionDir(root);
  assert.ok(active, 'found an active version dir');
  assert.strictEqual(active.version, 10);
  assert.ok(active.envelopeIndexPath.endsWith(path.join('V10', 'MailData', 'Envelope Index')));
});

test('findActiveVersionDir: no ~/Library/Mail or no Envelope Index → null (Mail.app unused)', () => {
  assert.strictEqual(findActiveVersionDir(path.join(os.tmpdir(), 'definitely-not-there-xyz')), null);
  const root = tmpMailRoot();
  fs.mkdirSync(path.join(root, 'V10')); // no MailData/Envelope Index
  assert.strictEqual(findActiveVersionDir(root), null);
});

test('accountFolders + indexAccountEmlx: index full vs partial by ROWID, recursively', () => {
  const root = tmpMailRoot();
  const vdir = path.join(root, 'V10');
  fs.mkdirSync(path.join(vdir, 'MailData'), { recursive: true });
  fs.writeFileSync(path.join(vdir, 'MailData', 'Envelope Index'), 'x');
  const acct = path.join(vdir, 'ACCT-UUID', 'INBOX.mbox', 'BOX', 'Data', '3', '4', 'Messages');
  fs.mkdirSync(acct, { recursive: true });
  fs.writeFileSync(path.join(acct, '100.emlx'), 'a');
  fs.writeFileSync(path.join(acct, '101.emlx'), 'b');
  fs.writeFileSync(path.join(acct, '102.partial.emlx'), 'c');

  const folders = accountFolders(vdir);
  assert.deepStrictEqual(folders.map((f) => f.uuid), ['ACCT-UUID']);

  const idx = indexAccountEmlx(folders[0].dir);
  assert.deepStrictEqual([...idx.full.keys()].sort((a, b) => a - b), [100, 101]);
  assert.ok(idx.partial.has(102));
  assert.ok(!idx.full.has(102), 'a .partial.emlx is never counted as a full body');
});
