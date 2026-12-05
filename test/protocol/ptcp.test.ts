import test from 'node:test';
import '../helpers/keep-alive.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { bodies, Body, decodePacket, encodePacket, parseBody, PtcpSession, seqAfter } from '../../src/protocol/ptcp.js';

/** Two sessions joined by a link that loses, duplicates and reorders datagrams. */
function lossyPair(o: { loss: number; dup: number; maxDelayMs: number; seed?: number }) {
  let seed = o.seed ?? 1;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const deliver = (to: () => PtcpSession) => (d: Buffer) => {
    if (rand() < o.loss) return;
    const copies = rand() < o.dup ? 2 : 1;
    for (let i = 0; i < copies; i++) setTimeout(() => to().input(Buffer.from(d)), Math.floor(rand() * o.maxDelayMs));
  };
  const opts = { rtoMs: 40, ackDelayMs: 5, heartbeatMs: 60_000 };
  const a: PtcpSession = new PtcpSession({ ...opts, transmit: deliver(() => b) });
  const b: PtcpSession = new PtcpSession({ ...opts, transmit: deliver(() => a) });
  return { a, b };
}

function collect(s: PtcpSession, realm: number): Buffer[] {
  const out: Buffer[] = [];
  s.on('body', (x: Body) => {
    if (x.type === 'data' && x.realm === realm) out.push(Buffer.from(x.data));
  });
  return out;
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout');
    await new Promise(r => setTimeout(r, 10));
  }
}

test('packet header round-trips', () => {
  const p = { sent: 0xfffffff0, recv: 12, pid: 0x0000ffe7, lmid: 0x0aa0a316, rmid: 7, body: bodies.heartbeat() };
  const d = decodePacket(encodePacket(p))!;
  assert.deepEqual({ ...d, body: Buffer.from(d.body) }, p);
  assert.equal(decodePacket(Buffer.from('HTTP/1.1 200 OK\r\n\r\n')), null);
});

test('bodies parse back', () => {
  assert.deepEqual(parseBody(bodies.sync()), { type: 'sync' });
  assert.deepEqual(parseBody(bodies.heartbeat()), { type: 'heartbeat' });
  const d = parseBody(bodies.data(0xabcd, Buffer.from('hello')));
  assert.equal(d.type, 'data');
  assert.equal(d.type === 'data' && d.data.toString(), 'hello');
  const b = parseBody(bodies.bind(5, 554));
  assert.deepEqual(b, { type: 'bind', realm: 5, port: 554 });
  const s = parseBody(bodies.status(9, 'CONN'));
  assert.deepEqual(s, { type: 'status', realm: 9, status: 'CONN' });
});

test('sequence comparison wraps around', () => {
  assert.ok(seqAfter(5, 0xfffffff0));
  assert.ok(!seqAfter(0xfffffff0, 5));
  assert.ok(!seqAfter(7, 7));
});

test('in-order bytes, duplicates ignored, gaps parked until filled', () => {
  const sent: Buffer[] = [];
  const s = new PtcpSession({ transmit: d => sent.push(d), ackDelayMs: 1, heartbeatMs: 60_000 });
  const got = collect(s, 1);
  const pkt = (offset: number, text: string) =>
    encodePacket({ sent: offset, recv: 0, pid: 0, lmid: 1, rmid: 0, body: bodies.data(1, Buffer.from(text)) });
  const len = (text: string) => 12 + text.length;

  s.input(pkt(0, 'aa'));
  s.input(pkt(0, 'aa')); // duplicate
  s.input(pkt(len('aa') + len('bb'), 'cc')); // arrives before 'bb'
  assert.deepEqual(got.map(String), ['aa']);
  assert.equal(s.received, len('aa'));
  s.input(pkt(len('aa'), 'bb'));
  assert.deepEqual(got.map(String), ['aa', 'bb', 'cc']);
  assert.equal(s.received, len('aa') + len('bb') + len('cc'));
  assert.equal(s.stats.duplicatesIn, 1);
  assert.equal(s.stats.gapsFilled, 1);
  s.close();
});

test('the ACK never runs ahead of contiguous bytes', () => {
  const acks: number[] = [];
  const s = new PtcpSession({ transmit: d => acks.push(decodePacket(d)!.recv), ackDelayMs: 1, heartbeatMs: 60_000 });
  s.input(encodePacket({ sent: 100, recv: 0, pid: 0, lmid: 1, rmid: 0, body: bodies.heartbeat() }));
  assert.deepEqual(acks, [0]); // immediate ACK of where we are, not of offset 112
  s.close();
});

test('offsets survive 32-bit wrap-around', () => {
  const s = new PtcpSession({ transmit: () => {}, heartbeatMs: 60_000 });
  const got = collect(s, 2);
  (s as any).rcvNext = 0xfffffff8;
  const body = bodies.data(2, Buffer.from('wrap'));
  s.input(encodePacket({ sent: 0xfffffff8, recv: 0, pid: 0, lmid: 1, rmid: 0, body }));
  s.input(encodePacket({ sent: (0xfffffff8 + body.length) >>> 0, recv: 0, pid: 0, lmid: 2, rmid: 0, body }));
  assert.equal(got.length, 2);
  assert.equal(s.received, (0xfffffff8 + 2 * body.length) >>> 0);
  assert.equal(s.stats.recvWraps, 1);
  assert.equal(s.stats.bytesIn, 2 * body.length);
  s.close();
});

test('a lossy stream crossing 2^32 arrives intact, retransmissions included', async () => {
  const { a, b } = lossyPair({ loss: 0.05, dup: 0.05, maxDelayMs: 25, seed: 9 });
  // Both ends 64 KB before the wrap, as after ~4.8 h of a main stream
  (a as any).sndNext = (a as any).sndUna = 0xffff0000;
  (b as any).rcvNext = 0xffff0000;
  const got = collect(b, 4);
  const payload = crypto.randomBytes(200_000);
  a.sendData(4, payload);
  await waitFor(() => got.reduce((n, x) => n + x.length, 0) >= payload.length, 20_000);
  assert.ok(Buffer.concat(got).equals(payload));
  assert.equal(b.stats.recvWraps, 1);
  assert.ok(a.stats.retransmitsOut > 0);
  await waitFor(() => a.unacked === 0, 5000);
  a.close();
  b.close();
});

test('a stream crosses a lossy, duplicating, reordering link intact', async () => {
  const { a, b } = lossyPair({ loss: 0.05, dup: 0.05, maxDelayMs: 25, seed: 42 });
  const got = collect(b, 7);
  const payload = crypto.randomBytes(200_000);
  a.sendData(7, payload);
  await waitFor(() => got.reduce((n, x) => n + x.length, 0) >= payload.length, 20_000);
  assert.ok(Buffer.concat(got).equals(payload));
  assert.ok(a.stats.retransmitsOut > 0, 'loss must have forced retransmissions');
  assert.ok(b.stats.duplicatesIn > 0);
  await waitFor(() => a.unacked === 0, 5000);
  a.close();
  b.close();
});

test('closes when the peer stops acknowledging', async () => {
  const s = new PtcpSession({ transmit: () => {}, rtoMs: 10, maxRetries: 3, heartbeatMs: 60_000 });
  const reason = new Promise(r => s.once('closed', r));
  s.send(bodies.heartbeat());
  assert.equal(await reason, 'peer stopped acknowledging');
});

// ------------------------------------------------------------------ re-segmented retransmissions

function receiver() {
  const s = new PtcpSession({ transmit: () => {}, ackDelayMs: 1, heartbeatMs: 60_000 });
  const got: Body[] = [];
  s.on('body', (b: Body) => got.push(b));
  const feed = (sent: number, body: Buffer) => s.input(encodePacket({ sent, recv: 0, pid: 0, lmid: 1, rmid: 0, body }));
  return { s, got, feed };
}

const dataOf = (got: Body[]) => got.filter(b => b.type === 'data').map(b => (b as { data: Buffer }).data.toString('hex'));

test('a retransmission that overlaps what we have keeps the new body after it', () => {
  const { s, got, feed } = receiver();
  const x = bodies.data(7, crypto.randomBytes(100));
  const y = bodies.data(7, crypto.randomBytes(50));
  feed(0, x);
  feed(50, Buffer.concat([x.subarray(50), y])); // the peer re-segmented: tail of x + all of y
  assert.deepEqual(dataOf(got), [x.subarray(12).toString('hex'), y.subarray(12).toString('hex')]);
  assert.equal(s.received, x.length + y.length);
  assert.equal(s.stats.partialOverlaps, 1);
  s.close();
});

test('a body split across datagrams is reassembled', () => {
  const { s, got, feed } = receiver();
  const x = bodies.data(7, crypto.randomBytes(300));
  const y = bodies.status(7, 'DISC');
  feed(0, x.subarray(0, 100));
  assert.equal(got.length, 0, 'incomplete body is held back');
  feed(100, Buffer.concat([x.subarray(100), y]));
  assert.equal(got.length, 2);
  assert.deepEqual(dataOf(got), [x.subarray(12).toString('hex')]);
  assert.equal((got[1] as { status: string }).status, 'DISC');
  s.close();
});

test('a parked datagram that overlaps the stream contributes its new tail', () => {
  const { s, got, feed } = receiver();
  const x = bodies.data(1, crypto.randomBytes(40));
  const y = bodies.data(1, crypto.randomBytes(60));
  const z = bodies.data(1, crypto.randomBytes(30));
  const stream = Buffer.concat([x, y, z]);
  feed(0, x);
  feed(x.length + 20, stream.subarray(x.length + 20)); // early: mid-y to the end
  assert.equal(got.length, 1);
  feed(x.length, stream.subarray(x.length, x.length + 30)); // re-segmented fill: first 30 bytes of y
  assert.deepEqual(dataOf(got), [x, y, z].map(b => b.subarray(12).toString('hex')));
  assert.equal(s.received, stream.length);
  s.close();
});

test('several bodies in one datagram are all delivered', () => {
  const { s, got, feed } = receiver();
  feed(0, Buffer.concat([bodies.status(3, 'CONN'), bodies.data(3, Buffer.from('abc')), bodies.heartbeat()]));
  assert.deepEqual(got.map(b => b.type), ['status', 'data', 'heartbeat']);
  s.close();
});

test('commands and zero-length status fill their datagram', () => {
  const { s, got, feed } = receiver();
  const sign = Buffer.concat([bodies.command(0x18), Buffer.from('signature-bytes')]);
  feed(0, sign);
  const disc0 = Buffer.concat([Buffer.from([0x12, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 0]), Buffer.from('DISC\0\0\0\0')]);
  feed(sign.length, disc0);
  assert.equal(got[0].type, 'command');
  assert.equal((got[0] as { payload: Buffer }).payload.toString(), 'signature-bytes');
  assert.equal(got[1].type, 'status');
  assert.equal((got[1] as { status: string }).status.replace(/\0+$/, ''), 'DISC');
  s.close();
});

test('a body that cannot be delimited closes the session loudly', () => {
  const { s, feed } = receiver();
  let reason = '';
  s.on('closed', (r: string) => (reason = r));
  const x = bodies.data(1, Buffer.alloc(20));
  feed(0, x);
  // A retransmission whose new bytes start with a command: its length is unknown here
  feed(10, Buffer.concat([x.subarray(10), bodies.command(0x0c), Buffer.from('??')]));
  assert.match(reason, /unparseable PTCP stream \(body type 0xc/);
  assert.equal(s.closed, true);
});

// ------------------------------------------------------------------ out-of-band 0x0a

// As captured from a CP Plus DVR (2026-12-03): a sub stream's TEARDOWN went out, the
// device sent this 11 B message, then the realm's DISC at the same offset.
const OOB = Buffer.from('0a0008a418000000007901', 'hex');

test('an out-of-band 0x0a message takes no offset space', () => {
  const { s, got, feed } = receiver();
  const x = bodies.data(5, crypto.randomBytes(100));
  const disc = bodies.status(5, 'DISC');
  feed(0, x);
  feed(x.length, OOB);
  feed(x.length, disc); // the device reuses the offset
  assert.equal(s.closed, false);
  assert.deepEqual(got.map(b => b.type), ['data', 'command', 'status']);
  assert.equal((got[1] as { code: number }).code, 0x0a);
  assert.equal((got[2] as { status: string }).status, 'DISC');
  assert.equal(s.received, x.length + disc.length);
  assert.equal(s.stats.outOfBandIn, 1);
  assert.equal(s.stats.partialOverlaps, 0);
  s.close();
});

test('an out-of-band message ahead of a gap is not parked in the stream', () => {
  const { s, got, feed } = receiver();
  const x = bodies.data(5, crypto.randomBytes(50));
  const y = bodies.data(5, crypto.randomBytes(60));
  feed(x.length, OOB); // arrives before x
  feed(x.length, y);
  feed(0, x);
  assert.equal(s.closed, false);
  assert.deepEqual(dataOf(got), [x, y].map(b => b.subarray(12).toString('hex')));
  assert.equal(s.received, x.length + y.length);
  s.close();
});

test('a split body whose continuation starts with 0x0a is still stream data', () => {
  const { s, got, feed } = receiver();
  const payload = crypto.randomBytes(100);
  payload[38] = 0x0a; // the byte that will start the second datagram
  const x = bodies.data(5, payload);
  feed(0, x.subarray(0, 50));
  feed(50, x.subarray(50));
  assert.deepEqual(dataOf(got), [payload.toString('hex')]);
  assert.equal(s.stats.outOfBandIn, 0);
  s.close();
});
