import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveSession } from '../auth/storage.js';
import { CentsysError } from '../errors.js';
import { test } from '../test-compat.test-support.js';
import { CloudGateway } from './gateway.js';

const gate = {
  name: 'Gate',
  serialNumber: '00112233445566778899AABB',
  macAddress: 'AA:BB:CC:DD:EE:FF',
  enableControl: true,
};
const live = {
  state: 'closed',
  obstruction: null,
  inhibited: false,
  batteryVoltage: 13.4,
};
async function setup(
  t,
  runSession,
  { region = 'za', timeZone = undefined, onTiming = undefined, status = () => 2 } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'centsys-gateway-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await saveSession({ mobileNumber: '+27820000000', region, token: 'fake' }, directory);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname;
    if (path === '/GetCertificate') return Response.json({ pfxBase64: 'AAAA', password: 'fake' });
    assert.equal(path, '/GetOperatorOverview');
    return Response.json([{ operatorSerialNumber: gate.serialNumber, operatorStatus: status() }]);
  });
  return new CloudGateway(directory, undefined, {
    runSession,
    ...(timeZone ? { timeZone } : {}),
    ...(onTiming ? { onTiming } : {}),
  });
}
test('cached HTTPS Closed cannot keep an offline controller available', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let probes = 0,
    offline = false;
  const gateway = await setup(t, async (options) => {
    probes++;
    assert.equal(options.target, undefined);
    if (offline) throw new CentsysError('timeout');
    return { live, activated: false };
  });
  const signal = new AbortController().signal;
  const first = await gateway.read([gate], signal);
  assert.equal(probes, 1);
  assert.equal(first[0].liveVerifiedAt, 100000);
  t.mock.timers.tick(15000);
  assert.equal(
    (await gateway.read([gate], signal))[0].liveVerifiedAt,
    100000,
    'HTTP receipt cannot renew live proof',
  );
  assert.equal(probes, 1);
  offline = true;
  t.mock.timers.tick(15001);
  await assert.rejects(gateway.read([gate], signal), (e) => e.code === 'timeout');
  assert.equal(probes, 2);
  offline = false;
  assert.equal((await gateway.read([gate], signal))[0].state, 'closed');
  assert.equal(probes, 3);
});
test('monitoring without a validated address cannot expose cached state as available', async (t) => {
  const gateway = await setup(t, async () => assert.fail('No identity without an address'));
  await assert.rejects(
    gateway.read([{ ...gate, macAddress: undefined }], new AbortController().signal),
    (e) => e.code === 'state-unavailable',
  );
});

test('control cancels monitoring and waits for MQTT teardown before connecting', async (t) => {
  let started: () => void;
  let release: () => void;
  const monitoringStarted = new Promise((r) => {
    started = r;
  });
  const cleanup = new Promise((r) => {
    release = r;
  });
  let monitorAborted = false,
    commands = 0;
  const gateway = await setup(t, async (options) => {
    if (options.target === undefined) {
      started();
      await new Promise((resolve) =>
        options.signal.addEventListener('abort', resolve, { once: true }),
      );
      monitorAborted = true;
      await cleanup;
      throw new CentsysError('cancelled');
    }
    commands++;
    assert.equal(monitorAborted, true);
    options.onState(live);
    await options.beforeActivation();
    return { live, activated: false };
  });
  const signal = new AbortController().signal;
  const read = gateway.read([gate], signal);
  const rejected = assert.rejects(read, (e) => e.code === 'cancelled');
  await monitoringStarted;
  const command = gateway.activate(gate, 'closed', signal, () => {});
  await new Promise((r) => setImmediate(r));
  assert.equal(commands, 0, 'command cannot overlap monitoring teardown');
  await assert.rejects(gateway.read([gate], signal), (e) => e.code === 'busy');
  release();
  await rejected;
  assert.equal((await command).activated, false);
  assert.equal(commands, 1);
});
test('changed credentials or protocol address cannot reuse earlier live proof', async (t) => {
  let probes = 0;
  const gateway = await setup(t, async () => {
    probes++;
    return { live, activated: false };
  });
  const signal = new AbortController().signal;
  await gateway.read([gate], signal);
  await saveSession(
    { mobileNumber: '+27820000000', region: 'za', token: 'replacement' },
    gateway.directory,
  );
  await gateway.read([gate], signal);
  assert.equal(probes, 2);
  await gateway.read([{ ...gate, macAddress: 'AA:BB:CC:DD:EE:00' }], signal);
  assert.equal(probes, 3);
});

test('a UI session lease blocks runtime monitoring and activation before MQTT connects', async (t) => {
  const { withSessionLock } = await import('../auth/session-lock.js');
  const gateway = await setup(t, async () => assert.fail('Competing MQTT connection'));
  const signal = new AbortController().signal;
  await withSessionLock(gateway.directory, signal, async () => {
    await assert.rejects(gateway.read([gate], signal), (e) => e.code === 'busy');
    await assert.rejects(
      gateway.activate(gate, 'open', signal, () => {}),
      (e) => e.code === 'busy',
    );
  });
});

test('Australian accounts get live state and control with the configured time zone', async (t) => {
  const calls = [];
  const gateway = await setup(
    t,
    async (options) => {
      calls.push({
        region: options.session.region,
        target: options.target,
        timeZone: options.timeZone,
      });
      return { live, activated: options.target !== undefined };
    },
    { region: 'au', timeZone: 'Australia/Adelaide' },
  );
  const signal = new AbortController().signal;
  assert.equal((await gateway.read([gate], signal))[0].state, 'closed');
  await gateway.activate(gate, 'open', signal, () => {});
  assert.deepEqual(calls, [
    { region: 'au', target: undefined, timeZone: undefined },
    { region: 'au', target: 'open', timeZone: 'Australia/Adelaide' },
  ]);
});

test('each command reports its timing once, on success and failure, and monitoring never does', async (t) => {
  const timings = [];
  let fail = false;
  const gateway = await setup(
    t,
    async (options) => {
      options.onStageEnd?.('connect');
      if (fail && options.target) throw new CentsysError('timeout');
      return { live, activated: options.target !== undefined };
    },
    { onTiming: (timing) => timings.push(timing) },
  );
  const signal = new AbortController().signal;
  await gateway.read([gate], signal);
  assert.equal(timings.length, 0);
  await gateway.activate(gate, 'open', signal, () => {});
  fail = true;
  await assert.rejects(gateway.activate(gate, 'open', signal, () => {}));
  assert.equal(timings.length, 2);
  for (const { target, steps } of timings) {
    assert.equal(target, 'open');
    assert.deepEqual(
      steps.map(({ step }) => step),
      ['stop-monitoring', 'certificate', 'connect'],
    );
    assert.ok(steps.every(({ ms }) => ms >= 0));
  }
});

test('commands use the current cloud position while obstruction readings are recent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let status = 2;
  const known = [];
  const gateway = await setup(
    t,
    async (options) => {
      if (options.target === undefined) return { live, activated: false };
      known.push(await options.knownState);
      return { live, activated: true };
    },
    { status: () => status },
  );
  const signal = new AbortController().signal;
  const activate = (target) => gateway.activate(gate, target, signal, () => {});
  await activate('open');
  assert.equal(known.pop(), undefined, 'no live reading yet');
  await gateway.read([gate], signal);
  await activate('open');
  assert.deepEqual(known.pop(), { live, expiresAt: 190_000 });
  status = 1;
  t.mock.timers.tick(60_000);
  await activate('closed');
  assert.deepEqual(
    known.pop(),
    { live: { ...live, state: 'open' }, expiresAt: 190_000 },
    'position is fetched per command, without extending the reading',
  );
  t.mock.timers.tick(30_001);
  await activate('closed');
  assert.equal(known.pop(), undefined, 'an acknowledgement never renews obstruction readings');
});
test('an accepted trigger keeps the gate available so movement shows without a new probe', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let probes = 0;
  let status = 2;
  const gateway = await setup(
    t,
    async (options) => {
      if (options.target === undefined) probes++;
      return { live, activated: options.target !== undefined };
    },
    { status: () => status },
  );
  const signal = new AbortController().signal;
  await gateway.read([gate], signal);
  t.mock.timers.tick(19_000);
  await gateway.activate(gate, 'open', signal, () => {});
  status = 5;
  t.mock.timers.tick(2_000);
  const [row] = await gateway.read([gate], signal);
  assert.equal(row.state, 'opening');
  assert.equal(row.liveVerifiedAt, 119_000);
  assert.equal(probes, 1);
});
test('a command that interrupts monitoring still knows the last live reading', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let hang = false;
  let known: unknown;
  const started = Promise.withResolvers<void>();
  const gateway = await setup(t, async (options) => {
    if (options.target) {
      known = await options.knownState;
      return { live, activated: true };
    }
    if (!hang) return { live, activated: false };
    started.resolve();
    return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(new CentsysError('cancelled')));
    });
  });
  const signal = new AbortController().signal;
  await gateway.read([gate], signal);
  t.mock.timers.tick(21_000);
  hang = true;
  const interrupted = assert.rejects(gateway.read([gate], signal));
  await started.promise;
  await gateway.activate(gate, 'open', signal, () => {});
  await interrupted;
  assert.deepEqual(known, { live, expiresAt: 190_000 });
});
