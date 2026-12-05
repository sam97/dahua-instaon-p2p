// Easy4ip handshake: locate the device by serial and get a PTCP path to it.
//
// Relay mode (what works behind carrier-grade NAT / 4G):
//   main   /probe/p2psrv, /online/p2psrv/{SN} → P2P server, /online/relay → relay
//   p2psrv /probe/device/{SN}, /info/device/{SN}
//   main   /device/{SN}/p2p-channel          (answered later, with the device's addresses)
//   relay  /relay/agent → token + agent
//   agent  /relay/start/{token}
//   main   /device/{SN}/relay-channel        (device is told to join the agent)
//   agent  PTCP SYNC ⇄ device SYNC           → the agent now forwards our PTCP to the device
//
// Devices that need channel authentication (e.g. CP Plus on InstaOn) answer
// p2p-channel with 403 unless it carries DevAuth, derived from the device login.
import crypto from 'node:crypto';
import { DhSocket, Endpoint, Logger, resolveEndpoint } from '../protocol/dhhttp.js';
import { authBlock, channelNonce, decryptDeviceInfo, deviceKey, DeviceInfo, sessionDecrypt, sessionEncrypt } from '../protocol/crypto.js';
import { bodies, PtcpSession } from '../protocol/ptcp.js';
import { maskSerial } from '../protocol/redact.js';
import { Datagrams, directConnect, requestSign } from './direct.js';

export interface HandshakeResult {
  peer: Endpoint;
  session: PtcpSession;
  info: DeviceInfo | null;
  /** Device addresses as reported by the cloud (for diagnostics / direct mode). */
  device: { localAddr?: string; pubAddr?: string };
  timings: Record<string, number>;
  /** Whether the channel was authenticated with the device login. */
  authenticated: boolean;
  /** How PTCP reaches the device: straight to it, or through the relay agent. */
  mode: 'direct' | 'relay';
  /** Every socket the session uses (close them all, add them all up for stats). */
  sockets: DhSocket[];
}

/**
 * 'relay': through the cloud's relay agent (works behind any NAT, uses the vendor's bandwidth).
 * 'direct': hole punch to the device; video flows straight between us and it.
 * 'auto': direct, falling back to the relay if the punch fails.
 */
export type ConnectionMode = 'relay' | 'direct' | 'auto';

/** Device login, used for channel authentication. */
export interface DeviceCredentials {
  username: string;
  password: string;
}

/**
 * 'auto': try without, and retry with the device login after a 403 (if given).
 * 'always': authenticate from the start (saves a round trip on devices that need it).
 * 'never': don't authenticate.
 */
export type ChannelAuth = 'auto' | 'always' | 'never';

export class DeviceAuthRequired extends Error {
  constructor(detail = '') {
    super(`device requires channel authentication: please pass the device username and password${detail ? ` (${detail})` : ''}`);
  }
}

/** The device rejected our channel authentication (wrong login, or a salt mismatch). */
export class DeviceAuthFailed extends Error {
  constructor(detail: string) {
    super(`device rejected the channel authentication: please check the device username and password (${detail})`);
  }
}

/** Builds p2p-channel bodies, with or without authentication. */
function channelRequest(localAddr: string, cid: Buffer, randsalt: string, creds?: DeviceCredentials) {
  const identify = `<Identify>${[...cid].map(b => b.toString(16)).join(' ')}</Identify>`;
  if (!creds) {
    return { body: `<body>${identify}<IpEncrpt>true</IpEncrpt><LocalAddr>${localAddr}</LocalAddr><version>5.0.0</version></body>` };
  }
  const key = deviceKey(creds.username, creds.password, randsalt);
  const nonce = channelNonce();
  const enc = sessionEncrypt(key, nonce, localAddr);
  return {
    key,
    body:
      `<body>${authBlock(creds.username, key, nonce, randsalt, enc)}${identify}` +
      `<IpEncrptV2>true</IpEncrptV2><LocalAddr>${enc}</LocalAddr><version>5.0.0</version></body>`,
  };
}

const errorDetail = (res: { code: number; status: string; body: Record<string, string> }) =>
  `${res.code} ${res.status}${res.body['body/Error'] ? ` ${res.body['body/Error']}` : ''}`;

/**
 * The relay agent never confirmed that the device joined. Devices take one relay
 * session at a time and keep a closed one for ~15–20 s (until its heartbeats time
 * out), so this is what a new tunnel sees right after another one — or while
 * another client (e.g. the vendor app) holds the relay.
 */
export class DeviceBusy extends Error {
  constructor() {
    super('device did not join the relay (busy with another relay session?)');
  }
}

export async function relayHandshake(
  sock: DhSocket,
  serial: string,
  opts: {
    log?: Logger;
    timeoutMs?: number;
    joinTimeoutMs?: number;
    cloud?: string;
    auth?: DeviceCredentials;
    channelAuth?: ChannelAuth;
    mode?: ConnectionMode;
  } = {},
): Promise<HandshakeResult> {
  const mode = opts.mode ?? 'relay';
  if (mode === 'relay') return negotiate(sock, sock, serial, opts, mode);
  // Direct mode advertises a socket of its own as our LocalAddr: the device punches to it
  const dsock = new DhSocket(opts.log, sock.profile);
  await dsock.bind();
  try {
    return await negotiate(sock, dsock, serial, opts, mode);
  } catch (err) {
    dsock.close();
    throw err;
  }
}

async function negotiate(
  sock: DhSocket,
  dsock: DhSocket,
  serial: string,
  opts: Parameters<typeof relayHandshake>[2] & {},
  mode: ConnectionMode,
): Promise<HandshakeResult> {
  const log = opts.log;
  const rx = dsock !== sock ? new Datagrams(dsock) : undefined;
  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const mark = (k: string) => (timings[k] = Date.now() - t0);

  const main = await resolveEndpoint(opts.cloud || sock.profile.server);
  await sock.call(main, '/probe/p2psrv');
  const online = await sock.call(main, `/online/p2psrv/${serial}`);
  const us = online.body['body/US'];
  if (!us) throw new Error(`device ${maskSerial(serial)} is not online in the cloud`);
  const relayRes = await sock.call(main, '/online/relay');
  const relayAddr = relayRes.body['body/Address'];
  if (!relayAddr) throw new Error('cloud returned no relay server');
  mark('cloud');

  const p2psrv = await resolveEndpoint(us);
  await sock.call(p2psrv, `/probe/device/${serial}`);
  let info: DeviceInfo | null = null;
  try {
    const res = await sock.call(p2psrv, `/info/device/${serial}`, undefined, { tries: 1, timeoutMs: 2000 });
    info = decryptDeviceInfo(res.body['body/Info']);
  } catch (err) {
    log?.(`device info unavailable: ${(err as Error).message}`);
  }
  mark('p2psrv');

  const channelAuth = opts.channelAuth ?? 'auto';
  if (channelAuth === 'always' && !opts.auth) throw new DeviceAuthRequired('channelAuth is "always"');
  const randsalt = info?.randsalt ?? '';
  const cid = crypto.randomBytes(8);
  const localAddr = `127.0.0.1:${dsock.localPort}`;
  let creds = channelAuth === 'always' ? opts.auth : undefined;
  let req = channelRequest(localAddr, cid, randsalt, creds);
  let channelCseq = dsock.request(main, `/device/${serial}/p2p-channel`, req.body);

  const relay = await resolveEndpoint(relayAddr);
  const agentRes = await sock.call(relay, '/relay/agent');
  const token = agentRes.body['body/Token'];
  const agentAddr = agentRes.body['body/Agent'];
  if (!token || !agentAddr) throw new Error('relay returned no agent');
  const agent = await resolveEndpoint(agentAddr);
  await sock.call(agent, `/relay/start/${token}`, '<body><Client>:0</Client></body>');
  mark('agent');

  let channel = await dsock.readFinal(main, opts.timeoutMs ?? 8000, [channelCseq]);
  if (channel.code === 403 && !creds && channelAuth === 'auto' && opts.auth) {
    log?.(`p2p-channel: ${errorDetail(channel)}, retrying with channel authentication`);
    creds = opts.auth;
    req = channelRequest(localAddr, cid, randsalt, creds);
    channelCseq = dsock.request(main, `/device/${serial}/p2p-channel`, req.body);
    channel = await dsock.readFinal(main, opts.timeoutMs ?? 8000, [channelCseq]);
  }
  if (channel.code === 403) throw creds ? new DeviceAuthFailed(errorDetail(channel)) : new DeviceAuthRequired(errorDetail(channel));
  if (channel.code >= 300) throw new Error(`p2p-channel: ${errorDetail(channel)}`);
  const deviceNonce = channel.body['body/Nonce'];
  let deviceLocal = channel.body['body/LocalAddr'];
  if (creds && req.key && deviceLocal && deviceNonce) {
    deviceLocal = sessionDecrypt(req.key, deviceNonce, deviceLocal);
  }
  const device = { localAddr: deviceLocal, pubAddr: channel.body['body/PubAddr'] };
  mark('channel');

  const relayAuth = creds && req.key ? authBlock(creds.username, req.key, deviceNonce ?? '', randsalt) : '';
  sock.request(main, `/device/${serial}/relay-channel`, `<body>${relayAuth}<agentAddr>${agentAddr}</agentAddr></body>`);
  // The agent confirms the device joined within ~100 ms, or never (device busy)
  await sock.readFinal(agent, opts.joinTimeoutMs ?? 3000).catch(() => {
    throw new DeviceBusy();
  });
  mark('relay-channel');

  const session = new PtcpSession({ transmit: d => sock.send(agent, d), log });
  sock.onOther = (msg, rinfo) => {
    if (rinfo.address === agent.host && rinfo.port === agent.port) session.input(msg);
  };
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      session.off('body', onBody);
      session.close('sync timeout');
      reject(new Error('device did not answer PTCP SYNC through the relay'));
    }, opts.timeoutMs ?? 8000);
    const onBody = (b: { type: string }) => {
      if (b.type !== 'sync') return;
      clearTimeout(timer);
      session.off('body', onBody);
      resolve();
    };
    session.on('body', onBody);
    session.send(bodies.sync());
  });
  mark('sync');
  const authenticated = !!creds;

  if (mode !== 'relay') {
    try {
      const sign = await requestSign(session, opts.timeoutMs ?? 8000, log);
      mark('sign');
      if (!device.pubAddr || !device.localAddr) throw new Error('the cloud gave no device address for a direct connection');
      session.heartbeats = false;
      const direct = await directConnect({
        sock: dsock,
        rx,
        identify: cid,
        pubAddr: device.pubAddr,
        localAddr: device.localAddr,
        sign,
        authenticated,
        windowMs: sock.profile.handshakeWindowMs,
        log,
      });
      mark('direct');
      // The agent session only served to get the sign
      sock.onOther = null;
      session.close('direct session established');
      log?.(`direct handshake done in ${timings.direct} ms`);
      return { peer: direct.peer, session: direct.session, info, device, timings, authenticated, mode: 'direct', sockets: [sock, dsock] };
    } catch (err) {
      if (mode === 'direct') {
        session.close('direct handshake failed');
        throw err;
      }
      log?.(`direct connection failed (${(err as Error).message}), using the relay`);
      session.heartbeats = true;
      dsock.close();
    }
  }

  log?.(`relay handshake done in ${Date.now() - t0} ms via agent ${agentAddr}`);
  return { peer: agent, session, info, device, timings, authenticated, mode: 'relay', sockets: [sock] };
}
