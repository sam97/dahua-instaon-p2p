#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Command } from 'commander';
import { openTunnel, TunnelOptions, RealmMode } from '../transport/tunnel.js';
import { Supervisor } from '../supervisor.js';
import { doctor } from './doctor.js';
import type { ProfileName } from '../protocol/profiles.js';
import type { ChannelAuth, ConnectionMode } from '../transport/handshake.js';
import { captureKeyframe, openRtsp, CameraRtspOptions } from '../media/camera.js';
import type { VideoFrame } from '../media/rtsp.js';
import { adtsFrame, AudioFrame } from '../media/audio.js';

const program = new Command();
program.name('dahua-instaon-p2p').description('Dahua P2P tunnel (Easy4ip, InstaOn / CP Plus)');

interface ConnOpts {
  profile: string;
  channelAuth: string;
  mode: string;
  realms: string;
  busyRetry: string;
  user?: string;
  pass?: string;
  verbose?: boolean;
}

/** Options shared by every command that opens a tunnel. */
const withConnOptions = (c: Command) =>
  c
    .option('--profile <name>', 'cloud the device is registered with: easy4ip or instaon (instaon reads INSTAON_CLIENT_USERNAME / INSTAON_CLIENT_USERKEY)', 'easy4ip')
    .option('--channel-auth <when>', 'authenticate the channel with the device login: auto (after a 403), always or never', 'auto')
    .option('--mode <mode>', 'relay (through the cloud), direct (hole punch) or auto (direct, then relay)', 'relay')
    .option('--realms <how>', 'concurrent (several connections at once) or serial (one at a time)', 'concurrent')
    .option('--busy-retry <seconds>', 'keep retrying this long while the device is busy with another relay session', '35')
    .option('-u, --user <user>', 'device user (or DAHUA_P2P_USER; default admin)')
    .option('-p, --pass <pass>', 'device password (better: DAHUA_P2P_PASS, since arguments are visible to other users)');

const deviceUser = (o: ConnOpts) => o.user ?? process.env.DAHUA_P2P_USER ?? 'admin';
const devicePass = (o: ConnOpts) => o.pass ?? process.env.DAHUA_P2P_PASS;

const tunnelOptions = (serial: string, o: ConnOpts, log?: (m: string) => void): TunnelOptions => ({
  serial,
  profile: o.profile as ProfileName,
  channelAuth: o.channelAuth as ChannelAuth,
  mode: o.mode as ConnectionMode,
  realms: o.realms as RealmMode,
  busyRetryMs: Number(o.busyRetry) * 1000,
  auth: devicePass(o) !== undefined ? { username: deviceUser(o), password: devicePass(o)! } : undefined,
  log,
});

const logger = (verbose: boolean) => (verbose ? (m: string) => console.error(`[${new Date().toISOString().slice(11, 23)}] ${m}`) : undefined);

withConnOptions(program.command('tunnel'))
  .description('expose a device port (default RTSP) on a local TCP port through the cloud relay')
  .argument('<serial>', 'device serial number')
  .option('-l, --listen <port>', 'local port', '1554')
  .option('-r, --remote <port>', 'device port', '554')
  .option('--host <host>', 'local bind address', '127.0.0.1')
  .option('--once', 'exit when the session ends, instead of reconnecting')
  .option('-v, --verbose', 'log the handshake and PTCP events')
  .action(async (serial: string, o: ConnOpts & { listen: string; remote: string; host: string; once?: boolean }) => {
    const log = logger(!!o.verbose);
    if (!o.once) {
      const sup = new Supervisor({ ...tunnelOptions(serial, o, log), statsIntervalMs: 5000 });
      sup.on('state', (s: string, detail?: string) => {
        if (s === 'ready') console.error(`tunnel ready in ${sup.stats.tunnel?.handshakeMs} ms (${sup.stats.tunnel?.mode}): ${o.host}:${o.listen} → ${serial}:${o.remote}`);
        else console.error(`state ${s}${detail ? `: ${detail}` : ''}`);
        if (s === 'stopped') process.exit(1);
      });
      sup.on('stats', st => console.error(`stats ${JSON.stringify(st.tunnel)}`));
      await sup.listen({ host: o.host, port: Number(o.listen), targetPort: Number(o.remote) });
      const quit = () => void sup.stop('interrupted').then(() => process.exit(0));
      process.on('SIGINT', quit);
      process.on('SIGTERM', quit);
      return;
    }
    const tunnel = await openTunnel(tunnelOptions(serial, o, log));
    await tunnel.listen(Number(o.listen), Number(o.remote), o.host);
    console.error(`tunnel ready in ${tunnel.stats.handshakeMs} ms (${tunnel.stats.mode}): ${o.host}:${o.listen} → ${serial}:${o.remote}`);
    const timer = setInterval(() => console.error(`stats ${JSON.stringify(tunnel.stats)}`), 5000);
    tunnel.on('closed', reason => {
      clearInterval(timer);
      console.error(`tunnel closed: ${reason}`);
      process.exit(1);
    });
    process.on('SIGINT', () => tunnel.close('interrupted'));
    process.on('SIGTERM', () => tunnel.close('terminated'));
  });

withConnOptions(program.command('doctor'))
  .description('try one connection and print a report that is safe to share in an issue')
  .argument('<serial>', 'device serial number')
  .option('-r, --remote <port>', 'device RTSP port', '554')
  .action(async (serial: string, o: ConnOpts & { remote: string }) => {
    const { ok, report } = await doctor({ ...tunnelOptions(serial, o), rtspPort: Number(o.remote) });
    console.log(report);
    process.exit(ok ? 0 : 1);
  });

interface CamOpts extends ConnOpts {
  channel: string;
  subtype: string;
  path?: string;
  verbose?: boolean;
  audio?: boolean;
}

const camOptions = (o: CamOpts, log?: (m: string) => void): CameraRtspOptions => ({
  user: deviceUser(o),
  pass: devicePass(o),
  channel: Number(o.channel),
  subtype: Number(o.subtype),
  path: o.path,
  audio: o.audio,
  log,
});

const withCamOptions = (c: Command) =>
  withConnOptions(c)
    .argument('<serial>', 'device serial number')
    .option('-c, --channel <n>', 'channel', '1')
    .option('-s, --subtype <n>', 'stream: 0 main, 1 sub', '1')
    .option('--path <path>', 'custom RTSP path (overrides channel/subtype)')
    .option('-v, --verbose', 'log the handshake, PTCP and RTSP');

function writeFrame(frame: VideoFrame, out: string): void {
  if (!out.endsWith('.jpg')) return fs.writeFileSync(out, frame.data);
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', frame.codec === 'h264' ? 'h264' : 'hevc', '-i', 'pipe:0', '-frames:v', '1', out], {
    input: frame.data,
  });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr?.toString() || r.error?.message}`);
}

withCamOptions(program.command('snapshot').description('take photos (first keyframe) and report what each one cost on the wire'))
  .option('-o, --out <file>', 'save the first photo (.jpg needs ffmpeg; anything else = raw Annex B)')
  .option('-n, --count <n>', 'number of photos', '1')
  .option('-i, --interval <s>', 'seconds between photos (same tunnel)', '5')
  .action(async (serial: string, o: CamOpts & { out?: string; count: string; interval: string }) => {
    const log = logger(!!o.verbose);
    const tunnel = await openTunnel(tunnelOptions(serial, o, log));
    console.error(`tunnel ready in ${tunnel.stats.handshakeMs} ms (${tunnel.stats.udpBytesIn + tunnel.stats.udpBytesOut} B)`);
    let ok = 0;
    const count = Number(o.count);
    for (let i = 1; i <= count; i++) {
      try {
        const { frame, bytes, ms } = await captureKeyframe(tunnel, camOptions(o, log));
        ok++;
        console.log(`photo ${i}: ${frame.codec} keyframe ${frame.data.length} B in ${ms} ms, wire cost ${bytes} B`);
        if (i === 1 && o.out) writeFrame(frame, o.out);
      } catch (err) {
        console.log(`photo ${i}: FAILED ${(err as Error).message}`);
        if (tunnel.closed) break;
      }
      if (i < count) await new Promise(r => setTimeout(r, Number(o.interval) * 1000));
    }
    console.log(`${ok}/${count} photos; tunnel ${JSON.stringify(tunnel.stats)}`);
    tunnel.close('done');
    process.exit(ok === count ? 0 : 1);
  });

withCamOptions(program.command('soak').description('stream live video and report frame rate / stalls'))
  .option('-m, --minutes <n>', 'duration', '5')
  .option('--audio', 'also play the audio track, and count its frames')
  .option('--audio-out <file>', 'save the audio (AAC as ADTS .aac; G.711 and others as the raw payload); implies --audio')
  .action(async (serial: string, o: CamOpts & { minutes: string; audioOut?: string }) => {
    const log = logger(!!o.verbose);
    if (o.audioOut) o.audio = true;
    const tunnel = await openTunnel(tunnelOptions(serial, o, log));
    const client = await openRtsp(tunnel, camOptions(o, log));
    const at = client.audioTrack;
    if (o.audio) console.log(at ? `audio: ${at.encoding} ${at.sampleRate} Hz, ${at.channels} ch` : 'audio: none (no audio track, or the device refused it)');
    let audioFrames = 0;
    let audioBytes = 0;
    const audioOut = o.audioOut && at ? fs.createWriteStream(o.audioOut) : null;
    client.on('audio', (f: AudioFrame) => {
      audioFrames++;
      audioBytes += f.data.length;
      audioOut?.write(f.codec === 'aac' && at?.config ? adtsFrame(at.config, f.data) : f.data);
    });
    let frames = 0;
    let keyframes = 0;
    let lastFrameAt = Date.now();
    let worstGap = 0;
    client.on('frame', (f: VideoFrame) => {
      const now = Date.now();
      worstGap = Math.max(worstGap, now - lastFrameAt);
      lastFrameAt = now;
      frames++;
      if (f.keyframe) keyframes++;
    });
    const t0 = Date.now();
    const end = t0 + Number(o.minutes) * 60_000;
    const report = () =>
      `${Math.round((Date.now() - t0) / 1000)}s frames=${frames} key=${keyframes} worstGap=${worstGap}ms ` +
      (at ? `audio=${audioFrames} (${audioBytes} B) ` : '') +
      `kbps=${Math.round(((tunnel.stats.udpBytesIn + tunnel.stats.udpBytesOut) * 8) / (Date.now() - t0))} ptcp=${JSON.stringify(tunnel.stats.ptcp)}`;
    const failed = await new Promise<string | null>(resolve => {
      const timer = setInterval(() => {
        console.log(report());
        if (Date.now() - lastFrameAt > 5000) resolve('STALLED (no frame for 5 s)');
        else if (Date.now() >= end) resolve(null);
      }, 5000);
      client.on('close', (err?: Error) => resolve(`RTSP closed: ${err?.message}`));
      tunnel.on('closed', reason => resolve(`tunnel closed: ${reason}`));
      void timer;
    });
    console.log(failed ? `FAIL ${failed}` : `OK ${report()}`);
    if (audioOut) await new Promise(r => audioOut.end(r));
    tunnel.close('done');
    process.exit(failed ? 1 : 0);
  });

program.parseAsync().catch(err => {
  console.error(err?.message || err);
  process.exit(1);
});
