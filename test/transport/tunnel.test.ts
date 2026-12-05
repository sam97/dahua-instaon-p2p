import { test } from 'node:test';
import '../helpers/keep-alive.js';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { Tunnel } from '../../src/transport/tunnel.js';
import { FakeDevice, linkedSessions, payload, until } from '../helpers/fake-device.js';

const realmId = (d: Duplex) => (d as unknown as { id: number }).id;

function readAll(d: Duplex, bytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    d.on('data', (c: Buffer) => {
      chunks.push(c);
      n += c.length;
      if (n >= bytes) resolve(Buffer.concat(chunks));
    });
    d.on('error', reject);
  });
}

test('two realms at once each get their own stream intact over a lossy link', async () => {
  const link = linkedSessions({ loss: 0.05, duplicate: 0.05, reorder: 0.1, seed: 7 });
  const device = new FakeDevice(link.device);
  const tunnel = Tunnel.attach(link.client);
  try {
    const [a, b] = await Promise.all([tunnel.connect(), tunnel.connect()]);
    assert.equal(tunnel.openRealms, 2);
    assert.equal(device.openRealms.length, 2, 'both bound without waiting for each other');
    const da = payload(150_000, 1);
    const db = payload(90_000, 2);
    const ra = readAll(a, da.length);
    const rb = readAll(b, db.length);
    device.stream(realmId(a), da);
    device.stream(realmId(b), db);
    assert.ok((await ra).equals(da));
    assert.ok((await rb).equals(db));
    a.write(Buffer.from('OPTIONS a'));
    b.write(Buffer.from('OPTIONS b'));
    await until(() => device.received.size === 2, 5000, 'client data at the device');
    assert.equal(Buffer.concat(device.received.get(realmId(a))!).toString(), 'OPTIONS a');
    assert.equal(Buffer.concat(device.received.get(realmId(b))!).toString(), 'OPTIONS b');
  } finally {
    tunnel.close('done');
    link.device.close();
  }
});

test('concurrent falls back to serial when the device refuses a second realm', async () => {
  const link = linkedSessions();
  const device = new FakeDevice(link.device);
  device.maxRealms = 1;
  const logs: string[] = [];
  const tunnel = Tunnel.attach(link.client, { log: m => logs.push(m) });
  try {
    const a = await tunnel.connect();
    const second = tunnel.connect();
    await until(() => tunnel.realmPolicy === 'serial', 3000, 'fallback to serial');
    assert.ok(logs.some(l => l.includes('one at a time')));
    a.destroy();
    const b = await second;
    assert.equal(tunnel.openRealms, 1);
    assert.ok(device.discs.includes(realmId(a)));
    b.destroy();
  } finally {
    tunnel.close('done');
    link.device.close();
  }
});

test('a reader that never reads loses only its own connection, past the buffer limit', async () => {
  const link = linkedSessions();
  const device = new FakeDevice(link.device);
  const tunnel = Tunnel.attach(link.client, { maxRealmBufferBytes: 64 * 1024 });
  try {
    const slow = await tunnel.connect();
    const fast = await tunnel.connect();
    const errored = new Promise<Error>(resolve => slow.once('error', resolve));
    const data = payload(40_000, 3);
    const got = readAll(fast, data.length);
    device.stream(realmId(slow), payload(200_000, 4)); // nobody reads `slow`
    device.stream(realmId(fast), data);
    assert.match((await errored).message, /reader too slow/);
    assert.ok((await got).equals(data), 'the other connection is unaffected');
    await until(() => device.discs.includes(realmId(slow)), 3000, 'DISC for the slow realm');
    assert.ok(!fast.destroyed);
    assert.equal(tunnel.closed, false);
  } finally {
    tunnel.close('done');
    link.device.close();
  }
});

test('a slow reader catches up from the buffer without losing bytes', async () => {
  const link = linkedSessions();
  const device = new FakeDevice(link.device);
  const tunnel = Tunnel.attach(link.client);
  try {
    const r = await tunnel.connect();
    const data = payload(300_000, 5);
    device.stream(realmId(r), data);
    await until(() => (r as unknown as { backlog: number }).backlog > 100_000, 5000, 'backlog');
    assert.ok((await readAll(r, data.length)).equals(data));
  } finally {
    tunnel.close('done');
    link.device.close();
  }
});

test('a duplicate packet followed by device silence ends in a clean close', async () => {
  const link = linkedSessions({}, { idleTimeoutMs: 400 });
  const device = new FakeDevice(link.device);
  const tunnel = Tunnel.attach(link.client);
  const r = await tunnel.connect();
  const realmError = new Promise<Error>(res => r.once('error', res));
  const got = readAll(r, 5);
  device.stream(realmId(r), Buffer.from('hello'));
  assert.equal((await got).toString(), 'hello');
  // The device repeats its last datagram, then goes silent (the 29 Nov hang)
  link.cut();
  const dup = link.client.stats.duplicatesIn;
  link.replayToClient();
  assert.equal(link.client.stats.duplicatesIn, dup + 1, 'the duplicate is recognised and dropped');
  const closed = await new Promise<string>(res => tunnel.once('closed', res));
  assert.equal(closed, 'peer silent');
  assert.match((await realmError).message, /tunnel closed \(peer silent\)/);
  assert.ok(r.destroyed, 'the realm is closed with the tunnel');
  link.device.close();
});

test('the local listener carries a TCP client through a realm', async () => {
  const link = linkedSessions();
  const device = new FakeDevice(link.device);
  const tunnel = Tunnel.attach(link.client);
  const server = await tunnel.listen(0);
  try {
    const port = (server.address() as net.AddressInfo).port;
    const sock = net.connect(port, '127.0.0.1');
    await new Promise(res => sock.once('connect', res));
    sock.write('DESCRIBE');
    await until(() => device.received.size === 1, 3000, 'data at the device');
    const [realm] = device.received.keys();
    const reply = payload(50_000, 9);
    const got = readAll(sock as unknown as Duplex, reply.length);
    device.stream(realm, reply);
    assert.ok((await got).equals(reply));
    sock.destroy();
    await until(() => device.discs.includes(realm), 3000, 'DISC after the client left');
  } finally {
    tunnel.close('done');
    link.device.close();
  }
});
