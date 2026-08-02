#!/usr/bin/env bash
#
# Build the native Contacts WRITE helper (native/contacts-writer → the `contacts-writer` Mach-O
# binary). The desktop reads AddressBook by opening its SQLite file read-only; that can never write.
# This helper wraps Apple's Contacts.framework (CNContactStore + CNSaveRequest) so Dunbar can push a
# user's manual name/phone/email edits back onto the matching card. `main.js` spawns it via
# lib/contactsWrite.js.
#
# Packaging (electron-builder.cjs) copies the built binary into Contents/Resources/contacts-writer/
# via `extraResources`, so the `prepack:mac` / `predist:mac` hooks run this first to embed a fresh
# binary. The output `.build/` tree is git-ignored — the binary is a build artifact, rebuilt on demand.
#
# TCC/usage string: a section `__TEXT,__info_plist` is linked into the binary carrying
# NSContactsUsageDescription so a permission prompt attributed to this helper still shows a sane
# reason. The HOST app's Info.plist also carries NSContactsUsageDescription (electron-builder.cjs
# extendInfo); when macOS attributes the request to the parent app, that string is used instead.
#
# Usage:  bash scripts/build-contacts-writer.sh
# Prints the absolute path to the built binary on success.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER_DIR="$(cd "${SCRIPT_DIR}/../native/contacts-writer" && pwd)"

if ! command -v swift >/dev/null 2>&1; then
  echo "[build-contacts-writer] ERROR: 'swift' toolchain not found. Install Xcode / the Swift toolchain." >&2
  exit 1
fi

# Embed an Info.plist (NSContactsUsageDescription) into the binary via a linker section so a prompt
# attributed to the helper shows a real reason. Written to a temp file consumed by -sectcreate.
INFO_PLIST="$(mktemp -t dunbar-contacts-writer-info).plist"
cat > "${INFO_PLIST}" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.dunbar.desktop.contacts-writer</string>
  <key>NSContactsUsageDescription</key>
  <string>Dunbar updates the name, phone, and email you edited in Dunbar on the matching card in your Contacts.</string>
</dict>
</plist>
PLIST

echo "[build-contacts-writer] Building contacts-writer (release) in ${HELPER_DIR} …" >&2
swift build -c release --package-path "${HELPER_DIR}" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "${INFO_PLIST}" 1>&2

BIN_DIR="$(swift build -c release --package-path "${HELPER_DIR}" --show-bin-path 2>/dev/null)"
BIN_PATH="${BIN_DIR}/contacts-writer"

rm -f "${INFO_PLIST}" || true

if [[ ! -x "${BIN_PATH}" ]]; then
  echo "[build-contacts-writer] ERROR: expected binary not found at ${BIN_PATH}" >&2
  exit 1
fi

# Code-sign the helper so macOS will actually show the Contacts (TCC) permission prompt.
#
# WHY this is required (dev root cause): `swift build` emits an ADHOC, LINKER-signed Mach-O with NO
# entitlements and an UNBOUND Info.plist (`codesign -dv` → `Info.plist=not bound`). Under that state
# `CNContactStore.requestAccess(for:.contacts)` fails silently / the process is torn down by TCC and
# NO prompt appears. macOS only prompts when the binary carries a BOUND NSContactsUsageDescription and
# (under the hardened runtime) the `com.apple.security.personal-information.addressbook` entitlement.
#
# `codesign` picks up the linker-embedded `__TEXT,__info_plist` section automatically and BINDS it into
# the signature (verified: `codesign -dv` then reports `Info.plist entries=…` instead of "not bound"),
# so no separate `--info` flag is needed. `get-task-allow` is a DEV-only entitlement (debuggable); the
# packaged build re-signs this nested Mach-O with the app's Developer ID + hardened runtime and the
# addressbook entitlement via electron-builder.cjs (entitlements.mac.plist), which drops get-task-allow.
ENTITLEMENTS="$(mktemp -t dunbar-contacts-writer-ent).plist"
cat > "${ENTITLEMENTS}" <<'ENT'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.personal-information.addressbook</key>
  <true/>
  <key>com.apple.security.get-task-allow</key>
  <true/>
</dict>
</plist>
ENT

echo "[build-contacts-writer] Signing (adhoc, dev) with Contacts entitlement …" >&2
codesign --force --sign - \
  --identifier com.dunbar.desktop.contacts-writer \
  --entitlements "${ENTITLEMENTS}" \
  "${BIN_PATH}" 1>&2

rm -f "${ENTITLEMENTS}" || true

# Fail loudly if the signature did not bind the Info.plist (the usage string) — without it macOS still
# won't prompt, so a silent partial sign must not pass as success.
#
# IMPORTANT (why this is NOT a pipeline): the previous `codesign -dv … 2>&1 | grep -q 'Info.plist
# entries='` was a FALSE-NEGATIVE machine. `codesign -dv` prints `Info.plist entries=` in the MIDDLE of
# its output (three more lines follow it); `grep -q` exits 0 the instant it matches and closes the pipe,
# so `codesign` then gets SIGPIPE (exit 141) while writing the remaining lines. Under `set -o pipefail`
# the pipeline's status becomes that 141, `! <pipeline>` is true, and the script reports "did not bind"
# even though the binary is correctly signed (`Info.plist entries=2`). It was a timing race, hence the
# intermittent failures. Fix: capture the diagnostics into variables and match with pure bash string ops
# — no pipes at all — and cross-check the Mach-O actually carries the `__TEXT,__info_plist` section.
SIGN_INFO="$(codesign -dvvv "${BIN_PATH}" 2>&1 || true)"
SECTION_DUMP="$(otool -s __TEXT __info_plist "${BIN_PATH}" 2>/dev/null || true)"

plist_bound_re='Info\.plist entries=[1-9]'
info_plist_bound=0
[[ "${SIGN_INFO}" =~ ${plist_bound_re} ]] && info_plist_bound=1

section_present=0
[[ "${SECTION_DUMP}" == *"Contents of (__TEXT,__info_plist) section"* ]] && section_present=1

if [[ "${info_plist_bound}" -ne 1 || "${section_present}" -ne 1 ]]; then
  echo "[build-contacts-writer] ERROR: NSContactsUsageDescription did not bind into the signature (Info.plist still 'not bound'). The Contacts prompt will not appear." >&2
  echo "[build-contacts-writer]   info_plist_bound=${info_plist_bound} section_present=${section_present}" >&2
  echo "[build-contacts-writer]   codesign -dvvv output was:" >&2
  echo "${SIGN_INFO}" >&2
  exit 1
fi

echo "[build-contacts-writer] Built + signed: ${BIN_PATH}" >&2
echo "${BIN_PATH}"
