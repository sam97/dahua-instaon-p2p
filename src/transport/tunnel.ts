// A PTCP tunnel to a Dahua device: TCP connections to the device's own ports
// (RTSP 554, HTTP 80, 37777…) carried as "realms" over one PTCP session.
import { Duplex } from 'node:stream';
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DhSocket, Logger } from '../protocol/dhhttp.js';
import { ClientCredentials, CloudProfile, ProfileName, resolveProfile } from '../protocol/profiles.js';
import { relayHandshake, HandshakeResult, DeviceBusy, DeviceCredentials, ChannelAuth, ConnectionMode } from './handshake.js';
import { Body, bodies, BodyType, PtcpSession, PtcpStats } from '../protocol/ptcp.js';
import { redact } from '../protocol/redact.js';

export interface TunnelOptions {
  serial: string;
  /**
   * 'relay' (default): through the cloud relay, works behind 4G / CGNAT.
   * 'direct': hole punch, video flows straight from the device.
   * 'auto': direct, falling back to the relay.
   */
  mode?: ConnectionMode;
  /** Cloud the device is registered with (default easy4ip: Dahua, Intelbras Mibo, Imou). */
  profile?: ProfileName | CloudProfile;
  /** Client identity for the cloud (required for instaon; or INSTAON_CLIENT_USERNAME / INSTAON_CLIENT_USERKEY). */
  client?: ClientCredentials;
  /** Overrides the profile's main server ("host:port"). */
  cloud?: string;
  /** Device login, for devices that need channel authentication. */
  auth?: DeviceCredentials;
  /** When to authenticate the channel (default 'auto': after a 403, if `auth` is given). */
  channelAuth?: ChannelAuth;
  log?: Logger;
  timeoutMs?: number;
  /**
   * Keep retrying while the device is busy (it holds a closed relay session for
   * ~15–20 s) for up to this long (ms). 0 = single attempt. Default 35 s.
   */
  busyRetryMs?: number;
  /**
   * 'concurrent' (default): several connections at once over the one session.
   * 'serial': one at a time, each waiting for the previous one to close.
   * Concurrent falls back to serial by itself if the device refuses a second connection.
   */
  realms?: RealmMode;
  /**
   * Most bytes kept for one connection whose reader can't keep up (UDP can't slow
   * the device down). Past this, only that connection is closed. Default 8 MB.
   */
  maxRealmBufferBytes?: number;
}

export type RealmMode = 'concurrent' | 'serial';

export interface TunnelStats {
  /** Bytes on the wire, IPv4/UDP headers included (what a metered link bills). */
  udpBytesIn: number;
  udpBytesOut: number;
  ptcp: PtcpStats;
  handshakeMs: number;
  mode: 'direct' | 'relay';
}

const BIND_TIMEOUT_MS = 8000;
const BUSY_RETRY_MS = 35_000;
const BUSY_RETRY_WAIT_MS = 4000;
const DISC_TIMEOUT_MS = 2000;
const MAX_REALM_BUFFER = 8 * 1024 * 1024;

class Realm extends Duplex {
  private finished = false;
  private endPending = false;
  /** Data the reader hasn't asked for yet (the device can't be slowed down). */
  private queue: Buffer[] = [];
  private queued = 0;
  private flowing = true;

  constructor(
    readonly id: number,
    private tunnel: Tunnel,
    private maxBuffer: number,
  ) {
    super({ allowHalfOpen: false });
  }

  /** Bytes waiting for a slow reader. */
  get backlog(): number {
    return this.queued + this.readableLength;
  }

  /** Called by the tunnel with the device's data. */
  deliver(data: Buffer): void {
    if (this.destroyed || this.finished) return;
    if (this.flowing && this.queue.length === 0) {
      this.flowing = this.push(data);
      return;
    }
    this.queue.push(data);
    this.queued += data.length;
    if (this.backlog > this.maxBuffer) {
      this.destroy(new Error(`reader too slow: over ${Math.round(this.maxBuffer / 1048576)} MB waiting, connection closed`));
    }
  }

  _read(): void {
    this.flowing = true;
    while (this.flowing && this.queue.length) {
      const b = this.queue.shift()!;
      this.queued -= b.length;
      this.flowing = this.push(b);
    }
    if (this.endPending && this.queue.length === 0) {
      this.endPending = false;
      this.push(null);
    }
  }

  _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    if (this.tunnel.closed) return cb(new Error('tunnel closed'));
    this.tunnel.session.sendData(this.id, chunk);
    cb();
  }

  _final(cb: (err?: Error | null) => void): void {
    this.tunnel.disconnect(this);
    cb();
  }

  _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (err && /reader too slow/.test(err.message)) this.tunnel.notice(`connection ${this.id.toString(16)}: ${err.message}`);
    this.tunnel.disconnect(this);
    cb(err);
  }

  /** Called by the tunnel when the device closes this realm. */
  remoteClosed(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.queue.length) this.endPending = true;
    else this.push(null);
  }
}

const KNOWN_COMMANDS = new Set<number>([BodyType.OutOfBand, BodyType.SignRequest, BodyType.Sign, BodyType.Auth, BodyType.AuthAck, BodyType.AuthFin]);

/**
 * Events:
 * - 'closed' (reason)
 * - 'notice' (message): things worth a warning in an app's log (an unknown body
 *   type from the device, falling back to serial realms, a reader too slow)
 */
export class Tunnel extends EventEmitter {
  private realms = new Map<number, Realm>();
  private pendingBinds = new Map<number, (ok: boolean) => void>();
  private pendingDiscs = new Map<number, () => void>();
  /** In serial mode, the next bind waits for the previous realm's DISC. */
  private gate: Promise<void> = Promise.resolve();
  private realmMode: RealmMode;
  private maxRealmBuffer: number;
  private closeReason: string | null = null;

  private constructor(
    private sockets: DhSocket[],
    readonly session: PtcpSession,
    readonly handshake: HandshakeResult,
    private log?: Logger,
    opts: Pick<TunnelOptions, 'realms' | 'maxRealmBufferBytes'> = {},
  ) {
    super();
    this.realmMode = opts.realms ?? 'concurrent';
    this.maxRealmBuffer = opts.maxRealmBufferBytes ?? MAX_REALM_BUFFER;
    session.on('body', (b: Body) => this.onBody(b));
    session.on('closed', (reason: string) => this.close(reason));
  }

  static async open(options: TunnelOptions): Promise<Tunnel> {
    // Every log line goes through redact(): credentials, nonces, salts, addresses
    const raw = options.log;
    const opts: TunnelOptions = { ...options, log: raw && (m => raw(redact(m))) };
    const profile = resolveProfile(opts.profile, { client: opts.client, server: opts.cloud });
    const deadline = Date.now() + (opts.busyRetryMs ?? BUSY_RETRY_MS);
    for (let attempt = 1; ; attempt++) {
      const sock = new DhSocket(opts.log, profile);
      await sock.bind();
      try {
        const hs = await relayHandshake(sock, opts.serial, {
          log: opts.log,
          timeoutMs: opts.timeoutMs,
          auth: opts.auth,
          channelAuth: opts.channelAuth,
          mode: opts.mode,
        });
        return new Tunnel(hs.sockets, hs.session, hs, opts.log, opts);
      } catch (err) {
        sock.close();
        if (!(err instanceof DeviceBusy) || Date.now() + BUSY_RETRY_WAIT_MS > deadline) throw err;
        opts.log?.(`device busy (attempt ${attempt}), retrying in ${BUSY_RETRY_WAIT_MS / 1000} s`);
        await new Promise(r => setTimeout(r, BUSY_RETRY_WAIT_MS));
      }
    }
  }

  /**
   * Runs a tunnel over an already established PTCP session (tests, custom transports).
   * @internal
   */
  static attach(session: PtcpSession, opts: Pick<TunnelOptions, 'realms' | 'maxRealmBufferBytes' | 'log'> = {}): Tunnel {
    const hs: HandshakeResult = {
      peer: { host: '0.0.0.0', port: 0 },
      session,
      info: null,
      device: {},
      timings: {},
      authenticated: false,
      mode: 'relay',
      sockets: [],
    };
    return new Tunnel([], session, hs, opts.log, opts);
  }

  get closed(): boolean {
    return this.closeReason !== null;
  }

  /** Connections open right now. */
  get openRealms(): number {
    return this.realms.size;
  }

  get stats(): TunnelStats {
    return {
      udpBytesIn: this.sockets.reduce((n, s) => n + s.bytesIn, 0),
      udpBytesOut: this.sockets.reduce((n, s) => n + s.bytesOut, 0),
      ptcp: { ...this.session.stats },
      handshakeMs: this.handshake.timings.direct ?? this.handshake.timings.sync ?? 0,
      mode: this.handshake.mode,
    };
  }

  /** How realms are opened right now (concurrent may have fallen back to serial). */
  get realmPolicy(): RealmMode {
    return this.realmMode;
  }

  /** Opens a TCP connection to `port` on the device (default RTSP). */
  connect(port = 554): Promise<Duplex> {
    if (this.realmMode === 'serial') return this.connectSerial(port);
    return this.bindRealm(port).catch(err => {
      if (this.closed || this.realms.size === 0 || this.realmMode === 'serial') throw err;
      // The device may only take one realm at a time: wait for the open ones, then retry
      this.notice(`device refused a concurrent connection (${this.realms.size} open), switching to one at a time`);
      this.realmMode = 'serial';
      this.gate = Promise.all([...this.realms.values()].map(r => new Promise<void>(resolve => r.once('close', () => resolve())))).then(
        () => undefined,
      );
      return this.connectSerial(port);
    });
  }

  private bindRealm(port: number): Promise<Duplex> {
    const run = async (): Promise<Duplex> => {
      if (this.closed) throw new Error(`tunnel closed (${this.closeReason})`);
      const id = crypto.randomInt(1, 0x7fffffff);
      const realm = new Realm(id, this, this.maxRealmBuffer);
      this.realms.set(id, realm);
      const ok = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => {
          this.pendingBinds.delete(id);
          resolve(false);
        }, BIND_TIMEOUT_MS);
        this.pendingBinds.set(id, v => {
          clearTimeout(timer);
          resolve(v);
        });
        this.session.send(bodies.bind(id, port));
      });
      if (!ok) {
        this.realms.delete(id);
        throw new Error(`device refused or ignored the connection to port ${port}`);
      }
      this.log?.(`realm ${id.toString(16)} connected to device port ${port} (${this.realms.size} open)`);
      return realm;
    };
    return run();
  }

  private connectSerial(port: number): Promise<Duplex> {
    // Wait until the previous realm is gone before binding the next
    const result = this.gate.then(() => this.bindRealm(port));
    this.gate = result.then(
      realm => new Promise<void>(resolve => realm.once('close', () => resolve())),
      () => undefined,
    );
    return result;
  }

  /** Exposes `remotePort` on the device as a local TCP port (for ffmpeg, VLC…). */
  listen(localPort: number, remotePort = 554, host = '127.0.0.1'): Promise<net.Server> {
    const server = net.createServer(client => {
      this.connect(remotePort).then(
        realm => {
          client.pipe(realm).pipe(client);
          client.on('error', () => realm.destroy());
          realm.on('error', err => {
            this.log?.(`listen: ${err.message}`);
            client.destroy();
          });
          client.on('close', () => realm.destroy());
          realm.on('close', () => client.destroy());
        },
        err => {
          this.log?.(`listen: ${err.message}`);
          client.destroy();
        },
      );
    });
    this.once('closed', () => server.close());
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(localPort, host, () => resolve(server));
    });
  }

  /** Logs and emits something worth a warning. */
  notice(message: string): void {
    this.log?.(message);
    this.emit('notice', message);
  }

  /** Ends a realm on our side (called by the Realm stream). */
  disconnect(realm: Realm): void {
    if (!this.realms.has(realm.id)) return;
    this.realms.delete(realm.id);
    if (this.closed) return;
    this.session.send(bodies.status(realm.id, 'DISC'));
    if (this.realmMode !== 'serial') return;
    // Keep the gate closed briefly so the device can release the realm
    const done = new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        this.pendingDiscs.delete(realm.id);
        resolve();
      }, DISC_TIMEOUT_MS);
      this.pendingDiscs.set(realm.id, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.gate = this.gate.then(() => done);
  }

  private onBody(b: Body): void {
    switch (b.type) {
      case 'data': {
        const realm = this.realms.get(b.realm);
        if (realm) realm.deliver(Buffer.from(b.data));
        break;
      }
      case 'status': {
        const status = b.status.replace(/\0+$/, '');
        if (status === 'CONN') {
          const pending = this.pendingBinds.get(b.realm);
          this.pendingBinds.delete(b.realm);
          pending?.(true);
        } else if (status === 'DISC') {
          this.pendingBinds.get(b.realm)?.(false);
          this.pendingBinds.delete(b.realm);
          this.pendingDiscs.get(b.realm)?.();
          this.pendingDiscs.delete(b.realm);
          const realm = this.realms.get(b.realm);
          if (realm) {
            this.realms.delete(b.realm);
            realm.remoteClosed();
            realm.destroy();
          }
        }
        break;
      }
      case 'command':
        if (KNOWN_COMMANDS.has(b.code)) this.log?.(`ptcp command 0x${b.code.toString(16)} (${b.payload.length} B)`);
        else this.notice(`unknown PTCP body type 0x${b.code.toString(16).padStart(2, '0')} from the device (${b.raw.length} B)`);
        break;
      default:
        break;
    }
  }

  close(reason = 'closed'): void {
    if (this.closed) return;
    // Tell the device which connections end, so it frees them now rather than on a timeout
    if (!this.session.closed) for (const id of this.realms.keys()) this.session.send(bodies.status(id, 'DISC'));
    this.closeReason = reason;
    for (const r of this.realms.values()) r.destroy(new Error(`tunnel closed (${reason})`));
    this.realms.clear();
    for (const p of this.pendingBinds.values()) p(false);
    this.pendingBinds.clear();
    // Let the device know, best effort, then drop the socket
    if (!this.session.closed) this.session.close(reason);
    setTimeout(() => this.sockets.forEach(s => s.close()), 50).unref?.();
    this.emit('closed', reason);
  }
}

export function openTunnel(opts: TunnelOptions): Promise<Tunnel> {
  return Tunnel.open(opts);
}
