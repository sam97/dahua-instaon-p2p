// `doctor`: one connection attempt, reported in a form that is safe to share in an
// issue. No credentials, nonces, salts or addresses of yours (the device's public
// and LAN addresses, our own) appear in it; the serial is shortened.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTunnel, TunnelOptions } from '../transport/tunnel.js';
import { resolveProfile } from '../protocol/profiles.js';

function version(): string {
  // src/cli/ under tsx and dist/cli/ when built: the package root is two levels up.
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    if (pkg.name) return `${pkg.name} ${pkg.version}`;
  } catch {
    /* fall through */
  }
  return 'unknown version';
}

const maskSerial = (s: string) => (s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : '…');

/** Requests the cloud answered during the handshake, as "path: status" (no addresses). */
function stepsFrom(lines: string[]): string[] {
  const steps: string[] = [];
  for (const l of lines) {
    const req = />>> \S+ ([A-Z]+) (\S+)/.exec(l);
    if (req) {
      const path = req[2].replace(/\/(p2psrv|device|info\/device|probe\/device)\/[^/\s]+/, '/$1/{serial}').replace(/\/relay\/start\/.*/, '/relay/start/{token}');
      steps.push(`${req[1]} ${path}`);
      continue;
    }
    const res = /<<< \S+ (\d{3}) ([^{]*)/.exec(l);
    if (res) steps.push(`  → ${res[1]} ${res[2].trim()}`);
    const other = /(direct: .*|retrying with channel authentication|direct connection failed.*|device busy.*)$/.exec(l);
    if (other) steps.push(`  ${other[1]}`);
  }
  return steps;
}

export interface DoctorResult {
  ok: boolean;
  report: string;
}

export async function doctor(opts: TunnelOptions & { rtspPort?: number }): Promise<DoctorResult> {
  const lines: string[] = [];
  const out: string[] = [];
  const add = (k: string, v: string) => out.push(`${k.padEnd(16)} ${v}`);
  add('library', `${version()} (node ${process.version}, ${os.platform()} ${os.arch()})`);
  let profileName = typeof opts.profile === 'object' ? opts.profile.name : (opts.profile ?? 'easy4ip');
  try {
    const p = resolveProfile(opts.profile, { client: opts.client, server: opts.cloud });
    profileName = p.name;
    add('profile', `${p.name} (${p.methodPrefix}, ${p.wsseTime} time, server ${p.server})`);
    add('client identity', opts.client ? 'given in options' : p.name === 'easy4ip' ? 'built in' : 'from the environment');
  } catch (err) {
    add('profile', `${profileName}: ${(err as Error).message}`);
    return { ok: false, report: ['dahua-instaon-p2p doctor', ...out, 'result           FAILED (profile)'].join('\n') };
  }
  add('serial', maskSerial(opts.serial));
  add('device login', opts.auth ? 'given' : 'not given');
  add('mode requested', `${opts.mode ?? 'relay'}, channel auth ${opts.channelAuth ?? 'auto'}, realms ${opts.realms ?? 'concurrent'}`);

  const t0 = Date.now();
  let ok = false;
  try {
    const tunnel = await openTunnel({ ...opts, busyRetryMs: opts.busyRetryMs ?? 0, log: m => lines.push(m) });
    const hs = tunnel.handshake;
    add('connected', `${hs.mode} in ${Date.now() - t0} ms${hs.authenticated ? ', channel authenticated' : ''}`);
    add('timings (ms)', Object.entries(hs.timings).map(([k, v]) => `${k} ${v}`).join(', '));
    if (hs.info) {
      const { randsalt: _salt, ...ports } = hs.info;
      add('device ports', `${JSON.stringify(ports)}${_salt ? ', salt reported' : ', no salt'}`);
    }
    const port = opts.rtspPort ?? 554;
    try {
      const t1 = Date.now();
      const realm = await tunnel.connect(port);
      const answer = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no answer in 8 s')), 8000);
        let buf = '';
        realm.on('data', (c: Buffer) => {
          buf += c.toString('latin1');
          const eol = buf.indexOf('\r\n');
          if (eol >= 0) {
            clearTimeout(timer);
            resolve(buf.slice(0, eol));
          }
        });
        realm.on('error', reject);
        realm.write(`OPTIONS rtsp://127.0.0.1:${port}/ RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: dahua-instaon-p2p doctor\r\n\r\n`);
      });
      const note = / 401 /.test(answer) ? ' (the RTSP server answered and wants the login: fine)' : '';
      add('rtsp', `port ${port}: "${answer}" in ${Date.now() - t1} ms${note}`);
      ok = /^RTSP\/1\.0 \d{3}/.test(answer);
      realm.destroy();
    } catch (err) {
      add('rtsp', `port ${port}: FAILED ${(err as Error).message}`);
    }
    const st = tunnel.stats;
    add('ptcp', JSON.stringify(st.ptcp));
    tunnel.close('doctor done');
    await new Promise(r => setTimeout(r, 100));
  } catch (err) {
    add('failed after', `${Date.now() - t0} ms: ${(err as Error).name}: ${(err as Error).message}`);
  }
  const report = [
    'dahua-instaon-p2p doctor',
    ...out,
    'handshake (requests in order; the cloud answers some of them late):',
    ...stepsFrom(lines).map(s => `  ${s}`),
    `result           ${ok ? 'OK' : 'FAILED'}`,
  ].join('\n');
  return { ok, report };
}
