'use strict';

// SINGLE SHARED SOURCE for the human-readable relationship choices offered by the Assistant review
// list's editable relationship dropdown (renderer.js). The list is DERIVED FROM the guard vocabulary
// (`FAMILY_REL` in lib/assistantGuards.js) so it can never drift from what the guard + repository
// accept: every option VALUE must be a member of FAMILY_REL, and the guard-derived filter below
// silently drops anything that isn't. "partner" was intentionally removed from FAMILY_REL (from text
// alone a life partner is indistinguishable from a business partner), so it is NEVER offered here.
//
// This module is environment-agnostic (pure data + a filter). lib/assistantJob and the tests require
// it directly; preload.js re-exposes RELATIONSHIP_OPTIONS to the sandboxed renderer over the
// `window.dunbar` bridge (the renderer builds the <select> from it — it can't require lib/ itself).

const { FAMILY_REL } = require('./assistantGuards');

// Ordered, curated, human-readable choices. Each `value` is the canonical guard word persisted to the
// repository (lowercased, exactly as `relOk` expects); `label` is its Title-Case display form. The
// order reads naturally: spouse/partner-type → parents → children → siblings → grandparents →
// extended family. Colloquial duplicates that FAMILY_REL also allows (e.g. "mom"/"dad"/"grandma") are
// deliberately omitted in favour of one canonical form per relationship; a model-detected colloquial
// value is still preserved by the renderer (it injects the detected value as its own option).
const CURATED = [
  ['wife', 'Wife'],
  ['husband', 'Husband'],
  ['spouse', 'Spouse'],
  ['fiance', 'Fiancé'],
  ['fiancee', 'Fiancée'],
  ['girlfriend', 'Girlfriend'],
  ['boyfriend', 'Boyfriend'],
  ['mother', 'Mother'],
  ['father', 'Father'],
  ['parent', 'Parent'],
  ['son', 'Son'],
  ['daughter', 'Daughter'],
  ['child', 'Child'],
  ['sister', 'Sister'],
  ['brother', 'Brother'],
  ['sibling', 'Sibling'],
  ['grandmother', 'Grandmother'],
  ['grandfather', 'Grandfather'],
  ['granddaughter', 'Granddaughter'],
  ['grandson', 'Grandson'],
  ['aunt', 'Aunt'],
  ['uncle', 'Uncle'],
  ['niece', 'Niece'],
  ['nephew', 'Nephew'],
  ['cousin', 'Cousin'],
  ['stepson', 'Stepson'],
  ['stepdaughter', 'Stepdaughter'],
  ['in-law', 'In-law'],
];

// GUARD-DERIVED SAFETY NET: keep only choices whose value is actually in FAMILY_REL, so this list can
// never offer a relationship the guard/repository would reject — and "partner" (absent from
// FAMILY_REL) can never appear. If a curated value is ever removed from FAMILY_REL it simply drops
// out here instead of shipping a broken option.
const RELATIONSHIP_OPTIONS = CURATED
  .filter(([value]) => FAMILY_REL.has(value))
  .map(([value, label]) => ({ value, label }));

module.exports = { RELATIONSHIP_OPTIONS };
