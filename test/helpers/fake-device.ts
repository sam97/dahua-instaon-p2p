// A fake Dahua device for tests: a PTCP peer that accepts realm binds and streams
// data, linked to a tunnel's session by an in-memory "network" that can lose,
// duplicate and reorder datagrams.
import { Body, bodies, PtcpSession } from '../../src/protocol/ptcp.js';

export interface LinkOptions {
  loss?: number;
  duplicate?: number;
  reorder?: number;
  /** Deterministic randomness. */
  seed?: number;
}

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

/** Two PTCP sessions wired to each other through a lossy link. */
export function linkedSessions(link: LinkOptions = {}, sessionOpts: { idleTimeoutMs?: number; rtoMs?: number } = {}) {
  const rand = rng(link.seed ?? 1);
  let up = true;
  let lastToClient: Buffer | null = null;
  const deliver = (to: () => PtcpSession, d: Buffer) => {
    if (to === toClient && d.length > 24) lastToClient = Buffer.from(d);
    if (!up) return;
    if (rand() < (link.loss ?? 0)) return;
    const copies = rand() < (link.duplicate ?? 0) ? 2 : 1;
    for (let i = 0; i < copies; i++) {
      const delay = rand() < (link.reorder ?? 0) ? 5 + Math.floor(rand() * 20) : 0;
      setTimeout(() => to().input(Buffer.from(d)), delay);
    }
  };
  const opts = { ackDelayMs: 5, rtoMs: sessionOpts.rtoMs ?? 50, heartbeatMs: 1000, idleTimeoutMs: sessionOpts.idleTimeoutMs ?? 60_000 };
  const toClient = () => client;
  const client: PtcpSession = new PtcpSession({ ...opts, transmit: d => deliver(() => device, d) });
  const device: PtcpSession = new PtcpSession({ ...opts, transmit: d => deliver(toClient, d) });
  return {
    client,
    device,
    /** Stops all traffic both ways (the device goes silent). */
    cut: () => (up = false),
    /** Delivers the device's last data-carrying datagram to the client again. */
    replayToClient: () => lastToClient && client.input(Buffer.from(lastToClient)),
  };
}

/** Device behaviour: answers binds, records data and DISCs, streams on request. */
export class FakeDevice {
  readonly binds: number[] = [];
  readonly discs: number[] = [];
  readonly received = new Map<number, Buffer[]>();
  /** Answer binds with DISC instead of CONN when more than this many realms are open. */
  maxRealms = Infinity;
  private open = new Set<number>();

  constructor(readonly session: PtcpSession) {
    session.on('body', (b: Body) => this.onBody(b));
  }

  private onBody(b: Body): void {
    if (b.type === 'bind') {
      this.binds.push(b.realm);
      if (this.open.size >= this.maxRealms) {
        this.session.send(bodies.status(b.realm, 'DISC'));
        return;
      }
      this.open.add(b.realm);
      this.session.send(bodies.status(b.realm, 'CONN'));
    } else if (b.type === 'status' && b.status.startsWith('DISC')) {
      this.discs.push(b.realm);
      this.open.delete(b.realm);
    } else if (b.type === 'data') {
      const list = this.received.get(b.realm) ?? [];
      list.push(Buffer.from(b.data));
      this.received.set(b.realm, list);
    }
  }

  get openRealms(): number[] {
    return [...this.open];
  }

  /** Sends `data` to a realm in device-sized chunks. */
  stream(realm: number, data: Buffer): void {
    this.session.sendData(realm, data);
  }

  /** Closes a realm from the device side. */
  disconnect(realm: number): void {
    this.open.delete(realm);
    this.session.send(bodies.status(realm, 'DISC'));
  }
}

/** A deterministic pseudo-random payload. */
export function payload(size: number, seed: number): Buffer {
  const r = rng(seed);
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = Math.floor(r() * 256);
  return b;
}

export const until = async (cond: () => boolean, timeoutMs = 5000, what = 'condition') => {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 5));
  }
};
