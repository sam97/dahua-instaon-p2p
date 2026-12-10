import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Supervisor, SupervisorState } from '../src/supervisor.js';
import { Tunnel } from '../src/transport/tunnel.js';
import { DeviceAuthFailed } from '../src/transport/handshake.js';
import { MissingClientCredentials } from '../src/protocol/profiles.js';
import { FakeDevice, linkedSessions, until } from './helpers/fake-device.js';

/** An `open` that hands out tunnels to fresh fake devices, and remembers them. */
function fakeCloud(script: (attempt: number) => 'ok' | Error | 'hang' = () => 'ok') {
  const made: { tunnel: Tunnel; device: FakeDevice; cut: () => void }[] = [];
  let attempts = 0;
  const open = async () => {
    const outcome = script(++attempts);
    if (outcome === 'hang') return new Promise<Tunnel>(() => {});
    if (outcome instanceof Error) throw outcome;
    const link = linkedSessions({}, { idleTimeoutMs: 300 });
    const device = new FakeDevice(link.device);
    const tunnel = Tunnel.attach(link.client);
    tunnel.once('closed', () => setTimeout(() => link.device.close(), 200));
    made.push({ tunnel, device, cut: link.cut });
    return tunnel;
  };
  return { open, made, attempts: () => attempts };
}

const base = { serial: 'TEST', backoffSeconds: [0.05, 0.1, 0.2] };

function states(sup: Supervisor): SupervisorState[] {
  const seen: SupervisorState[] = [];
  sup.on('state', (s: SupervisorState) => seen.push(s));
  return seen;
}

test('reconnects after the device goes silent', async () => {
  const cloud = fakeCloud();
  const sup = new Supervisor({ ...base, open: cloud.open });
  const seen = states(sup);
  sup.start();
  assert.ok(await sup.waitReady(2000));
  cloud.made[0].cut(); // device silent: the session closes after its idle timeout
  await until(() => cloud.made.length === 2 && sup.ready, 5000, 'second session');
  assert.deepEqual(seen.slice(0, 4), ['connecting', 'ready', 'backoff', 'connecting']);
  assert.equal(sup.stats.sessions, 2);
  await sup.stop();
  assert.equal(sup.state, 'stopped');
});

test('retries at least every networkRetrySeconds while the network is down', async () => {
  const dnsDown = () => Object.assign(new Error('getaddrinfo EAI_AGAIN cloud.example.com'), { code: 'EAI_AGAIN' });
  const cloud = fakeCloud(n => (n < 4 ? dnsDown() : 'ok'));
  const sup = new Supervisor({ ...base, backoffSeconds: [0.05, 30, 300], networkRetrySeconds: 0.1, open: cloud.open });
  const details: string[] = [];
  sup.on('state', (s: SupervisorState, d?: string) => s === 'backoff' && details.push(d ?? ''));
  sup.start();
  assert.ok(await sup.waitReady(3000), 'back within a second, not after the 30 s and 300 s steps');
  assert.deepEqual(details.map(d => /retrying in ([\d.]+) s/.exec(d)?.[1]), ['0.05', '0.1', '0.1']);
  await sup.stop();
});

test('other failures still back off fully', async () => {
  const cloud = fakeCloud(n => (n < 3 ? new Error('timeout waiting for 1.2.3.4:8800') : 'ok'));
  const sup = new Supervisor({ ...base, backoffSeconds: [0.05, 0.3], networkRetrySeconds: 0.01, open: cloud.open });
  const details: string[] = [];
  sup.on('state', (s: SupervisorState, d?: string) => s === 'backoff' && details.push(d ?? ''));
  sup.start();
  assert.ok(await sup.waitReady(3000));
  assert.deepEqual(details.map(d => /retrying in ([\d.]+) s/.exec(d)?.[1]), ['0.05', '0.3']);
  await sup.stop();
});

test('backs off further after each failed attempt', async () => {
  const cloud = fakeCloud(n => (n < 4 ? new Error('cloud timeout') : 'ok'));
  const sup = new Supervisor({ ...base, open: cloud.open });
  const details: string[] = [];
  sup.on('state', (s: SupervisorState, d?: string) => s === 'backoff' && details.push(d ?? ''));
  sup.start();
  assert.ok(await sup.waitReady(3000));
  assert.equal(cloud.attempts(), 4);
  assert.deepEqual(
    details.map(d => /retrying in ([\d.]+) s/.exec(d)?.[1]),
    ['0.05', '0.1', '0.2'],
  );
  assert.ok(details[0].includes('cloud timeout'));
  await sup.stop();
});

test('a missing client key stops supervision at once with a clear reason', async () => {
  const cloud = fakeCloud(() => new MissingClientCredentials('instaon', 'A', 'B'));
  const sup = new Supervisor({ ...base, open: cloud.open });
  const stopped = new Promise<string>(res => sup.on('state', (s: SupervisorState, d?: string) => s === 'stopped' && res(d ?? '')));
  sup.start();
  assert.match(await stopped, /client username and key/);
  assert.equal(cloud.attempts(), 1);
});

test('rejected credentials are retried, then given up on after authGiveUpMs', async () => {
  const cloud = fakeCloud(() => new DeviceAuthFailed('403 Forbidden'));
  const sup = new Supervisor({ ...base, backoffSeconds: [0.02], authGiveUpMs: 150, open: cloud.open });
  const stopped = new Promise<string>(res => sup.on('state', (s: SupervisorState, d?: string) => s === 'stopped' && res(d ?? '')));
  sup.start();
  assert.match(await stopped, /giving up: please check your keys/);
  assert.ok(cloud.attempts() > 2, 'retried before giving up');
});

test('an attempt past the readiness deadline is abandoned', async () => {
  const cloud = fakeCloud(n => (n === 1 ? 'hang' : 'ok'));
  // The hanging attempt never settles, so the supervisor must not wait for it forever:
  // here it hangs for good, so we only check the deadline fires.
  const sup = new Supervisor({ ...base, readyDeadlineMs: 100, open: cloud.open });
  const backoff = new Promise<string>(res => sup.on('state', (s: SupervisorState, d?: string) => s === 'backoff' && res(d ?? '')));
  const errors: string[] = [];
  sup.on('state', (s: SupervisorState) => s === 'connecting' && errors.push(String(sup.stats.lastError)));
  sup.start();
  await until(() => sup.stats.lastError?.includes('not ready within') ?? false, 2000, 'deadline');
  void backoff;
  await sup.stop();
});

test('listen() keeps its port across reconnects; clients wait for the next session', async () => {
  const cloud = fakeCloud();
  const sup = new Supervisor({ ...base, open: cloud.open });
  const port = await sup.listen({ port: 0 });
  assert.ok(await sup.waitReady(2000));
  cloud.made[0].cut();
  await until(() => !sup.ready, 3000, 'session down');
  // Connect while there is no session: the client is held, not refused
  const sock = net.connect(port, '127.0.0.1');
  sock.on('error', () => {});
  await new Promise(res => sock.once('connect', res));
  sock.write('DESCRIBE');
  await until(() => cloud.made.length === 2 && cloud.made[1].device.received.size === 1, 5000, 'data through the new session');
  sock.destroy();
  await sup.stop();
});

test('several failed connections in a row restart the session', async () => {
  const cloud = fakeCloud();
  const sup = new Supervisor({ ...base, maxFailedConnects: 2, open: cloud.open });
  sup.start();
  assert.ok(await sup.waitReady(2000));
  const first = cloud.made[0];
  first.device.maxRealms = 0; // the device refuses every connection
  await assert.rejects(sup.connect());
  assert.equal(first.tunnel.closed, false);
  await assert.rejects(sup.connect());
  assert.equal(first.tunnel.closed, true, 'closed after 2 failures');
  await until(() => sup.ready && cloud.made.length === 2, 3000, 'new session');
  const realm = await sup.connect();
  realm.destroy();
  await sup.stop();
});

test('on-demand: connects on the first connection, closes when idle', async () => {
  const cloud = fakeCloud();
  const sup = new Supervisor({ ...base, keepAlive: 'on-demand', idleCloseMs: 150, open: cloud.open });
  sup.start();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(cloud.attempts(), 0, 'no session until needed');
  assert.equal(sup.state, 'idle');
  const realm = await sup.connect();
  assert.equal(sup.state, 'ready');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(sup.state, 'ready', 'stays up while a connection is open');
  realm.destroy();
  await until(() => sup.state === 'idle', 3000, 'idle close');
  assert.equal(cloud.made[0].tunnel.closed, true);
  const again = await sup.connect();
  assert.equal(cloud.made.length, 2);
  again.destroy();
  await sup.stop();
});

test('stop() sends DISC for open connections', async () => {
  const cloud = fakeCloud();
  const sup = new Supervisor({ ...base, open: cloud.open });
  sup.start();
  const realm = await sup.connect();
  realm.on('error', () => {});
  const device = cloud.made[0].device;
  assert.equal(device.openRealms.length, 1);
  await sup.stop();
  await until(() => device.discs.length === 1, 2000, 'DISC at the device');
});

test("backoff details, the last error and 'down' reasons carry no serial, token or address", async () => {
  const leaks = ['/probe/device/ABCDEFGH12345678: 404 Not Found', 'timeout waiting for 203.0.113.7:8800'];
  const cloud = fakeCloud(n => (n <= leaks.length ? new Error(leaks[n - 1]) : 'ok'));
  const sup = new Supervisor({ ...base, backoffSeconds: [0.05], open: cloud.open });
  const details: string[] = [];
  sup.on('state', (s: SupervisorState, d?: string) => s === 'backoff' && details.push(d ?? ''));
  sup.start();
  await until(() => details.length === 2, 3000, 'two failed attempts');
  const lastError = sup.stats.lastError ?? '';
  assert.ok(await sup.waitReady(3000));
  for (const text of [...details, lastError]) {
    for (const leak of ['ABCDEFGH12345678', '203.0.113.7']) assert.ok(!text.includes(leak), `leaked ${leak}: ${text}`);
  }
  assert.match(details[0], /^\/probe\/device\/ABCD…5678: 404 Not Found; retrying in/);
  assert.match(details[1], /^timeout waiting for <address>:8800; retrying in/);
  await sup.stop();
});
