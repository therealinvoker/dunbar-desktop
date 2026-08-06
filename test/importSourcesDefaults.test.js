'use strict';

// Guards the desktop import-sources panel defaults in renderer/renderer.js. The renderer is a
// DOM-coupled browser module (no pure catalog/default helper to import headless), so we assert on the
// source of the relevant declarations instead: (1) Contacts defaults CHECKED like the other FDA-gated
// sources, and (2) the Contacts write-back note copy reads the current, shortened line. Pure text
// checks, so this runs under `node --test` with no Electron/DOM.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('Contacts defaults to CHECKED (contactsSelected initializes true)', () => {
  const selectsContactsByDefault = /let\s+contactsSelected\s*=\s*true\s*;/.test(RENDERER);
  const staleUncheckedDefault = /let\s+contactsSelected\s*=\s*false\s*;/.test(RENDERER);

  assert.strictEqual(selectsContactsByDefault, true, 'contactsSelected should default to true');
  assert.strictEqual(staleUncheckedDefault, false, 'contactsSelected should not default to false');
});

test('Contacts write-back note uses the current shortened copy', () => {
  const hasNewCopy = RENDERER.includes('Your edits sync to Contacts automatically.');
  const hasPrevCopy = RENDERER.includes(
    'Updates only friend information you edit in Dunbar to your Apple Contacts.',
  );
  const hasOldCopy = RENDERER.includes('Mac only. Updates only the name, phone, email, and address');

  assert.strictEqual(hasNewCopy, true, 'the new one-line Contacts write-back copy should be present');
  assert.strictEqual(hasPrevCopy, false, 'the previous long Contacts write-back copy should be removed');
  assert.strictEqual(hasOldCopy, false, 'the original verbose Contacts write-back copy should be removed');
});
