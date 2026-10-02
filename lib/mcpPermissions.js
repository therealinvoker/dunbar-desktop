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

// System Settings ▸ Privacy & Security ▸ Automation — the grant Dunbar needs to tell the macOS
// Messages app to SEND an iMessage/SMS on your behalf (the message_circle broadcast). Reading never
// needs it; only sending does.
const AUTOMATION_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation';

/**
 * Build the permission report consumed by the `check_permissions` MCP tool.
 *
 * @param {{
 *   platform?: string,
 *   fda?: { granted?: boolean, blocked?: boolean } | null,  // result of probeFullDiskAccess()
 *   accessibilityTrusted?: boolean | null,                  // null = not probed / unknown
 *   automationTrusted?: boolean | null,                     // Messages; null = not probed / unknown (can't probe synchronously)
 *   mailAutomationTrusted?: boolean | null,                 // Mail; null = not probed / unknown (can't probe synchronously)
 * }} [o]
 * @returns {{
 *   platform: string,
 *   readReady: boolean,
 *   permissions: Array<{ id, name, required, status, unlocks, reasoning, howToGrant, settingsUrl }>,
 *   summary: string,
 *   agentGuidance: string,
 * }}
 */
function buildPermissions({
  platform = process.platform,
  fda = null,
  accessibilityTrusted = null,
  automationTrusted = null,
  mailAutomationTrusted = null,
} = {}) {
  const isMac = platform === 'darwin';
  const fdaGranted = Boolean(fda && fda.granted);

  // status: 'granted' | 'not-granted' | 'unknown' | 'not-applicable'
  const fdaStatus = !isMac ? 'not-applicable' : fdaGranted ? 'granted' : 'not-granted';
  // A tri-state probe (true/false/null) → status; null means "we couldn't read it" (unknown).
  const triStatus = (val) =>
    !isMac ? 'not-applicable' : val === true ? 'granted' : val === false ? 'not-granted' : 'unknown';
  const axStatus = triStatus(accessibilityTrusted);
  // Automation (AppleEvents) has no synchronous probe API — it reads 'unknown' until a send either
  // succeeds or is denied, which is exactly when the caller can pass automationTrusted.
  const autoStatus = triStatus(automationTrusted);
  const mailAutoStatus = triStatus(mailAutomationTrusted);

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
      id: 'automation',
      name: 'Automation (Messages)',
      required: false,
      status: autoStatus,
      unlocks: ['imessage-send'],
      reasoning:
        'To SEND an iMessage/SMS for you — for example “message everyone in this circle” — Dunbar asks the ' +
        'macOS Messages app to send it, and macOS gates one app controlling another behind Automation ' +
        'access. Reading your messages does NOT need this; only sending does. The first send triggers a ' +
        'one-time “Dunbar wants to control Messages” prompt — allowing it is the grant.',
      howToGrant:
        'Allow the one-time “Dunbar wants to control Messages” prompt on the first send, or open System ' +
        'Settings ▸ Privacy & Security ▸ Automation, find Dunbar, and switch ON “Messages.”',
      settingsUrl: AUTOMATION_SETTINGS_URL,
    },
    {
      id: 'automation-mail',
      name: 'Automation (Mail)',
      required: false,
      status: mailAutoStatus,
      unlocks: ['email-send'],
      reasoning:
        'To EMAIL someone for you — for example message_circle with channel "email", or "auto" for a ' +
        'person who has an email but no phone — Dunbar asks the macOS Mail app to send it, and macOS ' +
        'gates one app controlling another behind Automation access. This is a SEPARATE grant from ' +
        'controlling Messages, and Mail must have an account set up. The first email triggers a one-time ' +
        '“Dunbar wants to control Mail” prompt — allowing it is the grant.',
      howToGrant:
        'Allow the one-time “Dunbar wants to control Mail” prompt on the first email, or open System ' +
        'Settings ▸ Privacy & Security ▸ Automation, find Dunbar, and switch ON “Mail.”',
      settingsUrl: AUTOMATION_SETTINGS_URL,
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
      'iMessage/WhatsApp; SENDING needs a per-channel grant — Automation to send an iMessage/SMS or an ' +
      'email (controlling Messages and Mail are SEPARATE Automation grants; message_circle may need ' +
      'either or both), Accessibility to send on WhatsApp. These grants happen in macOS System Settings — ' +
      'Dunbar can open the right pane (call again with openSettings: "full-disk-access" | "automation" | ' +
      '"accessibility"), but the user must flip the switch themselves, and Full Disk Access needs a ' +
      'relaunch to take effect.',
  };
}

module.exports = { buildPermissions, ACCESSIBILITY_SETTINGS_URL, AUTOMATION_SETTINGS_URL };
