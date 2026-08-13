'use strict';

// Apple Mail `.emlx` reader + a small, PURE-JS MIME text extractor.
//
// WHY IN-MODULE (not `mailparser`): the mail candidate producer is SYNCHRONOUS like the iMessage /
// WhatsApp producers (assistantJob calls them synchronously in the scan phase). `mailparser`
// (`simpleParser`) is async/stream-based, so adopting it would force the whole scan pipeline to
// become async and pull in a multi-package dependency chain into an ABI-sensitive Electron main.
// We only need "good-enough" readable text for a keyword pre-filter + on-device extraction of
// family/birthday mentions — not full MIME fidelity — so a focused, dependency-free, synchronous
// decoder is the lower-risk choice. It is pure JS (Buffer + string ops), needs no native rebuild,
// and SOFT-FAILS (returns '' / skips) on anything malformed rather than throwing.
//
// `.emlx` FORMAT (Apple Mail):
//   <byte-count>\n            an ASCII decimal length of the RFC-822 message that follows
//   <RFC-822 message>          exactly <byte-count> bytes: headers + blank line + body
//   <trailer plist>            an XML <plist> with Mail's flags/metadata (ignored here)
// `.partial.emlx` files (header-only, body not downloaded) are NOT parsed by the producer.

// Node Buffer charset aliases → the label `Buffer.toString` understands. Anything unknown falls
// back to utf8 (best-effort; exotic charsets are rare in personal mail and we only need keywords).
const CHARSET_ALIASES = {
  'utf-8': 'utf8',
  utf8: 'utf8',
  'us-ascii': 'ascii',
  ascii: 'ascii',
  'iso-8859-1': 'latin1',
  'latin-1': 'latin1',
  latin1: 'latin1',
  'windows-1252': 'latin1', // close enough for keyword extraction
  'cp1252': 'latin1',
  'utf-16': 'utf16le',
  'utf-16le': 'utf16le',
};

/** Decode a Buffer to a string using a (possibly aliased) charset label; utf8 fallback. */
function bufferToString(buf, charset) {
  const enc = CHARSET_ALIASES[String(charset || '').toLowerCase().trim()] || 'utf8';
  try {
    return buf.toString(enc);
  } catch {
    return buf.toString('utf8');
  }
}

/**
 * Strip the `.emlx` envelope (leading byte-count line + trailing plist) and return the raw RFC-822
 * message as a Buffer. Falls back gracefully when the length prefix is missing/implausible by
 * cutting at the trailing `<?xml … <plist>` trailer. Never throws; returns null when nothing usable.
 */
function stripEmlxEnvelope(input) {
  if (input == null) return null;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  if (buf.length === 0) return null;

  const firstNl = buf.indexOf(0x0a); // \n
  if (firstNl > 0 && firstNl <= 16) {
    const head = buf.subarray(0, firstNl).toString('ascii').trim();
    if (/^\d+$/.test(head)) {
      const count = Number(head);
      const start = firstNl + 1;
      const end = start + count;
      // Allow the declared length; the trailer (if any) sits after `end`. Clamp to buffer length.
      if (count > 0 && start < buf.length) {
        return buf.subarray(start, Math.min(end, buf.length));
      }
    }
  }

  // Fallback: no usable byte-count prefix. Cut off a trailing plist trailer if present.
  const trailer = buf.indexOf(Buffer.from('\n<?xml'));
  if (trailer > 0) return buf.subarray(0, trailer);
  return buf;
}

/** Split a raw RFC-822 message Buffer into a { headers:Buffer, body:Buffer } at the first blank line. */
function splitHeadersBody(msgBuf) {
  let sep = msgBuf.indexOf(Buffer.from('\r\n\r\n'));
  let sepLen = 4;
  if (sep === -1) {
    sep = msgBuf.indexOf(Buffer.from('\n\n'));
    sepLen = 2;
  }
  if (sep === -1) return { headers: msgBuf, body: Buffer.alloc(0) };
  return { headers: msgBuf.subarray(0, sep), body: msgBuf.subarray(sep + sepLen) };
}

/** Parse (and UNFOLD) a header block into a lowercased-key → raw-value map (first value wins for
 *  singletons; we only read singletons here). Continuation lines (leading WS) join the prior header. */
function parseHeaders(headerBuf) {
  const text = headerBuf.toString('utf8');
  const lines = text.split(/\r?\n/);
  const map = {};
  let currentKey = null;
  for (const line of lines) {
    if (/^[ \t]/.test(line) && currentKey) {
      map[currentKey] += ` ${line.trim()}`;
      continue;
    }
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    currentKey = key;
    if (map[key] === undefined) map[key] = val;
    else map[key] += ` ${val}`; // rare duplicate header — concatenate
  }
  return map;
}

/** Parse a `Content-Type` value → { type:'text/plain', boundary, charset }. Missing → text/plain. */
function parseContentType(raw) {
  const value = String(raw || '').trim();
  if (!value) return { type: 'text/plain', boundary: null, charset: null };
  const type = value.split(';')[0].trim().toLowerCase();
  const boundary = (value.match(/boundary\s*=\s*"?([^";]+)"?/i) || [])[1] || null;
  const charset = (value.match(/charset\s*=\s*"?([^";]+)"?/i) || [])[1] || null;
  return { type, boundary, charset };
}

/** Decode a quoted-printable string to a Buffer (handles soft line breaks `=\n` and `=XX`). */
function decodeQuotedPrintable(str) {
  const s = String(str).replace(/=\r?\n/g, ''); // soft breaks
  const out = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '=' && i + 2 < s.length && /[0-9A-Fa-f]{2}/.test(s.substr(i + 1, 2))) {
      out.push(parseInt(s.substr(i + 1, 2), 16));
      i += 2;
    } else {
      // Push the char's bytes (may be multibyte if the source string carried raw UTF-8).
      const b = Buffer.from(ch, 'binary');
      for (const byte of b) out.push(byte);
    }
  }
  return Buffer.from(out);
}

/** Decode a part's body Buffer per its Content-Transfer-Encoding + charset → string. */
function decodeBody(bodyBuf, encoding, charset) {
  const cte = String(encoding || '').toLowerCase().trim();
  if (cte === 'base64') {
    const b64 = bodyBuf.toString('ascii').replace(/[^A-Za-z0-9+/=]/g, '');
    return bufferToString(Buffer.from(b64, 'base64'), charset);
  }
  if (cte === 'quoted-printable') {
    return bufferToString(decodeQuotedPrintable(bodyBuf.toString('latin1')), charset);
  }
  // 7bit / 8bit / binary / none.
  return bufferToString(bodyBuf, charset);
}

const HTML_ENTITIES = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'",
  '&nbsp;': ' ', '&mdash;': '—', '&ndash;': '–', '&hellip;': '…',
};

/** Very small HTML → text: drop script/style, turn block tags into newlines, strip tags, decode
 *  a handful of common entities + numeric ones, and collapse whitespace. Enough for keywords. */
function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<\s*br\s*\/?>/gi, '\n');
  s = s.replace(/<\s*\/(p|div|tr|li|h[1-6]|table|ul|ol|blockquote)\s*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s.replace(/&#(\d+);/g, (_, n) => {
    try { return String.fromCodePoint(Number(n)); } catch { return ' '; }
  });
  s = s.replace(/&#x([0-9a-f]+);/gi, (_, n) => {
    try { return String.fromCodePoint(parseInt(n, 16)); } catch { return ' '; }
  });
  s = s.replace(/&[a-z]+;/gi, (m) => (HTML_ENTITIES[m.toLowerCase()] !== undefined ? HTML_ENTITIES[m.toLowerCase()] : ' '));
  s = s.replace(/[ \t\f\v]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/**
 * Recursively extract readable text from a MIME part (headers already parsed). For multipart we
 * recurse into children; multipart/alternative prefers text/plain over text/html. Returns a string
 * (possibly empty). Depth-bounded so a pathological nesting can't blow the stack.
 */
function extractTextFromPart(headers, bodyBuf, depth = 0) {
  if (depth > 12) return '';
  const ct = parseContentType(headers['content-type']);
  const cte = headers['content-transfer-encoding'];

  if (ct.type.startsWith('multipart/') && ct.boundary) {
    const parts = splitMultipart(bodyBuf, ct.boundary);
    const decoded = parts.map((p) => {
      const sub = splitHeadersBody(p);
      const subHeaders = parseHeaders(sub.headers);
      const text = extractTextFromPart(subHeaders, sub.body, depth + 1);
      const subCt = parseContentType(subHeaders['content-type']);
      return { type: subCt.type, text };
    }).filter((d) => d.text);

    if (ct.type === 'multipart/alternative') {
      const plain = decoded.find((d) => d.type === 'text/plain');
      if (plain) return plain.text;
      const html = decoded.find((d) => d.type === 'text/html');
      if (html) return html.text;
    }
    return decoded.map((d) => d.text).join('\n\n');
  }

  if (ct.type === 'text/html') return htmlToText(decodeBody(bodyBuf, cte, ct.charset));
  if (ct.type === 'text/plain' || ct.type.startsWith('text/')) {
    return decodeBody(bodyBuf, cte, ct.charset).replace(/[ \t]+/g, ' ').trim();
  }
  // Non-text leaf (image/pdf/etc.) — no minable text.
  return '';
}

/** Split a multipart body Buffer into child part Buffers on `--boundary` delimiters. */
function splitMultipart(bodyBuf, boundary) {
  const text = bodyBuf.toString('latin1'); // byte-preserving split; parts re-decoded per charset
  const marker = `--${boundary}`;
  const segments = text.split(marker);
  const parts = [];
  for (let seg of segments) {
    if (seg === '' || seg === '--' || seg.trimStart().startsWith('--')) continue; // preamble/epilogue/close
    // Each segment begins with the CRLF that followed the boundary; drop one leading line break.
    seg = seg.replace(/^\r?\n/, '');
    if (seg.length === 0) continue;
    parts.push(Buffer.from(seg, 'latin1'));
  }
  return parts;
}

/** Decode RFC 2047 encoded-words (`=?charset?B/Q?text?=`) in a header value; leave plain text as-is. */
function decodeEncodedWords(value) {
  return String(value || '').replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, charset, enc, text) => {
    try {
      if (enc.toLowerCase() === 'b') return bufferToString(Buffer.from(text, 'base64'), charset);
      const qp = text.replace(/_/g, ' ');
      return bufferToString(decodeQuotedPrintable(qp), charset);
    } catch {
      return text;
    }
  });
}

/** Pull all bare email addresses out of an address-list header value, lowercased & de-duplicated. */
function parseAddresses(headerValue) {
  const out = [];
  const seen = new Set();
  const re = /[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  let m;
  // eslint-disable-next-line no-cond-assign
  while ((m = re.exec(String(headerValue || ''))) !== null) {
    const addr = m[0].toLowerCase();
    if (!seen.has(addr)) { seen.add(addr); out.push(addr); }
  }
  return out;
}

/**
 * Parse a full `.emlx` Buffer into a structured, minable summary. Never throws — a malformed file
 * yields `{ text:'' , ... }` and the producer skips it.
 *
 * @param {Buffer|string} emlxInput  raw `.emlx` bytes
 * @returns {{ from:string[], to:string[], cc:string[], subject:string, text:string, dateHeader:string }}
 */
function parseEmlx(emlxInput) {
  const empty = { from: [], to: [], cc: [], subject: '', text: '', bulk: false, dateHeader: '' };
  try {
    const msg = stripEmlxEnvelope(emlxInput);
    if (!msg) return empty;
    const { headers: headerBuf, body } = splitHeadersBody(msg);
    const headers = parseHeaders(headerBuf);
    const subject = decodeEncodedWords(headers.subject || '').trim();
    const bodyText = extractTextFromPart(headers, body, 0);
    // The scannable text leads with the subject (birthdays are often in the subject line), then body.
    const text = [subject, bodyText].filter(Boolean).join('\n').trim();
    // Bulk/marketing/automated markers — used by the producer to drop newsletters & auto-mail that
    // trip the family/birthday keyword filter ("birthday sale!") without being relationship signal.
    const bulk = Boolean(
      headers['list-unsubscribe']
      || headers['list-id']
      || /\b(bulk|list|auto_reply|junk)\b/i.test(headers.precedence || '')
      || /auto-(generated|replied|notified)/i.test(headers['auto-submitted'] || ''),
    );
    return {
      from: parseAddresses(headers.from),
      to: parseAddresses(headers.to),
      cc: parseAddresses(headers.cc),
      subject,
      text,
      bulk,
      dateHeader: headers.date || '',
    };
  } catch {
    return empty;
  }
}

module.exports = {
  CHARSET_ALIASES,
  bufferToString,
  stripEmlxEnvelope,
  splitHeadersBody,
  parseHeaders,
  parseContentType,
  decodeQuotedPrintable,
  decodeBody,
  htmlToText,
  extractTextFromPart,
  splitMultipart,
  decodeEncodedWords,
  parseAddresses,
  parseEmlx,
};
