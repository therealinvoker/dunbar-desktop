#!/usr/bin/env bash
# Give the DEV Electron.app its own bundle identity ("Dunbar (Dev)" / com.dunbar.desktop.dev) and a
# real ad-hoc signature, so `npm start` looks and behaves like the app instead of like Electron.
#
# WHY THIS EXISTS
# `npm start` runs the UNPACKAGED Electron.app that npm installs, so macOS identifies the running app
# by THAT bundle: name "Electron", id com.github.Electron. Two consequences, both dev-only:
#
#   1. The Dock tile is labelled "Electron". `app.setName('Dunbar')` cannot change this — it only
#      affects app.getName() and the userData path. The Dock reads CFBundleName/CFBundleDisplayName.
#   2. The Dock BADGE never renders. Electron accepts and reads the value back
#      (app.dock.getBadge() returns the number) but the shared Electron tile never paints it.
#
# Measured, not assumed: the packaged Dunbar.app paints badges correctly while calling the very same
# app.dock.setIcon() and while having NO notification allow/deny record in com.apple.ncprefs — so
# neither the icon override nor notification permission is what gates the badge. The bundle identity
# is. Giving dev its own identity is therefore the only lever that fixes both symptoms at once.
#
# Patching Info.plist invalidates the signature, so we always re-sign after a patch. npm install
# replaces node_modules, which is why this runs from both `postinstall` and `prestart`; it is
# idempotent and skips its work when the bundle is already patched and signed.
#
# HEADS UP: changing the bundle id makes macOS treat dev as a new app, so Full Disk Access may need
# re-granting once (Messages/WhatsApp reads depend on it).
#
# No-op on non-macOS. Never fails the install: a signing problem must not block `npm install`.

set -uo pipefail

[ "$(uname -s)" = "Darwin" ] || exit 0

cd "$(dirname "$0")/.." || exit 0

APP="node_modules/electron/dist/Electron.app"
PLIST="$APP/Contents/Info.plist"
DEV_NAME="Dunbar (Dev)"
DEV_ID="com.dunbar.desktop.dev"

[ -d "$APP" ] || { echo "[resign] $APP not present — skipping."; exit 0; }
[ -f "$PLIST" ] || { echo "[resign] $PLIST not present — skipping."; exit 0; }

plist_get() { /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST" 2>/dev/null; }
# Set, or Add when the key is absent (CFBundleDisplayName is not in Electron's stock plist).
plist_set() {
  /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PLIST" 2>/dev/null ||
    /usr/libexec/PlistBuddy -c "Add :$1 string $2" "$PLIST" 2>/dev/null
}

needs_sign=0

if [ "$(plist_get CFBundleIdentifier)" = "$DEV_ID" ] && [ "$(plist_get CFBundleName)" = "$DEV_NAME" ]; then
  echo "[resign] dev Electron already identifies as \"$DEV_NAME\" ($DEV_ID)."
else
  echo "[resign] rebranding dev Electron → \"$DEV_NAME\" ($DEV_ID)…"
  plist_set CFBundleName "$DEV_NAME"
  plist_set CFBundleDisplayName "$DEV_NAME"
  plist_set CFBundleIdentifier "$DEV_ID"
  if [ "$(plist_get CFBundleIdentifier)" = "$DEV_ID" ]; then
    # Refresh LaunchServices so the Dock picks up the new name instead of a cached "Electron".
    LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
    [ -x "$LSREG" ] && "$LSREG" -f "$APP" 2>/dev/null
    echo "[resign] identity patched."
    echo "[resign] NOTE: macOS sees dev as a NEW app now — if Messages/WhatsApp reads stop working,"
    echo "[resign]       re-grant Full Disk Access to \"$DEV_NAME\" in System Settings ▸ Privacy."
    needs_sign=1
  else
    echo "[resign] WARNING: could not patch $PLIST — dev will still show as Electron." >&2
  fi
fi

# A real (non-linker) ad-hoc signature is also required: the stock bundle ships
# flags=0x20002(adhoc,linker-signed), and macOS treats linker-signed as effectively unsigned. Also
# re-sign whenever the existing signature no longer verifies — editing Info.plist invalidates it, so
# a bundle patched by an earlier interrupted run must not be left broken.
# Capture rather than pipe into `grep -q`: under `pipefail`, grep exits on first match, codesign dies
# of SIGPIPE, and the pipeline reports failure — which would invert this test and re-sign every run.
if [ "$needs_sign" -eq 0 ]; then
  sig_info="$(codesign -dvv "$APP" 2>&1 || true)"
  case "$sig_info" in
    *'flags=0x2(adhoc)'*)
      if ! codesign --verify "$APP" 2>/dev/null; then
        echo "[resign] existing signature no longer verifies — re-signing."
        needs_sign=1
      fi
      ;;
    *) needs_sign=1 ;;
  esac
fi

if [ "$needs_sign" -eq 1 ]; then
  echo "[resign] signing ${APP}…"
  if codesign --force --deep --sign - "$APP" 2>/dev/null; then
    echo "[resign] OK: $(codesign -dvv "$APP" 2>&1 | grep -o 'flags=0x[0-9a-f]*([^)]*)' | head -1)"
  else
    echo "[resign] WARNING: codesign failed — dev Dock name/badge may not work." >&2
  fi
fi

exit 0
