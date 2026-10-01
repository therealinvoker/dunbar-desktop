'use strict';

// Permission reporting for the MCP `check_permissions` tool. PURE + unit-testable: given a Full Disk
// Access probe (lib/fda) and an optional Accessibility read, it decides WHICH macOS permissions Dunbar
// needs to read iMessage + WhatsApp on this Mac (and to auto-send on WhatsApp), each permission's live
// status, and a plain-language REASON the connected agent can relay to the user on why that grant is
// needed. It performs NO Electron calls and never changes anything — opening a System Settings pane is
// the caller's (main.js) side effect, driven by the injected permissions adapter in lib/mcpServer.js.

const { FDA_SETTINGS_URL } = require('./fda');

// System Settings ▸ Privacy & Security ▸ Accessibility — the grant a synthetic WhatsApp Return
// keystroke needs (mirrors the Accessibility nudge in main.js).
const ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';

/**
 * Build the permission report consumed by the `check_permissions` MCP tool.
 *
 * @param {{
 *   platform?: string,
 *   fda?: { granted?: boolean, blocked?: boolean } | null,  // result of probeFullDiskAccess()
 *   accessibilityTrusted?: boolean | null,                  // null = not probed / unknown
 * }} [o]
 * @returns {{
 *   platform: string,
 *   readReady: boolean,
 *   permissions: Array<{ id, name, required, status, unlocks, reasoning, howToGrant, settingsUrl }>,
 *   summary: string,
 *   agentGuidance: string,
 * }}
 */
function buildPermissions({ platform = process.platform, fda = null, accessibilityTrusted = null } = {}) {
  const isMac = platform === 'darwin';
  const fdaGranted = Boolean(fda && fda.granted);

  // status: 'granted' | 'not-granted' | 'unknown' | 'not-applicable'
  const fdaStatus = !isMac ? 'not-applicable' : fdaGranted ? 'granted' : 'not-granted';
  const axStatus = !isMac
    ? 'not-applicable'
    : accessibilityTrusted === true
      ? 'granted'
      : accessibilityTrusted === false
        ? 'not-granted'
        : 'unknown';

  const permissions = [
    {
      id: 'full-disk-access',
      name: 'Full Disk Access',
      required: true,
      status: fdaStatus,
      unlocks: ['imessage', 'whatsapp', 'calendar'],
      reasoning:
        'macOS keeps your Messages (iMessage/SMS) and WhatsApp history in protected databases that no ' +
        'app can read without Full Disk Access. Dunbar needs it to read those conversations ON THIS MAC ' +
        'and pick up the little things people mention — birthdays, and the names of partners, kids and ' +
        'family — so it can remind you about the people who matter to the people you care about. It is a ' +
        'single grant that also covers Calendar. Nothing is uploaded: the messages are read locally and ' +
        'never leave your computer.',
      howToGrant:
        'macOS can’t pop a Full Disk Access prompt (it isn’t a promptable permission), so open System ' +
        'Settings ▸ Privacy & Security ▸ Full Disk Access, switch Dunbar ON, then relaunch Dunbar.',
      settingsUrl: FDA_SETTINGS_URL,
    },
    {
      id: 'accessibility',
      name: 'Accessibility',
      required: false,
      status: axStatus,
      unlocks: ['whatsapp-send'],
      reasoning:
        'WhatsApp has no send API. When Dunbar sends a WhatsApp message for you (for example an automatic ' +
        '“request updated info”), it prefills the composer and presses Return — and macOS only allows a ' +
        'synthetic keystroke with Accessibility access. Reading WhatsApp does NOT need this; only sending ' +
        'does, so it’s optional unless you turn on automatic WhatsApp requests.',
      howToGrant: 'Open System Settings ▸ Privacy & Security ▸ Accessibility and switch Dunbar ON.',
      settingsUrl: ACCESSIBILITY_SETTINGS_URL,
    },
  ];

  const readReady = !isMac || fdaGranted;
  const summary = !isMac
    ? 'Not macOS — these permissions don’t apply on this platform.'
    : fdaGranted
      ? 'Full Disk Access is granted — Dunbar can read iMessage and WhatsApp on this Mac.'
      : 'Full Disk Access is NOT granted yet — Dunbar can’t read iMessage or WhatsApp until it’s enabled in System Settings.';

  return {
    platform,
    readReady, // true once iMessage + WhatsApp are readable (FDA granted; always true off-macOS)
    permissions,
    summary,
    // One line the agent can lead with before walking the user through any grants.
    agentGuidance:
      'Share the per-permission `reasoning` with the user before asking them to grant anything, and only ' +
      'for the permissions that are not already `granted`. Full Disk Access is REQUIRED to read ' +
      'iMessage/WhatsApp; Accessibility is only needed to SEND on WhatsApp. These grants happen in macOS ' +
      'System Settings — Dunbar can open the right pane (call again with openSettings), but the user must ' +
      'flip the switch themselves, and Full Disk Access needs a relaunch to take effect.',
  };
}

module.exports = { buildPermissions, ACCESSIBILITY_SETTINGS_URL };
