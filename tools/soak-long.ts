// Long-run soak test against a real device (not part of the package).
//
// One supervised tunnel. Optionally a continuous main stream for the first
// --main-hours (to cross the 2^32 PTCP offset), plus, every --pull-minutes, a 60 s
// sub-stream pull and a keyframe snapshot on rotating channels, as a Homebridge
// plugin would. Writes one JSON line per minute (no secrets) and a summary.
//
//   tsx tools/soak-long.ts <serial> --profile instaon --mode auto --hours 12 \
//     --main-hours 5 --channels 1,2,5 --out soak.jsonl
// Credentials: DAHUA_P2P_USER / DAHUA_P2P_PASS, INSTAON_CLIENT_USERNAME / INSTAON_CLIENT_USERKEY.
import fs from 'node:fs';
import { Command } from 'commander';
import { Supervisor } from '../src/supervisor.js';
import { openRtsp, captureKeyframe } from '../src/media/camera.js';
import type { RtspClient, VideoFrame } from '../src/media/rtsp.js';
import type { ProfileName } from '../src/protocol/profiles.js';
import type { ConnectionMode } from '../src/transport/handshake.js';

const program = new Command()
  .argument('<serial>')
  .option('--profile <name>', 'easy4ip or instaon', 'easy4ip')
  .option('--mode <mode>', 'relay, direct or auto', 'auto')
  .option('--hours <h>', 'total duration', '12')
  .option('--main-hours <h>', 'continuous main stream for this long (0 = none)', '0')
  .option('--main-channel <n>', 'channel of the continuous main stream', '1')
  .option('--channels <list>', 'channels for periodic pulls and snapshots', '1')
  .option('--pull-minutes <m>', 'a 60 s sub pull and a snapshot every this many minutes', '10')
  .option('--out <file>', 'JSON lines output', 'soak.jsonl')
  .parse();

const serial = program.args[0];
const o = program.opts();
const user = process.env.DAHUA_P2P_USER ?? 'admin';
const pass = process.env.DAHUA_P2P_PASS;
if (!pass) throw new Error('please set DAHUA_P2P_PASS');
const out = fs.createWriteStream(o.out, { flags: 'a' });
const write = (rec: object) => out.write(JSON.stringify({ t: new Date().toISOString(), ...rec }) + '\n');

const t0 = Date.now();
const endAt = t0 + Number(o.hours) * 3600_000;
const mainEndAt = t0 + Number(o.mainHours) * 3600_000;
const channels = String(o.channels).split(',').map(Number);
const STALL_MS = 5000;

const sup = new Supervisor({
  serial,
  profile: o.profile as ProfileName,
  mode: o.mode as ConnectionMode,
  auth: { username: user, password: pass },
  channelAuth: 'auto',
});
const counters = {
  sessions: 0,
  downs: [] as string[],
  notices: [] as string[],
  main: { frames: 0, keyframes: 0, stalls: 0, restarts: 0, worstGapMs: 0, lastFrameAt: 0, running: false },
  pulls: { ok: 0, failed: 0, frames: 0, errors: [] as string[] },
  snapshots: { ok: 0, failed: 0, errors: [] as string[] },
};
sup.on('state', (state: string, detail?: string) => write({ event: 'state', state, detail }));
sup.on('ready', () => counters.sessions++);
sup.on('down', (reason: string) => counters.downs.push(`${new Date().toISOString()} ${reason}`));
sup.on('notice', (m: string) => {
  counters.notices.push(m);
  write({ event: 'notice', message: m });
});

const rtspOpts = (channel: number, subtype: number) => ({ user, pass, channel, subtype });

// ---------------------------------------------------------------- continuous main stream
let main: RtspClient | null = null;
async function runMain(): Promise<void> {
  while (Date.now() < mainEndAt && !stopping) {
    if (!(await sup.waitReady(120_000))) continue;
    try {
      main = await openRtsp(sup.current!, rtspOpts(Number(o.mainChannel), 0));
      counters.main.running = true;
      counters.main.lastFrameAt = Date.now();
      await new Promise<void>(resolve => {
        main!.on('frame', (f: VideoFrame) => {
          const now = Date.now();
          counters.main.worstGapMs = Math.max(counters.main.worstGapMs, now - counters.main.lastFrameAt);
          counters.main.lastFrameAt = now;
          counters.main.frames++;
          if (f.keyframe) counters.main.keyframes++;
        });
        main!.on('close', (err?: Error) => {
          write({ event: 'main-closed', error: err?.message });
          resolve();
        });
        const stop = setInterval(() => {
          if (Date.now() >= mainEndAt || stopping) {
            clearInterval(stop);
            void main?.close();
          }
        }, 1000);
      });
    } catch (err) {
      write({ event: 'main-failed', error: (err as Error).message });
    }
    counters.main.running = false;
    main = null;
    if (Date.now() < mainEndAt && !stopping) {
      counters.main.restarts++;
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

// Stall watchdog for the main stream
setInterval(() => {
  if (counters.main.running && Date.now() - counters.main.lastFrameAt > STALL_MS) {
    counters.main.stalls++;
    write({ event: 'main-stall', sinceMs: Date.now() - counters.main.lastFrameAt });
    counters.main.lastFrameAt = Date.now(); // count each stall once per 5 s
  }
}, 1000).unref();

// ---------------------------------------------------------------- periodic pulls and snapshots
let rotation = 0;
async function periodic(): Promise<void> {
  if (stopping || !sup.ready) return;
  const ch = channels[rotation++ % channels.length];
  const snapCh = channels[rotation % channels.length];
  try {
    const client = await openRtsp(sup.current!, rtspOpts(ch, 1));
    let frames = 0;
    client.on('frame', () => frames++);
    await new Promise(r => setTimeout(r, 60_000));
    await client.close();
    counters.pulls.frames += frames;
    if (frames > 60 * 5) counters.pulls.ok++;
    else {
      counters.pulls.failed++;
      counters.pulls.errors.push(`ch${ch}: only ${frames} frames in 60 s`);
    }
  } catch (err) {
    counters.pulls.failed++;
    counters.pulls.errors.push(`ch${ch}: ${(err as Error).message}`);
  }
  try {
    const { frame, ms } = await captureKeyframe(sup.current!, rtspOpts(snapCh, 1));
    counters.snapshots.ok++;
    write({ event: 'snapshot', channel: snapCh, ms, bytes: frame.data.length });
  } catch (err) {
    counters.snapshots.failed++;
    counters.snapshots.errors.push(`ch${snapCh}: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------- reporting
function report(event: string): void {
  const mem = process.memoryUsage();
  const st = sup.stats;
  write({
    event,
    elapsedMin: Math.round((Date.now() - t0) / 60_000),
    state: st.state,
    sessions: counters.sessions,
    mode: st.tunnel?.mode,
    main: { ...counters.main, lastFrameAt: undefined },
    pulls: { ok: counters.pulls.ok, failed: counters.pulls.failed },
    snapshots: { ok: counters.snapshots.ok, failed: counters.snapshots.failed },
    ptcp: st.tunnel?.ptcp,
    udpBytesIn: st.tunnel?.udpBytesIn,
    rssMB: Math.round(mem.rss / 1048576),
    heapMB: Math.round(mem.heapUsed / 1048576),
  });
}

let stopping = false;
async function finish(why: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  report('final');
  write({
    event: 'summary',
    why,
    hours: ((Date.now() - t0) / 3600_000).toFixed(2),
    downs: counters.downs,
    notices: counters.notices,
    pullErrors: counters.pulls.errors,
    snapshotErrors: counters.snapshots.errors,
    pass:
      counters.main.stalls === 0 &&
      counters.pulls.failed === 0 &&
      counters.snapshots.failed === 0 &&
      counters.downs.length === 0,
  });
  await main?.close().catch(() => {});
  await sup.stop('soak finished');
  out.end(() => process.exit(0));
}
process.on('SIGINT', () => void finish('interrupted'));
process.on('SIGTERM', () => void finish('terminated'));

write({ event: 'start', serial: `${serial.slice(0, 4)}…${serial.slice(-4)}`, ...o, out: undefined });
sup.start();
setInterval(() => report('tick'), 60_000).unref();
const pullTimer = setInterval(() => void periodic(), Number(o.pullMinutes) * 60_000);
pullTimer.unref();
setTimeout(() => void finish('done'), endAt - Date.now());
if (Number(o.mainHours) > 0) void runMain();
