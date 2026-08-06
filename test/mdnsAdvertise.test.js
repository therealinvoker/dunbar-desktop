'use strict';

// Unit tests for the desktop mDNS advertiser (node:test, no real multicast). The advertiser registers
// through Apple's system responder by running `dns-sd -R` as a managed child, because the previous
// pure-JS responder reported success while publishing nothing macOS could see. These tests pin the
// contract that matters: the exact command handed to `dns-sd`, that success is reported ONLY on a
// CONFIRMED registration, that every failure path is non-fatal (the sync server must never come down
// with the advert), and that stop() retracts the registration.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  SERVICE_TYPE,
  SERVICE_PROTOCOL,
  SYNC_MDNS_FULLTYPE,
  DNS_SD_BIN,
  buildAdvertiseConfig,
  buildDnsSdArgs,
  advertiseSyncService,
  createSyncAdvertiser,
} = require('../lib/mdnsAdvertise');

/**
 * A stand-in for the `dns-sd` child process: an EventEmitter with piped stdout/stderr and a kill()
 * that records the signal, so a test can replay the real tool's output and observe teardown.
 */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killed = true;
    child.killSignals.push(signal);
    return true;
  };
  return child;
}

/** The exact confirmation line Apple's `dns-sd -R` prints once the service is live on the network. */
const CONFIRMATION_LINE =
  'Got a reply for service Dunbar (Mac)._dunbarsync._tcp.local.: Name now registered and active';

/** Advertise with the child process + orphan reaper stubbed out; returns { handle, child, spawns }. */
function advertiseWithFakeChild(opts = {}) {
  const spawns = [];
  const child = opts.child || fakeChild();
  const handle = advertiseSyncService({
    port: 62348,
    token: 'secret-token',
    execFileSyncFn: () => {},
    spawnFn: (bin, args, spawnOpts) => {
      spawns.push({ bin, args, spawnOpts });
      return child;
    },
    ...opts,
  });
  return { handle, child, spawns };
}

test('SYNC_MDNS_FULLTYPE composes the DNS-SD type the phone browses for', () => {
  assert.equal(SERVICE_TYPE, 'dunbarsync');
  assert.equal(SERVICE_PROTOCOL, 'tcp');
  assert.equal(SYNC_MDNS_FULLTYPE, '_dunbarsync._tcp');
});

test('buildDnsSdArgs registers the service type, port, and token TXT with Apple’s responder', () => {
  const args = buildDnsSdArgs({ port: 62348, token: 'tok-123' });

  assert.deepEqual(args, ['-R', 'Dunbar (Mac)', '_dunbarsync._tcp', 'local', '62348', 'token=tok-123', 'v=1']);
});

test('buildDnsSdArgs coerces a missing token to an empty TXT value (never "undefined" on the wire)', () => {
  const args = buildDnsSdArgs({ port: 1 });

  assert.equal(args[args.length - 2], 'token=');
});

test('buildAdvertiseConfig (fallback responder) carries the port and the token TXT', () => {
  const cfg = buildAdvertiseConfig({ port: 5051, token: 'tok-123' });

  assert.equal(cfg.type, 'dunbarsync');
  assert.equal(cfg.protocol, 'tcp');
  assert.equal(cfg.port, 5051);
  assert.deepEqual(cfg.txt, { token: 'tok-123', v: '1' });
  assert.equal(cfg.name, 'Dunbar (Mac)');
});

test('advertiseSyncService spawns dns-sd with the registration argv and no shell', () => {
  const { handle, spawns } = advertiseWithFakeChild();

  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].bin, DNS_SD_BIN);
  assert.deepEqual(spawns[0].args, [
    '-R',
    'Dunbar (Mac)',
    '_dunbarsync._tcp',
    'local',
    '62348',
    'token=secret-token',
    'v=1',
  ]);
  // An argv array with no `shell` option: a name/token with shell metacharacters can never be executed.
  assert.equal(spawns[0].spawnOpts.shell, undefined);
  assert.equal(handle.transport, 'dns-sd');

  handle.stop();
});

test('advertiseSyncService reports success ONLY after the system responder confirms registration', async () => {
  const { handle, child } = advertiseWithFakeChild();

  // Before the confirmation line the advert must NOT count as registered — that optimistic claim is
  // exactly the bug this replaced (the old library logged "advertised" off its own internal state).
  assert.equal(handle.registered, false);

  child.stdout.emit('data', Buffer.from(`Registering Service Dunbar (Mac)._dunbarsync._tcp.local port 62348\n`));
  assert.equal(handle.registered, false, 'the "Registering" line is an intent, not a confirmation');

  child.stdout.emit('data', Buffer.from(CONFIRMATION_LINE));
  const result = await handle.whenRegistered;

  assert.equal(result.ok, true);
  assert.equal(result.transport, 'dns-sd');
  assert.equal(handle.registered, true);

  handle.stop();
});

test('advertiseSyncService reports an unconfirmed advert when dns-sd exits before registering', async () => {
  const { handle, child } = advertiseWithFakeChild();

  child.stderr.emit('data', Buffer.from('name conflict'));
  child.emit('exit', 1, null);
  const result = await handle.whenRegistered;

  assert.equal(result.ok, false);
  assert.equal(handle.registered, false);
  assert.match(result.detail, /exited before confirming registration/);
  assert.match(result.detail, /name conflict/);
});

test('advertiseSyncService reports an unconfirmed advert when no confirmation arrives in time', async () => {
  const { handle } = advertiseWithFakeChild({ confirmTimeoutMs: 5 });

  const result = await handle.whenRegistered;

  assert.equal(result.ok, false);
  assert.equal(handle.registered, false);
  assert.match(result.detail, /no registration confirmation/);

  handle.stop();
});

test('advertiseSyncService stop() kills the dns-sd child (retracting the registration) and is idempotent', async () => {
  const { handle, child } = advertiseWithFakeChild();
  child.stdout.emit('data', Buffer.from(CONFIRMATION_LINE));
  await handle.whenRegistered;

  handle.stop();
  handle.stop(); // idempotent — no double kill

  assert.deepEqual(child.killSignals, ['SIGTERM']);
});

test('advertiseSyncService stop() settles whenRegistered so a caller never waits on a dead advert', async () => {
  const { handle } = advertiseWithFakeChild();

  handle.stop();
  const result = await handle.whenRegistered;

  assert.equal(result.ok, false);
  assert.match(result.detail, /stopped before registration/);
});

test('advertiseSyncService reaps an orphaned registration BEFORE spawning its own', () => {
  const calls = [];
  advertiseWithFakeChild({
    execFileSyncFn: (bin, args) => {
      calls.push({ bin, args });
    },
  }).handle.stop();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, '/usr/bin/pkill');
  // Narrow match: only `dns-sd -R` REGISTRATIONS of our own service type, so a developer's `-B` browse
  // (or any other app's advert) is never killed.
  assert.match(calls[0].args.join(' '), /dns-sd \+-R .*_dunbarsync/);
});

test('advertiseSyncService survives a reaper failure (pkill missing / nothing matched)', () => {
  assert.doesNotThrow(() => {
    const { handle } = advertiseWithFakeChild({
      execFileSyncFn: () => {
        throw new Error('pkill exited 1');
      },
    });
    handle.stop();
  });
});

test('advertiseSyncService falls back to the pure-JS responder when dns-sd cannot be spawned', async () => {
  const published = [];
  const bonjour = {
    publish: (cfg) => {
      published.push(cfg);
      return { stop() {} };
    },
    unpublishAll: (cb) => cb(),
    destroy: () => {},
  };

  const handle = advertiseSyncService({
    port: 62348,
    token: 'secret-token',
    execFileSyncFn: () => {},
    spawnFn: () => {
      throw new Error('spawn ENOENT');
    },
    bonjourFactory: () => bonjour,
  });
  const result = await handle.whenRegistered;

  assert.equal(handle.transport, 'bonjour-service');
  assert.equal(published.length, 1);
  assert.equal(published[0].port, 62348);
  assert.equal(published[0].txt.token, 'secret-token');
  // The fallback publishes, but macOS gives us no way to confirm it — so it must never report success.
  assert.equal(result.ok, false);
  assert.match(result.detail, /cannot be confirmed/);

  assert.doesNotThrow(() => handle.stop());
});

test('advertiseSyncService falls back when dns-sd emits a spawn error asynchronously', async () => {
  const child = fakeChild();
  const bonjour = {
    publish: () => ({ stop() {} }),
    unpublishAll: (cb) => cb(),
    destroy: () => {},
  };
  const { handle } = advertiseWithFakeChild({ child, bonjourFactory: () => bonjour });

  child.emit('error', new Error('spawn /usr/bin/dns-sd ENOENT'));
  const result = await handle.whenRegistered;

  assert.equal(handle.transport, 'bonjour-service');
  assert.equal(result.ok, false);
  assert.match(result.detail, /ENOENT/);
});

test('advertiseSyncService never throws when BOTH the system responder and the fallback fail', async () => {
  let handle;
  assert.doesNotThrow(() => {
    handle = advertiseSyncService({
      port: 62348,
      token: 't',
      execFileSyncFn: () => {},
      spawnFn: () => {
        throw new Error('spawn ENOENT');
      },
      bonjourFactory: () => {
        throw new Error('mDNS responder unavailable');
      },
    });
  });
  const result = await handle.whenRegistered;

  assert.equal(result.ok, false);
  assert.equal(result.transport, 'none');
  assert.match(handle.error.message, /unavailable/);
  assert.doesNotThrow(() => handle.stop());
});

test('advertiseSyncService is a no-op without a port (nothing to advertise)', async () => {
  let spawned = false;
  const handle = advertiseSyncService({
    token: 't',
    spawnFn: () => {
      spawned = true;
      return fakeChild();
    },
  });
  const result = await handle.whenRegistered;

  assert.equal(spawned, false);
  assert.equal(result.ok, false);
  assert.equal(result.transport, 'none');
  assert.doesNotThrow(() => handle.stop());
});

// ── THE ADVERT MUST NAME THE PORT THAT IS ACTUALLY BOUND ─────────────────────────────────────────────
//
// A stale advert is worse than no advert: the phone's discovery resolves it, dials a dead socket, and
// reports "Couldn't reach your Mac" while a healthy server listens on a different port.

/** A recording stand-in for `advertiseSyncService` — captures the coords it was asked to publish. */
function recordingAdvertiser() {
  const published = [];
  const advertiseFn = ({ port, token, name }) => {
    const handle = { port, token, name, stopped: false, stop: () => { handle.stopped = true; } };
    published.push(handle);
    return handle;
  };
  return { published, advertiseFn };
}

test('createSyncAdvertiser publishes the port the server actually bound', () => {
  const { published, advertiseFn } = recordingAdvertiser();
  const advertiser = createSyncAdvertiser({ advertiseFn });

  const { changed } = advertiser.ensure({ port: 55432, token: 'tok' });

  assert.equal(changed, true);
  assert.equal(advertiser.advertisedPort, 55432);
  assert.deepEqual(published.map((p) => p.port), [55432]);
  assert.equal(published[0].token, 'tok');
});

test('createSyncAdvertiser re-advertises when the bound port MOVES, retracting the stale record', () => {
  // The EADDRINUSE fallback path: the server came up somewhere else, so the record on the wire has to
  // follow it or it actively misleads the phone.
  const { published, advertiseFn } = recordingAdvertiser();
  const advertiser = createSyncAdvertiser({ advertiseFn });

  advertiser.ensure({ port: 62348, token: 'tok' });
  const { changed } = advertiser.ensure({ port: 55432, token: 'tok' });

  assert.equal(changed, true);
  assert.equal(advertiser.advertisedPort, 55432);
  assert.deepEqual(published.map((p) => p.port), [62348, 55432]);
  assert.equal(published[0].stopped, true, 'the advert for the old port must be retracted');
  assert.equal(published[1].stopped, false);
});

test('createSyncAdvertiser is a no-op for unchanged coords (no responder churn)', () => {
  // Re-registering on every bind would blank the service off the network between retractions, so the
  // caller can drive this unconditionally only if an unchanged call does nothing.
  const { published, advertiseFn } = recordingAdvertiser();
  const advertiser = createSyncAdvertiser({ advertiseFn });

  advertiser.ensure({ port: 55432, token: 'tok' });
  const { changed } = advertiser.ensure({ port: 55432, token: 'tok' });

  assert.equal(changed, false);
  assert.equal(published.length, 1);
  assert.equal(published[0].stopped, false);
});

test('createSyncAdvertiser re-advertises when the TOKEN rotates on the same port', () => {
  // The phone only accepts an advert whose TXT token matches the one it stored at pairing, so a token
  // change has to reach the wire too.
  const { published, advertiseFn } = recordingAdvertiser();
  const advertiser = createSyncAdvertiser({ advertiseFn });

  advertiser.ensure({ port: 55432, token: 'old' });
  advertiser.ensure({ port: 55432, token: 'new' });

  assert.deepEqual(published.map((p) => p.token), ['old', 'new']);
  assert.equal(published[0].stopped, true);
});

test('createSyncAdvertiser stop() retracts the advert and is idempotent', () => {
  const { published, advertiseFn } = recordingAdvertiser();
  const advertiser = createSyncAdvertiser({ advertiseFn });

  advertiser.ensure({ port: 55432, token: 'tok' });
  advertiser.stop();
  advertiser.stop();

  assert.equal(published[0].stopped, true);
  assert.equal(advertiser.advertisedPort, 0);
  assert.equal(advertiser.handle, null);
});

test('createSyncAdvertiser survives a stop() that throws (mDNS never takes the server down)', () => {
  const advertiser = createSyncAdvertiser({
    advertiseFn: () => ({
      stop: () => {
        throw new Error('responder already gone');
      },
    }),
  });

  advertiser.ensure({ port: 55432, token: 'tok' });

  assert.doesNotThrow(() => advertiser.stop());
  assert.equal(advertiser.advertisedPort, 0);
});
