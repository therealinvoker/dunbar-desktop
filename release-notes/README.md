# Release notes

Customer-facing release notes for **both platforms** — iPhone and Desktop (Mac). One unified,
monotonic version line ships to both (see `dunbar-app/AGENTS.md` → Release process), so a release's
notes describe that version wherever it landed. They power:

- the **"A Dunbar update is ready"** dialog (the summarized "What's new" + the **See what's new**
  button) on desktop, and
- the public page at **https://thedunbar.app/releases** (`dunbar-website/public/releases.json`),
  which now shows **iPhone** / **Desktop** badges per release and flags platform-specific items.

Notes are generated automatically at build time — `predist:mac` / `prepack:mac` run
`scripts/gen-release-notes.mjs` (also available as `npm run gen:release-notes`) before packaging.

## Platforms

Each release entry carries platform metadata (added without breaking older entries — anything missing
is treated as **both**):

- **Release-level `platforms`** — an array, e.g. `["iphone","desktop"]`. Both by default (the app
  ships to iPhone and Desktop together at the same version). Renders as the badge row on the public
  page.
- **Per-highlight `platform`** — OPTIONAL, one of `"iphone"` | `"desktop"` | `"both"`. Absent or
  `"both"` means the item applies everywhere (no per-line badge). Set it only for items that are
  specific to one platform (e.g. a desktop-only appearance fix); those get a small inline badge.

### How each platform feeds the notes

The **notes flow is driven by the desktop build**, but the version (and therefore the release the
notes describe) covers both platforms:

- **Desktop:** `predist:mac` runs the generator, which upserts the current version into
  `dunbar-website/public/releases.json` and bundles `generated.json` for the updater dialog. Commit +
  deploy `dunbar-website` to publish. This is the step that actually *writes* the notes.
- **iPhone (OTA):** `dunbar-app` ships the **same** `expo.version` via `npm run publish:ota`. It does
  **not** generate notes itself — it reminds the operator to make sure the notes for this version are
  curated/published (covering both platforms) before/after publishing.

## How a version's notes are chosen

1. **Curated override wins.** If `release-notes/<version>.md` exists (e.g. `release-notes/1.4.14.md`),
   its contents are used verbatim. Write these for real releases — auto-drafts are only a starting point.
2. **Otherwise auto-draft from git.** Conventional-commit subjects across `dunbar-app` + `dunbar-desktop`
   since the previous release are mapped: `feat:` → **New**, `fix:` → **Fixed**, `perf:` → **Improved**.
   Everything else (`chore`/`test`/`refactor`/`docs`/`build`/`ci`/`style`, `internal`-scoped commits,
   reverts, merges) is dropped; the `type(scope):` prefix is stripped and the text humanized.
   **Platform is attributed by source repo:** commits from `dunbar-app` → `iphone`, from
   `dunbar-desktop` → `desktop`. A change that landed in **both** repos collapses to one item that
   applies to both (no per-line badge). If every surviving item is a single platform, the release's
   `platforms` is narrowed to just that one; otherwise it's both.

## Curated override format

Section headers set the bucket; `- type: text` overrides per line. Platform is optional and defaults
to **both** — add it only for platform-specific items:

- **Per line:** `- type(platform): text`, e.g. `- new(iphone): …` / `- fixed(desktop): …`.
- **Per section:** name the platform in the header, e.g. `## Fixed (Desktop)` or `## New (iPhone)`
  (a bare `## Desktop` header works too). A plain typed header like `## Fixed` resets the platform
  back to both.

Platform tokens: `iphone` (also `ios`/`phone`/`app`), `desktop` (also `mac`/`macos`), `both`.

```md
## New
- Send a photo or video straight from the Messages composer
- new(iphone): Audio files now send with iOS delivery
- new(desktop): Scan the App Store QR to get Dunbar on your phone

## Improved
- Unchanged syncs skip the large download

## Fixed (Desktop)
- The app now follows your system light/dark appearance
- Location names resolve correctly on the Where map

## Fixed
- Global search stays visible after opening a tab
- fixed: Merged contacts no longer reappear in Recently deleted
```

## Outputs (do not hand-edit)

- `release-notes/generated.json` — bundled into the app; read by `electron-builder.cjs`
  (`releaseInfo.releaseNotes`) and by `main.js` as a runtime fallback. Regenerated every build.
- `dunbar-website/public/releases.json` — the canonical published contract. Regenerated (idempotent
  upsert of the current version) every build; **commit + deploy `dunbar-website`** to publish it.
