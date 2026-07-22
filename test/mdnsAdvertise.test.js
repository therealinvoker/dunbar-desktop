'use strict';

// Unit tests for the desktop Bonjour/mDNS advertiser (node:test, no real mDNS). Proves the published
// service config (type/protocol/port + token TXT), the injectable factory lifecycle, idempotent
// stop() (unpublish + destroy), and the never-throw contract when publishing fails.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SERVICE_TYPE,
  SERVICE_PROTOCOL,
  SYNC_MDNS_FULLTYPE,
  buildAdvertiseConfig,
  advertiseSyncService,
} = require('../lib/mdnsAdvertise');

test('SYNC_MDNS_FULLTYPE composes the DNS-SD type the phone browses for', () => {
  assert.equal(SERVICE_TYPE, 'dunbarsync');
  assert.equal(SERVICE_PROTOCOL, 'tcp');
  assert.equal(SYNC_MDNS_FULLTYPE, '_dunbarsync._tcp');
});

test('buildAdvertiseConfig carries the port and puts the session token in the TXT record', () => {
  const cfg = buildAdvertiseConfig({ port: 5051, token: 'tok-123' });

  assert.equal(cfg.type, 'dunbarsync');
  assert.equal(cfg.protocol, 'tcp');
  assert.equal(cfg.port, 5051);
  assert.deepEqual(cfg.txt, { token: 'tok-123', v: '1' });
  assert.equal(cfg.name, 'Dunbar (Mac)');
});

test('buildAdvertiseConfig coerces a missing token to an empty string (never undefined on the wire)', () => {
  const cfg = buildAdvertiseConfig({ port: 1 });

  assert.equal(cfg.txt.token, '');
});

test('advertiseSyncService publishes via the injected factory and stops idempotently', () => {
  const calls = { publish: [], stopped: 0, unpublished: 0, destroyed: 0 };
  const service = {
    stop: () => {
      calls.stopped += 1;
    },
  };
  const bonjour = {
    publish: (cfg) => {
      calls.publish.push(cfg);
      return service;
    },
    unpublishAll: (cb) => {
      calls.unpublished += 1;
      cb();
    },
    destroy: () => {
      calls.destroyed += 1;
    },
  };

  const handle = advertiseSyncService({ port: 5051, token: 'secret', bonjourFactory: () => bonjour });

  assert.equal(calls.publish.length, 1);
  assert.equal(calls.publish[0].port, 5051);
  assert.equal(calls.publish[0].txt.token, 'secret');
  assert.equal(handle.service, service);

  handle.stop();
  handle.stop(); // idempotent — no double teardown

  assert.equal(calls.stopped, 1);
  assert.equal(calls.unpublished, 1);
  assert.equal(calls.destroyed, 1);
});

test('advertiseSyncService returns a no-op handle (never throws) when publishing fails', () => {
  const handle = advertiseSyncService({
    port: 5051,
    token: 't',
    bonjourFactory: () => {
      throw new Error('mDNS responder unavailable');
    },
  });

  assert.equal(handle.service, null);
  assert.match(handle.error.message, /unavailable/);
  assert.doesNotThrow(() => handle.stop());
});

test('advertiseSyncService is a no-op without a port (nothing to advertise)', () => {
  let factoryCalled = false;
  const handle = advertiseSyncService({
    token: 't',
    bonjourFactory: () => {
      factoryCalled = true;
      return {};
    },
  });

  assert.equal(factoryCalled, false);
  assert.equal(handle.service, null);
  assert.doesNotThrow(() => handle.stop());
});
