import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import dgram from 'node:dgram';
import { DhSocket } from '../../src/protocol/dhhttp.js';
import { punchPackets, directConnect, Datagrams } from '../../src/transport/direct.js';
import { bodies, BodyType, decodePacket, encodePacket, parseBody } from '../../src/protocol/ptcp.js';

// Built with the same expressions as the Python dh-p2p tunnel (main.py), fixed inputs.
const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'punch-vectors.json'), 'utf8'));
const hex = (s: string) => Buffer.from(s, 'hex');

test('hole-punch packets match the Python tunnel byte for byte', () => {
  const [lh, lp] = v.local.split(':');
  const p = punchPackets(hex(v.identify), { host: v.pub[0], port: v.pub[1] }, { host: lh, port: Number(lp) }, hex(v.cookie), hex(v.transId));
  assert.equal(p.first.toString('hex'), v.first);
  assert.equal(p.second(hex(v.replyTransId)).toString('hex'), v.second);
  assert.equal(p.auth(hex(v.replyTransId)).toString('hex'), v.auth);
});

// ------------------------------------------------------------------ fake device over UDP

/** A device that answers the punch like a CP Plus DVR, then speaks PTCP. */
async function fakeDirectDevice(behaviour: { answerPunch: boolean; authenticated: boolean; sign: Buffer }) {
  const sock = dgram.createSocket('udp4');
  await new Promise<void>(r => sock.bind(0, '127.0.0.1', r));
  const port = sock.address().port;
  const seen = { punches: 0, authTrailers: 0, sign: null as Buffer | null, fin: false };
  let sent = 0;
  let recv = 0;
  let lmid = 1;
  const reply = (to: dgram.RemoteInfo, body: Buffer) => {
    sock.send(encodePacket({ sent, recv, pid: 0xffff, lmid: lmid++, rmid: 0, body }), to.port, to.address);
    sent += body.length;
  };
  sock.on('message', (msg, from) => {
    const p = decodePacket(msg);
    if (!p) {
      seen.punches++;
      if (msg[3] === 0xf3) seen.authTrailers++;
      if (!behaviour.answerPunch) return;
      if (msg[0] === 0xff) {
        // Answer the first punch: bytes 8..20 carry our transaction id
        const answer = Buffer.alloc(44);
        answer.write('reply-trans!', 8, 'latin1');
        sock.send(answer, from.port, from.address);
        if (behaviour.authenticated) setTimeout(() => sock.send(Buffer.alloc(30), from.port, from.address), 5);
        for (let i = 0; i < 4; i++) setTimeout(() => sock.send(Buffer.alloc(20), from.port, from.address), 10 + i);
      }
      return;
    }
    if (p.body.length === 0) return;
    recv += p.body.length;
    const b = parseBody(p.body);
    if (b.type === 'sync') reply(from, bodies.sync());
    else if (b.type === 'command' && b.code === BodyType.Auth) {
      seen.sign = Buffer.from(b.payload);
      reply(from, bodies.command(BodyType.AuthAck));
    } else if (b.type === 'command' && b.code === BodyType.AuthFin) seen.fin = true;
    else reply(from, Buffer.alloc(0));
  });
  return { port, seen, close: () => sock.close() };
}

test('direct: punch, receive window, SYNC and the sign exchange with a fake device', async () => {
  const sign = Buffer.from('0123456789abcdef');
  const dev = await fakeDirectDevice({ answerPunch: true, authenticated: true, sign });
  const sock = new DhSocket();
  await sock.bind();
  const rx = new Datagrams(sock);
  try {
    const r = await directConnect({
      sock,
      rx,
      identify: Buffer.alloc(8, 1),
      pubAddr: `127.0.0.1:${dev.port}`,
      localAddr: '192.168.1.50:37777',
      sign,
      authenticated: true,
      windowMs: 100,
      timeoutMs: 2000,
    });
    assert.equal(r.peer.port, dev.port);
    await new Promise(res => setTimeout(res, 50));
    assert.ok(dev.seen.sign?.equals(sign), 'the sign reached the device in 0x19');
    assert.ok(dev.seen.fin, '0x1b sent');
    assert.equal(dev.seen.authTrailers, 5, 'authenticated trailer sent 5 times');
    r.session.close('test done');
  } finally {
    sock.close();
    dev.close();
  }
});

test('direct: a device that never answers the punch fails fast (auto then uses the relay)', async () => {
  const dev = await fakeDirectDevice({ answerPunch: false, authenticated: false, sign: Buffer.alloc(0) });
  const sock = new DhSocket();
  await sock.bind();
  try {
    const t0 = Date.now();
    await assert.rejects(
      directConnect({
        sock,
        identify: Buffer.alloc(8, 1),
        pubAddr: `127.0.0.1:${dev.port}`,
        localAddr: '192.168.1.50:37777',
        sign: Buffer.alloc(16),
        authenticated: false,
        windowMs: 100,
        timeoutMs: 300,
      }),
      /did not answer the hole punch/,
    );
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(dev.seen.punches, 1);
  } finally {
    sock.close();
    dev.close();
  }
});
