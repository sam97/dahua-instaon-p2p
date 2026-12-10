// Direct P2P: a UDP hole punch to the device, then PTCP straight to it.
//
// After the relay handshake, the cloud has told us the device's public address
// (PubAddr) and its LAN address (LocalAddr), and the relay agent has given us a
// `sign`. We then:
//   1. send the device an inverted-byte "punch" carrying its own public address;
//   2. answer its reply with its LocalAddr (authenticated devices get one more
//      round, ending in a fixed trailer sent 5 times);
//   3. listen briefly for the device's remaining punch packets;
//   4. open PTCP to PubAddr: SYNC, then 0x19 + sign → 0x1a, then 0x1b.
// From then on video flows directly between us and the device, with no cloud.
// Ported from the Python dh-p2p tunnel (main.py) and khoanguyen-3fc/dh-p2p (dh.rs).
import crypto from 'node:crypto';
import { DhSocket, Endpoint, Logger, resolveEndpoint } from '../protocol/dhhttp.js';
import { Body, BodyType, bodies, PtcpSession } from '../protocol/ptcp.js';

const invert = (b: Buffer) => Buffer.from(b.map(x => 0xff - x));

/** Port (u16 BE) followed by the IPv4 address. */
function addrBytes(addr: Endpoint): Buffer {
  const b = Buffer.alloc(6);
  b.writeUInt16BE(addr.port, 0);
  addr.host.split('.').forEach((octet, i) => b.writeUInt8(Number(octet), 2 + i));
  return b;
}

function parseAddr(addr: string): Endpoint {
  const i = addr.lastIndexOf(':');
  const host = addr.slice(0, i);
  const port = Number(addr.slice(i + 1));
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host) || !port) throw new Error('the cloud gave a device address that is not IPv4:port');
  return { host, port };
}

export interface PunchPackets {
  first: Buffer;
  second: (replyTransId: Buffer) => Buffer;
  auth: (replyTransId: Buffer) => Buffer;
}

/** Builds the hole-punch packets (exported for tests). */
export function punchPackets(identify: Buffer, pub: Endpoint, local: Endpoint, cookie: Buffer, transId: Buffer): PunchPackets {
  const aid = invert(identify);
  const tail = Buffer.from([0xff, 0xfb, 0xff, 0xf7, 0xff, 0xfe]);
  return {
    first: Buffer.concat([
      Buffer.from([0xff, 0xfe, 0xff, 0xe7]),
      cookie,
      transId,
      Buffer.from([0x7f, 0xd5, 0xff, 0xf7]),
      aid,
      tail,
      invert(addrBytes(pub)),
    ]),
    second: rt =>
      Buffer.concat([Buffer.from([0xfe, 0xfe, 0xff, 0xe7]), cookie, rt, Buffer.from([0x7f, 0xd6, 0xff, 0xf7]), aid, tail, addrBytes(local)]),
    auth: rt =>
      Buffer.concat([
        Buffer.from([0xfe, 0xfe, 0xff, 0xf3]),
        cookie,
        rt,
        Buffer.from([0x7f, 0xd6, 0xff, 0xf7]),
        aid,
        tail,
        Buffer.from([0xa8, 0x13, 0x3f, 0x57, 0xfe, 0x37]),
      ]),
  };
}

/** Collects raw (non DH-HTTP) datagrams arriving on a socket, from the moment it is created. */
export class Datagrams {
  private queue: Buffer[] = [];
  private waiter: ((b: Buffer | null) => void) | null = null;

  constructor(sock: DhSocket) {
    sock.onOther = msg => {
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w(msg);
      } else this.queue.push(msg);
    };
  }

  /** The next datagram, or null after `timeoutMs`. */
  next(timeoutMs: number): Promise<Buffer | null> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve(null);
      }, timeoutMs);
      this.waiter = b => {
        clearTimeout(timer);
        resolve(b);
      };
    });
  }
}

/** Asks the relay agent for the `sign` that authorises the direct session. */
export function requestSign(agentSession: PtcpSession, timeoutMs: number, log?: Logger): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      agentSession.off('body', onBody);
      reject(new Error('relay agent did not answer the sign request'));
    }, timeoutMs);
    const onBody = (b: Body) => {
      if (b.type !== 'command') return;
      if (b.code !== BodyType.Sign) {
        log?.(`sign: ignoring command 0x${b.code.toString(16)} from the agent`);
        return;
      }
      clearTimeout(timer);
      agentSession.off('body', onBody);
      resolve(Buffer.from(b.payload));
    };
    agentSession.on('body', onBody);
    agentSession.send(bodies.command(BodyType.SignRequest));
  });
}

function waitFor(session: PtcpSession, what: string, match: (b: Body) => boolean, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.off('body', onBody);
      session.off('closed', onClosed);
      reject(new Error(`device did not answer ${what} (direct)`));
    }, timeoutMs);
    const onBody = (b: Body) => {
      if (!match(b)) return;
      clearTimeout(timer);
      session.off('body', onBody);
      session.off('closed', onClosed);
      resolve();
    };
    const onClosed = (reason: string) => {
      clearTimeout(timer);
      session.off('body', onBody);
      reject(new Error(`direct session closed during ${what} (${reason})`));
    };
    session.on('body', onBody);
    session.once('closed', onClosed);
  });
}

export interface DirectOptions {
  /** The socket whose port was advertised as our LocalAddr in p2p-channel. */
  sock: DhSocket;
  /** Raw datagrams already received on `sock` (the device may punch before we do). */
  rx?: Datagrams;
  identify: Buffer;
  /** Device addresses from p2p-channel (LocalAddr already decrypted). */
  pubAddr: string;
  localAddr: string;
  sign: Buffer;
  authenticated: boolean;
  /** How long to listen for the device's remaining punch packets (InstaOn: 5 s). */
  windowMs: number;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  log?: Logger;
}

export interface DirectResult {
  peer: Endpoint;
  session: PtcpSession;
}

/** Hole punch + direct PTCP authentication. Throws if the device can't be reached directly. */
export async function directConnect(o: DirectOptions): Promise<DirectResult> {
  const log = o.log;
  const timeoutMs = o.timeoutMs ?? 5000;
  const pub = await resolveEndpoint(o.pubAddr);
  const local = parseAddr(o.localAddr);
  const rx = o.rx ?? new Datagrams(o.sock);
  const packets = punchPackets(o.identify, pub, local, crypto.randomBytes(4), crypto.randomBytes(12));

  o.sock.send(pub, packets.first);
  const reply = await rx.next(timeoutMs);
  if (!reply || reply.length < 20) throw new Error('device did not answer the hole punch');
  const replyTransId = reply.subarray(8, 20);
  log?.(`direct: hole punch answered (${reply.length} B)`);
  o.sock.send(pub, packets.second(replyTransId));

  if (o.authenticated) {
    const r2 = await rx.next(timeoutMs);
    if (!r2) throw new Error('device did not answer the authenticated hole punch');
    const auth = packets.auth(replyTransId);
    for (let i = 0; i < 5; i++) o.sock.send(pub, auth);
  }

  // Let the device finish its side of the punch before PTCP starts
  let extra = 0;
  for (; extra < 5; extra++) {
    if (!(await rx.next(o.windowMs))) break;
  }
  log?.(`direct: receive window done (${extra} packets)`);

  const session = new PtcpSession({ transmit: d => o.sock.send(pub, d), log, idleTimeoutMs: o.idleTimeoutMs ?? 30_000 });
  o.sock.onOther = msg => {
    if (!session.input(msg)) log?.(`direct: ignoring a non-PTCP datagram (${msg.length} B)`);
  };
  try {
    const synced = waitFor(session, 'SYNC', b => b.type === 'sync', timeoutMs);
    session.send(bodies.sync());
    await synced;
    const authed = waitFor(session, 'the sign', b => b.type === 'command' && b.code === BodyType.AuthAck, timeoutMs);
    session.send(bodies.command(BodyType.Auth, o.sign));
    await authed;
    session.send(bodies.command(BodyType.AuthFin));
  } catch (err) {
    session.close('direct handshake failed');
    o.sock.onOther = null;
    throw err;
  }
  return { peer: pub, session };
}
