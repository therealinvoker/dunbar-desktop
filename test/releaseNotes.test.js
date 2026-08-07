'use strict';

// Unit tests for lib/releaseNotes.js — the shared formatter behind the desktop update dialog's
// "What's new" text and the generator's releaseNotes string. Covers the exact decisions main.js
// makes in promptInstallDownloadedUpdate: which source wins (feed vs bundled), version-gated
// fallback, grouped bullet formatting, and the per-version deep link used by "See what's new".

const test = require('node:test');
const assert = require('node:assert');

const {
  releasesUrlFor,
  formatHighlightsText,
  resolveNotesText,
  selectTopHighlights,
} = require('../lib/releaseNotes');

test('releasesUrlFor: anchors to the version, or the bare page when unknown', () => {
  assert.equal(releasesUrlFor('1.4.14'), 'https://thedunbar.app/releases#1.4.14');
  assert.equal(releasesUrlFor(''), 'https://thedunbar.app/releases');
  assert.equal(releasesUrlFor(undefined), 'https://thedunbar.app/releases');
});

test('formatHighlightsText: groups new→improved→fixed with bullets, omits empty groups', () => {
  const text = formatHighlightsText([
    { type: 'fixed', text: 'A bug' },
    { type: 'new', text: 'A feature' },
    { type: 'improved', text: 'A speedup' },
  ]);
  assert.equal(text, 'New\n• A feature\n\nImproved\n• A speedup\n\nFixed\n• A bug');
});

test('formatHighlightsText: empty/invalid input yields an empty string', () => {
  assert.equal(formatHighlightsText([]), '');
  assert.equal(formatHighlightsText(null), '');
  assert.equal(formatHighlightsText([{ type: 'new', text: '   ' }]), '');
});

test('selectTopHighlights: orders new→improved→fixed and caps the total', () => {
  const picked = selectTopHighlights(
    [
      { type: 'fixed', text: 'f1' },
      { type: 'new', text: 'n1' },
      { type: 'improved', text: 'i1' },
      { type: 'new', text: 'n2' },
    ],
    3,
  );
  assert.deepEqual(picked.map((h) => h.text), ['n1', 'n2', 'i1']);
});

test('resolveNotesText: prefers the feed (UpdateInfo.releaseNotes) verbatim', () => {
  const text = resolveNotesText({ version: '1.4.14', releaseNotes: 'New\n• From the feed' }, {
    version: '1.4.14',
    notesText: 'New\n• From local',
  });
  assert.equal(text, 'New\n• From the feed');
});

test('resolveNotesText: falls back to bundled notes ONLY when the version matches', () => {
  const local = { version: '1.4.14', notesText: 'New\n• Local notes' };
  assert.equal(resolveNotesText({ version: '1.4.14' }, local), 'New\n• Local notes');
  // Version mismatch → do not show stale local notes.
  assert.equal(resolveNotesText({ version: '1.5.0' }, local), '');
});

test('resolveNotesText: formats bundled highlights when notesText is absent', () => {
  const local = { version: '1.4.14', highlights: [{ type: 'new', text: 'Local feature' }] };
  assert.equal(resolveNotesText({ version: '1.4.14' }, local), 'New\n• Local feature');
});

test('resolveNotesText: nothing available → empty string (dialog shows plain message)', () => {
  assert.equal(resolveNotesText({ version: '1.4.14' }, null), '');
  assert.equal(resolveNotesText(null, null), '');
});
