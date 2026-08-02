'use strict';

// vCARD PARSER (pure, dependency-free) — turn a shared iPhone contact card (.vcf / `public.vcard`,
// vCard 3.0 or 4.0) into the four requestable `InfoField`s the text-back review pipeline already
// understands (mailing_address, birthday, email, phone) plus the display name. Deliberately small and
// side-effect-free so it unit-tests without any driver: `extractVcardFields(text)` is the one entry
// point the sweep calls; the parsed values are then RE-VALIDATED by the same
// `infoAnswerExtract` validators, so nothing malformed becomes a proposal.
//
// Multi-value handling: a card often carries several TEL/EMAIL/ADR lines. We pick ONE per field with a
// stable preference (an explicit PREF wins; then a sensible TYPE order — mobile/home; then the first),
// mirroring how a person would read the card. Line folding (RFC 6350 §3.2), the `item1.` grouping
// prefix, quoted-printable-free text escaping (\n \, \; \\), and the `tel:`/`mailto:` value prefixes
// are all handled.

/** Split `str` on every UNescaped `sep`, so an escaped `\;`/`\,` inside a value stays intact. */
function splitUnescaped(str, sep) {
  const out = [];
  let cur = '';
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      cur += ch + str[i + 1];
      i += 1;
      continue;
    }
    if (ch === sep) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** Unescape vCard TEXT escaping: `\n`/`\N` → newline; `\,` `\;` `\\` → the literal char. */
function unescapeText(value) {
  return String(value == null ? '' : value).replace(/\\([\\,;nN])/g, (_m, c) =>
    c === 'n' || c === 'N' ? '\n' : c,
  );
}

/**
 * Unfold folded content lines (a CRLF followed by a single space/tab continues the previous line —
 * RFC 6350 §3.2) and return the non-empty logical lines.
 */
function unfoldLines(text) {
  const raw = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const unfolded = raw.replace(/\n[ \t]/g, '');
  return unfolded.split('\n').filter((l) => l.trim() !== '');
}

/**
 * Parse a raw vCard into flat property records: `{ name, types:[UPPER], pref:boolean, value:string }`.
 * Strips the `item1.` grouping prefix, uppercases the property name + TYPE values, and treats both the
 * modern `PREF=1` param and the legacy bare/`TYPE=PREF` form as preferred. BEGIN/END/VERSION are
 * dropped. Returns [] when the text carries no usable properties.
 */
function parseVcard(text) {
  const props = [];
  for (const line of unfoldLines(text)) {
    const colon = indexOfUnescaped(line, ':');
    if (colon === -1) continue;
    const left = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const segments = splitUnescaped(left, ';');
    let name = (segments[0] || '').trim();
    const dot = name.indexOf('.');
    if (dot !== -1) name = name.slice(dot + 1); // strip a `group.` prefix (e.g. item1.TEL)
    name = name.toUpperCase();
    if (!name || name === 'BEGIN' || name === 'END' || name === 'VERSION') continue;

    const types = [];
    let pref = false;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i];
      const eq = param.indexOf('=');
      if (eq === -1) {
        const bare = param.trim().toUpperCase();
        if (bare === 'PREF') pref = true;
        else if (bare) types.push(bare);
        continue;
      }
      const key = param.slice(0, eq).trim().toUpperCase();
      const val = param.slice(eq + 1).trim();
      if (key === 'PREF') pref = true;
      else if (key === 'TYPE') {
        for (const t of val.split(',')) {
          const up = t.trim().toUpperCase();
          if (up === 'PREF') pref = true;
          else if (up) types.push(up);
        }
      }
    }
    props.push({ name, types, pref, value });
  }
  return props;
}

/** First index of an UNescaped `ch` in `str`, or -1. */
function indexOfUnescaped(str, ch) {
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '\\') {
      i += 1;
      continue;
    }
    if (str[i] === ch) return i;
  }
  return -1;
}

/**
 * Choose ONE property from `list` for a single-value field: an explicit PREF wins; then the first
 * whose TYPE set matches `preferredTypes` (in order); then the first with any value. Properties with
 * an empty value are ignored. Returns the property record or null.
 */
function pickBest(list, preferredTypes = []) {
  const usable = (Array.isArray(list) ? list : []).filter((p) => p && String(p.value).trim() !== '');
  if (!usable.length) return null;
  const preferred = usable.find((p) => p.pref);
  if (preferred) return preferred;
  for (const type of preferredTypes) {
    const hit = usable.find((p) => p.types.includes(type));
    if (hit) return hit;
  }
  return usable[0];
}

/** Strip a leading `tel:` / `mailto:` URI scheme from a vCard 4.0 value. */
function stripScheme(value) {
  return String(value == null ? '' : value).replace(/^(?:tel|mailto):/i, '').trim();
}

/**
 * Format a structured ADR value (`POBox;Extended;Street;Locality;Region;PostalCode;Country`) into a
 * single-line postal address (`412 Main St Apt 3, Springfield, IL 62704, USA`). A value with no
 * `;` components is returned as-is (unescaped). Empty components are dropped.
 */
function formatAdr(value) {
  const parts = splitUnescaped(String(value == null ? '' : value), ';').map((p) =>
    unescapeText(p).replace(/\n/g, ' ').replace(/\s+/g, ' ').trim(),
  );
  if (parts.length < 2) return parts.join('').trim();
  const [poBox, extended, street, locality, region, postal, country] = parts;
  const streetLine = [street, extended, poBox].filter(Boolean).join(' ');
  const cityLine = [locality, [region, postal].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [streetLine, cityLine, country].filter(Boolean).join(', ').replace(/\s+/g, ' ').trim();
}

/**
 * Parse a vCard BDAY value into `{ month, day, year? }`, or null. Accepts `YYYY-MM-DD` / `YYYYMMDD`,
 * the vCard 4.0 no-year `--MMDD` / `--MM-DD`, an optional trailing time (`…T…`), and `M/D[/YYYY]`. A
 * year is kept only when it's a plausible birth year (1900..now); otherwise the month/day are returned
 * without one (vCard 4.0 uses `0000`/`--` for "no year"). Range-checking is left to the shared validator.
 */
function parseVcardBirthday(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) return null;
  const datePart = v.split('T')[0];
  const plausibleYear = (y) => {
    const n = Number(y);
    return Number.isInteger(n) && n >= 1900 && n <= new Date().getFullYear() ? n : null;
  };

  let m = datePart.match(/^--(\d{2})-?(\d{2})$/);
  if (m) return { month: Number(m[1]), day: Number(m[2]) };

  m = datePart.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (m) {
    const year = plausibleYear(m[1]);
    return year != null
      ? { month: Number(m[2]), day: Number(m[3]), year }
      : { month: Number(m[2]), day: Number(m[3]) };
  }

  m = datePart.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?$/);
  if (m) {
    const year = m[3] ? plausibleYear(m[3]) : null;
    return year != null
      ? { month: Number(m[1]), day: Number(m[2]), year }
      : { month: Number(m[1]), day: Number(m[2]) };
  }
  return null;
}

/** Derive a display name from FN, else from a structured N (`Family;Given;…` → `Given Family`). */
function pickName(props) {
  const fn = props.find((p) => p.name === 'FN' && String(p.value).trim());
  if (fn) return unescapeText(fn.value).replace(/\s+/g, ' ').trim();
  const n = props.find((p) => p.name === 'N' && String(p.value).trim());
  if (n) {
    const [family, given] = splitUnescaped(n.value, ';').map((p) => unescapeText(p).trim());
    return [given, family].filter(Boolean).join(' ').trim();
  }
  return '';
}

/**
 * Extract the requestable fields from a vCard, best-picking one value per field. Returns
 * `{ name, email, phone, mailing_address, birthday }` (birthday is `{month,day,year?}` or null; the
 * string fields are '' when absent), or null when the text isn't a parseable vCard. Values are NOT
 * range-validated here — the caller re-runs them through `infoAnswerExtract`'s validators.
 */
function extractVcardFields(text) {
  const props = parseVcard(text);
  if (!props.length) return null;
  const byName = (n) => props.filter((p) => p.name === n);

  const emailProp = pickBest(byName('EMAIL'), ['HOME', 'INTERNET']);
  const telProp = pickBest(byName('TEL'), ['CELL', 'IPHONE', 'MOBILE', 'MAIN', 'HOME', 'VOICE']);
  const adrProp = pickBest(byName('ADR'), ['HOME']);
  const bdayProp = byName('BDAY').find((p) => String(p.value).trim());

  return {
    name: pickName(props),
    email: emailProp ? stripScheme(emailProp.value).toLowerCase() : '',
    phone: telProp ? stripScheme(telProp.value) : '',
    mailing_address: adrProp ? formatAdr(adrProp.value) : '',
    birthday: bdayProp ? parseVcardBirthday(bdayProp.value) : null,
  };
}

module.exports = {
  unfoldLines,
  splitUnescaped,
  unescapeText,
  parseVcard,
  pickBest,
  formatAdr,
  parseVcardBirthday,
  extractVcardFields,
};
