# Vendored connection-source logos

These SVGs are bundled locally (no runtime network fetch) and used by the Electron import panel
(`renderer/renderer.js` → `SOURCE_LOGOS`) beside each source row. They mirror, byte-for-byte on the
path geometry, the shared mobile set in `dunbar-app/src/constants/brand-logos.ts` so the desktop and
mobile surfaces match. Each mark is normalized to a 24×24 viewBox and white-filled (`fill="#fff"`) so
it reads on the colored rounded-square badge.

## Source & licensing (third-party trademark usage — please review)

**Brand marks — [Simple Icons](https://simpleicons.org) v16.27.0.** Simple Icons releases its SVG
_code_ under **CC0-1.0**, so we may vendor the paths locally. The underlying **logos remain the
trademarks of their respective owners**; this is nominative use to identify each service. Confirm
brand-guideline compliance before shipping.

| File                 | Mark            | Used for            |
| -------------------- | --------------- | ------------------- |
| `whatsapp.svg`       | WhatsApp        | WhatsApp            |
| `instagram.svg`      | Instagram       | Instagram           |
| `facebook.svg`       | Facebook        | Facebook            |
| `gmail.svg`          | Gmail           | Email               |
| `x.svg`              | X (Twitter)     | X (mobile only)     |
| `linkedin.svg`       | LinkedIn        | LinkedIn            |
| `googlecalendar.svg` | Google Calendar | Apple Calendar + Google Calendar |
| `googlesheets.svg`   | Google Sheets   | Spreadsheet         |

**System glyphs — generic (NOT Apple marks).** iMessage/SMS and Contacts have no Simple Icons entry
and Apple's marks are trademark-restricted, so these are neutral, SF-Symbols-style generic glyphs
(a message bubble and a person, Material-Symbols-style, Apache-2.0):

| File           | Glyph          | Used for       | Flag                                   |
| -------------- | -------------- | -------------- | -------------------------------------- |
| `imessage.svg` | Message bubble | iMessage / SMS | Generic system glyph, not Apple's mark |
| `contacts.svg` | Person         | Contacts       | Generic system glyph, not Apple's mark |
| `phone.svg`    | Handset        | Phone calls    | Generic system glyph, not Apple's mark |
| `mail.svg`     | Envelope       | Mail (Apple Mail body mining) | Generic system glyph, not Apple's mark |

**Note on Calendar:** there are two standalone calendar rows. The "Apple Calendar" row reads the
Mac's (Apple) Calendar but displays the Google Calendar mark (a real, recognizable mark rather than a
hand-drawn Apple calendar) in a sage tint; the "Google Calendar" row reuses the same mark in Google's
blue. Swap `calendar` in `SOURCE_LOGOS` to a neutral system glyph if a vendor-neutral Apple-calendar
mark is preferred.
