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

// Embedded avatars in a shared card are small; cap the DECODED bytes so a pathological PHOTO can't
// bloat a row or the bridge transport (mirrors the vcardSweep attachment-file cap).
const PHOTO_MAX_DECODED_BYTES = 512 * 1024;

/**
 * Sniff a renderable image MIME from a decoded image's MAGIC BYTES (not the declared TYPE, which is
 * often wrong/absent on shared cards). Returns 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
 * for a Chromium-renderable image, or '' for anything else — notably HEIC/HEIF, which we deliberately
 * skip because the renderer can't display it (consistent with the message-photo path). Never throws.
 */
function sniffImageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && // 'RIFF'
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50 // 'WEBP'
  ) {
    return 'image/webp';
  }
  return ''; // HEIC/HEIF (ftyp…) and everything else → not renderable, skip
}

/** True when a string is plausibly a bare base64 payload (embedded vCard 3.0 PHOTO value). */
function looksBase64(value) {
  const v = String(value == null ? '' : value).replace(/\s+/g, '');
  return v.length >= 16 && /^[A-Za-z0-9+/]+=*$/.test(v);
}

/**
 * Extract ONE renderable avatar from a card's PHOTO property as a canonical `data:image/<mime>;base64,…`
 * URI (the SAME CSP-safe transport avatars already use), or '' when there's no usable photo. Handles:
 *   * vCard 4.0 inline: `PHOTO:data:image/jpeg;base64,…` (the declared mime is IGNORED — we sniff);
 *   * vCard 3.0 embedded: `PHOTO;ENCODING=b;TYPE=JPEG:<base64>` (bare base64 value);
 * and deliberately SKIPS remote `http(s):` references (we never fetch), non-base64 values, HEIC/HEIF
 * (unrenderable), and anything over the size cap. The bytes are re-encoded so the emitted base64 is
 * clean. Best-picks by PREF, then the first usable. Never throws.
 */
function extractVcardPhoto(props) {
  const photos = (Array.isArray(props) ? props : []).filter((p) => p.name === 'PHOTO' && String(p.value).trim());
  const ordered = [...photos.filter((p) => p.pref), ...photos.filter((p) => !p.pref)];
  for (const p of ordered) {
    const raw = String(p.value).trim();
    if (/^https?:/i.test(raw)) continue; // external URL — we don't fetch remote images

    let b64 = '';
    const dataMatch = raw.match(/^data:[^;,]*;base64,(.*)$/is);
    if (dataMatch) b64 = dataMatch[1];
    else if (looksBase64(raw)) b64 = raw;
    b64 = b64.replace(/\s+/g, '');
    if (!b64) continue;

    let bytes;
    try {
      bytes = Buffer.from(b64, 'base64');
    } catch {
      continue;
    }
    if (!bytes || !bytes.length || bytes.length > PHOTO_MAX_DECODED_BYTES) continue;
    const mime = sniffImageMime(bytes);
    if (!mime) continue; // not a renderable image (e.g. HEIC) → skip
    return `data:${mime};base64,${bytes.toString('base64')}`;
  }
  return '';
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
 * Extract only WHO a vCard is about: the display name plus EVERY contact point on it.
 *
 * Separate from {@link extractVcardFields}, which best-picks a single email and a single phone to
 * WRITE. Identity is the opposite problem — deciding whether a card describes the person who sent it —
 * and there the runners-up matter most: someone sharing their own card to announce a new mobile is
 * recognized by the older number still listed beside it. Best-picking would discard exactly the value
 * that proves who they are.
 *
 * Also deliberately cheap: no photo decoding, so every card in a sweep can be attributed before the one
 * that wins is fully parsed.
 *
 * @returns {{ name: string, values: string[] }|null}  null when the text isn't a parseable vCard
 */
function extractVcardIdentity(text) {
  const props = parseVcard(text);
  if (!props.length) return null;
  const values = [];
  for (const p of props) {
    if (p.name !== 'EMAIL' && p.name !== 'TEL') continue;
    const value = stripScheme(p.value).trim();
    if (value) values.push(value);
  }
  return { name: pickName(props), values };
}

/**
 * Extract the requestable fields from a vCard, best-picking one value per field. Returns
 * `{ name, email, phone, mailing_address, birthday, photo }` (birthday is `{month,day,year?}` or null;
 * `photo` is a renderable `data:` URI or ''; the string fields are '' when absent), or null when the
 * text isn't a parseable vCard. Values are NOT range-validated here — the caller re-runs the four
 * requestable fields through `infoAnswerExtract`'s validators; `photo` is already normalized/sniffed.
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
    photo: extractVcardPhoto(props),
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
  sniffImageMime,
  extractVcardPhoto,
  extractVcardFields,
  extractVcardIdentity,
};
