// Supervisor: keeps a tunnel to one device up for as long as it is wanted.
//
// - Reconnects with backoff (5 → 10 → 30 → 60 → 300 s, back to 5 s after 10 min healthy),
//   but at most every 60 s while the network itself is down, so it's back soon after the network.
//   Devices allow only a few P2P sessions and keep a dead one for ~90 s, so
//   reconnecting quickly in a loop would lock everyone out, other apps included.
// - A readiness deadline for each attempt.
// - Gives up on a session after several connections in a row fail to open.
// - keepAlive 'always' (connect now, stay connected) or 'on-demand' (connect on the
//   first connection, close after a while without any).
// - listen() keeps its local port open across reconnects: new clients wait for the
//   next session instead of being refused.
import net from 'node:net';
import { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import { openTunnel, Tunnel, TunnelOptions, TunnelStats } from './transport/tunnel.js';
import { DeviceAuthFailed, DeviceAuthRequired } from './transport/handshake.js';
import { MissingClientCredentials } from './protocol/profiles.js';
import { redactError } from './protocol/redact.js';

export type SupervisorState = 'idle' | 'connecting' | 'ready' | 'backoff' | 'stopped';

export interface SupervisorOptions extends TunnelOptions {
  /** 'always' (default): stay connected. 'on-demand': connect when needed, close when idle. */
  keepAlive?: 'always' | 'on-demand';
  /** on-demand: close after this long without connections (ms). Default 5 min. */
  idleCloseMs?: number;
  /** Delays between attempts (s). Default 5, 10, 30, 60, 300. */
  backoffSeconds?: number[];
  /**
   * While attempts fail because the network is down (DNS lookups failing, network
   * unreachable), retry at least this often (s), whatever the backoff has reached. Default 60.
   */
  networkRetrySeconds?: number;
  /** A session up this long resets the backoff (ms). Default 10 min. */
  healthyResetMs?: number;
  /** Each attempt must be ready within this long (ms). Default 60 s. */
  readyDeadlineMs?: number;
  /** Reconnect after this many connections in a row fail to open. Default 3. */
  maxFailedConnects?: number;
  /**
   * Keep retrying rejected credentials (the cloud's "Unauthorized", the device's
   * 403) for this long before stopping (ms). InstaOn sometimes answers
   * Unauthorized for a minute or two after a restart. Default 1 h.
   */
  authGiveUpMs?: number;
  /** Emit 'stats' this often while ready (ms). 0 = never. Default 0. */
  statsIntervalMs?: number;
  /** Opens a tunnel (tests). @internal */
  open?: (opts: TunnelOptions) => Promise<Tunnel>;
}

export interface SupervisorStats {
  state: SupervisorState;
  /** Since when the current session is ready (epoch ms), or null. */
  readySince: number | null;
  sessions: number;
  failedAttempts: number;
  openRealms: number;
  lastError: string | null;
  tunnel: TunnelStats | null;
}

export interface ListenOptions {
  host?: string;
  /** Local port (0 picks one). */
  port: number;
  /** Device port (default 554, RTSP). */
  targetPort?: number;
}

const DEFAULT_BACKOFF = [5, 10, 30, 60, 300];

const isAuthError = (err: unknown) =>
  err instanceof DeviceAuthFailed || (err as { code?: number })?.code === 401 || /unauthori[sz]ed/i.test(String((err as Error)?.message));
const NETWORK_CODES = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL']);
/** The network itself is down (rather than the cloud or the device refusing). */
const isNetworkError = (err: unknown) =>
  NETWORK_CODES.has((err as NodeJS.ErrnoException)?.code ?? '') ||
  /\b(EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL)\b/.test((err as Error)?.message ?? '');
const isConfigError = (err: unknown) => err instanceof MissingClientCredentials || err instanceof DeviceAuthRequired;

/**
 * Events:
 * - 'state' (state, detail?): idle | connecting | ready | backoff | stopped
 * - 'ready' (tunnel), 'down' (reason)
 * - 'stats' (SupervisorStats), when statsIntervalMs is set
 * - 'notice' (message): warnings from the tunnel (see Tunnel)
 */
export class Supervisor extends EventEmitter {
  private _state: SupervisorState = 'idle';
  private tunnel: Tunnel | null = null;
  private started = false;
  private stopping = false;
  private backoffIndex = 0;
  /** The last attempt failed because the network is down. */
  private networkDown = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private idleSince = Date.now();
  private closingIdle = false;
  private readySince: number | null = null;
  private failedConnects = 0;
  private authFailingSince: number | null = null;
  private pendingConnects = 0;
  private servers = new Set<net.Server>();
  private sessions = 0;
  private failedAttempts = 0;
  private lastError: string | null = null;
  private readonly o: SupervisorOptions;

  constructor(opts: SupervisorOptions) {
    super();
    this.o = opts;
  }

  get state(): SupervisorState {
    return this._state;
  }

  get ready(): boolean {
    return this._state === 'ready' && !!this.tunnel && !this.tunnel.closed;
  }

  /** The current tunnel, if ready. */
  get current(): Tunnel | null {
    return this.ready ? this.tunnel : null;
  }

  get stats(): SupervisorStats {
    return {
      state: this._state,
      readySince: this.readySince,
      sessions: this.sessions,
      failedAttempts: this.failedAttempts,
      openRealms: this.tunnel?.openRealms ?? 0,
      lastError: this.lastError,
      tunnel: this.tunnel && !this.tunnel.closed ? this.tunnel.stats : null,
    };
  }

  /** Starts supervising: connects now with keepAlive 'always', on the first connection otherwise. */
  start(): void {
    if (this.started || this.stopping) return;
    this.started = true;
    if (this.o.statsIntervalMs) {
      this.statsTimer = setInterval(() => this.ready && this.emit('stats', this.stats), this.o.statsIntervalMs);
      this.statsTimer.unref?.();
    }
    if ((this.o.keepAlive ?? 'always') === 'always') void this.run();
  }

  /** Stops for good: closes the session (DISC for open connections) and local listeners. */
  async stop(reason?: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.clearTimers();
    for (const s of this.servers) s.close();
    this.servers.clear();
    const t = this.tunnel;
    this.tunnel = null;
    if (t && !t.closed) {
      t.close('stopped');
      await new Promise(r => setTimeout(r, 100)); // let the DISCs and sockets flush
    }
    this.setState('stopped', reason);
  }

  /** Resolves true once ready, false after `timeoutMs` or if stopped. */
  waitReady(timeoutMs = 60_000): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    if (this.stopping) return Promise.resolve(false);
    return new Promise(resolve => {
      const done = (v: boolean) => {
        clearTimeout(timer);
        this.off('ready', onReady);
        this.off('state', onState);
        resolve(v);
      };
      const onReady = () => done(true);
      const onState = (s: SupervisorState) => s === 'stopped' && done(false);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.on('ready', onReady);
      this.on('state', onState);
    });
  }

  /** Opens a connection to `port` on the device, waiting for a session if needed. */
  async connect(port = 554, { timeoutMs = 60_000 } = {}): Promise<Duplex> {
    if (this.stopping) throw new Error('supervisor stopped');
    if (!this.started) this.start();
    this.pendingConnects++;
    try {
      if (this._state === 'idle') void this.run();
      if (!(await this.waitReady(timeoutMs))) {
        throw new Error(`device not ready${this.lastError ? ` (${this.lastError})` : ''}`);
      }
      const tunnel = this.tunnel!;
      try {
        const realm = await tunnel.connect(port);
        this.failedConnects = 0;
        this.idleSince = Date.now();
        realm.once('close', () => (this.idleSince = Date.now()));
        return realm;
      } catch (err) {
        this.failedConnects++;
        const max = this.o.maxFailedConnects ?? 3;
        if (this.failedConnects >= max && this.tunnel === tunnel && !tunnel.closed) {
          this.failedConnects = 0;
          tunnel.close(`${max} connections in a row failed to open`);
        }
        throw err;
      }
    } finally {
      this.pendingConnects--;
    }
  }

  /**
   * Exposes `targetPort` on the device as a local TCP port that stays open across
   * reconnects. Returns the local port.
   */
  async listen({ host = '127.0.0.1', port, targetPort = 554 }: ListenOptions): Promise<number> {
    if (!this.started) this.start();
    const server = net.createServer(client => {
      client.on('error', () => {});
      this.connect(targetPort).then(
        realm => {
          if (client.destroyed) return realm.destroy();
          client.pipe(realm).pipe(client);
          realm.on('error', err => {
            this.o.log?.(`listen: ${err.message}`);
            client.destroy();
          });
          client.on('close', () => realm.destroy());
          realm.on('close', () => client.destroy());
        },
        err => {
          this.o.log?.(`listen: ${(err as Error).message}`);
          client.destroy();
        },
      );
    });
    this.servers.add(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    return (server.address() as net.AddressInfo).port;
  }

  // ---------------------------------------------------------------- internals

  private setState(s: SupervisorState, detail?: string): void {
    if (this._state === s && !detail) return;
    this._state = s;
    // Details carry error messages, which apps log normally: no serial, token or address in them.
    this.emit('state', s, detail === undefined ? undefined : redactError(detail));
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.retryTimer = this.idleTimer = this.statsTimer = null;
  }

  private async run(): Promise<void> {
    if (this.stopping || this._state === 'connecting' || this._state === 'ready') return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.setState('connecting');
    const opening = (this.o.open ?? openTunnel)(this.o);
    const deadlineMs = this.o.readyDeadlineMs ?? 60_000;
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      opening.then(
        tunnel => ({ tunnel }),
        (err: unknown) => ({ err }),
      ),
      new Promise<{ timeout: true }>(r => (timer = setTimeout(() => r({ timeout: true }), deadlineMs))),
    ]);
    clearTimeout(timer);

    if ('timeout' in outcome) {
      // Don't start another attempt while this one may still take a device slot
      this.fail(new Error(`not ready within ${Math.round(deadlineMs / 1000)} s`), false);
      // (but never wait more than 2 min for it)
      await Promise.race([
        opening.then(
          t => t.close('readiness deadline'),
          () => {},
        ),
        new Promise(r => setTimeout(r, 120_000).unref?.()),
      ]);
      return this.scheduleRetry(0);
    }
    if ('err' in outcome) {
      if (this.stopping) return;
      if (!this.fail(outcome.err)) return;
      return this.scheduleRetry(0);
    }

    const tunnel = outcome.tunnel;
    if (this.stopping) {
      tunnel.close('stopped');
      return;
    }
    this.tunnel = tunnel;
    this.sessions++;
    this.readySince = Date.now();
    this.idleSince = Date.now();
    this.failedConnects = 0;
    this.authFailingSince = null;
    this.lastError = null;
    tunnel.once('closed', (reason: string) => this.onClosed(tunnel, reason));
    tunnel.on('notice', (m: string) => this.emit('notice', m));
    this.setState('ready', `${tunnel.stats.mode}, ${tunnel.stats.handshakeMs} ms`);
    this.emit('ready', tunnel);
    if (this.o.keepAlive === 'on-demand') this.armIdleTimer();
  }

  /** Records a failed attempt. Returns false when it is fatal (supervision stopped). */
  private fail(err: unknown, mayStop = true): boolean {
    this.failedAttempts++;
    this.lastError = redactError((err as Error)?.message ?? String(err));
    this.networkDown = isNetworkError(err);
    if (!mayStop) return true;
    if (isConfigError(err)) {
      void this.stop(this.lastError);
      return false;
    }
    if (isAuthError(err)) {
      this.authFailingSince ??= Date.now();
      if (Date.now() - this.authFailingSince >= (this.o.authGiveUpMs ?? 3_600_000)) {
        this.lastError = `credentials rejected for over ${Math.round((this.o.authGiveUpMs ?? 3_600_000) / 60_000)} min, giving up: please check your keys and device login (${this.lastError})`;
        void this.stop(this.lastError);
        return false;
      }
    } else this.authFailingSince = null;
    return true;
  }

  private onClosed(tunnel: Tunnel, reason: string): void {
    if (this.tunnel !== tunnel) return;
    this.tunnel = null;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    const healthyFor = this.readySince ? Date.now() - this.readySince : 0;
    this.readySince = null;
    this.emit('down', redactError(reason));
    if (this.stopping) return;
    if (this.closingIdle) {
      this.closingIdle = false;
      this.backoffIndex = 0;
      this.setState('idle', reason);
      return;
    }
    this.lastError = redactError(reason);
    this.networkDown = false;
    this.scheduleRetry(healthyFor);
  }

  private scheduleRetry(healthyFor: number): void {
    if (this.stopping) return;
    if (this.o.keepAlive === 'on-demand' && this.pendingConnects === 0) {
      this.setState('idle', this.lastError ?? undefined);
      return;
    }
    const steps = this.o.backoffSeconds ?? DEFAULT_BACKOFF;
    if (healthyFor >= (this.o.healthyResetMs ?? 600_000)) this.backoffIndex = 0;
    let delay = steps[Math.min(this.backoffIndex, steps.length - 1)];
    if (this.networkDown) delay = Math.min(delay, this.o.networkRetrySeconds ?? 60);
    this.backoffIndex = Math.min(this.backoffIndex + 1, steps.length - 1);
    this.setState('backoff', `${this.lastError ?? 'disconnected'}; retrying in ${delay} s`);
    this.retryTimer = setTimeout(() => void this.run(), delay * 1000);
  }

  private armIdleTimer(): void {
    const idleMs = this.o.idleCloseMs ?? 300_000;
    this.idleTimer = setInterval(
      () => {
        const t = this.tunnel;
        if (!t || t.closed) return;
        if (t.openRealms > 0 || this.pendingConnects > 0) {
          this.idleSince = Date.now();
          return;
        }
        if (Date.now() - this.idleSince >= idleMs) {
          this.closingIdle = true;
          t.close(`idle for ${Math.round(idleMs / 1000)} s`);
        }
      },
      Math.min(10_000, Math.max(50, idleMs / 4)),
    );
    this.idleTimer.unref?.();
  }
}
