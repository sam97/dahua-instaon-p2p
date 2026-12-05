### dahua-instaon-p2p

Unofficial TypeScript P2P tunnel and RTSP client for Dahua-firmware cameras, DVRs and NVRs, usable as a **library** or a **CLI**. It reaches devices on the **Easy4ip** cloud (Dahua, Intelbras Mibo, Imou) and on **InstaOn** (CP Plus), with no vendor app, VPN or port forwarding.

This is a fork of [ludufre/dahua-p2p](https://github.com/ludufre/dahua-p2p). It adds InstaOn support, device channel authentication, direct P2P, concurrent connections, back-pressure, byte-level stream reassembly and a reconnecting `Supervisor`. Every change is offered upstream as well; if they are all merged, please use `dahua-p2p` instead.

> ⚠️ **Disclaimer:** This project is **not affiliated with, endorsed by, or associated with Zhejiang Dahua Technology Co., Ltd., Intelbras S.A., CP Plus or Aditya Infotech Ltd.** in any way. Dahua, Easy4ip, DMSS, Intelbras, Mibo, CP Plus and InstaOn are trademarks of their respective owners, and their names are used only for identification. This is an independent, community-driven project developed through reverse engineering of the P2P protocol.
>
> This project is intended for **personal and research use only**. Please don't use it for commercial purposes, sell it, or otherwise exploit it financially.
>
> Users connect only to **their own devices**, with their own device serial and credentials. No credentials are stored or transmitted by this library beyond what is needed to reach the device on the user's behalf, and no impersonation of any vendor or its services is intended.
>
> **Note to the vendors named above:** if this repository raises any concerns about intellectual property, terms of service or anything else, please open a [GitHub issue](https://github.com/sam97/dahua-instaon-p2p/issues). We will promptly take down or change the repository on request; no legal action is necessary.

## Credits

- [Luan Freitas (ludufre)](https://github.com/ludufre): [dahua-p2p](https://github.com/ludufre/dahua-p2p), which this fork is built on, including its reliable PTCP layer and RTSP client.
- [khoanguyen-3fc/dh-p2p](https://github.com/khoanguyen-3fc/dh-p2p): the handshake, crypto and direct (hole punch) protocol.
- [blackjid/dahua-p2p](https://github.com/blackjid/dahua-p2p): session behaviour.

## What it does

- **Cloud profiles:** `easy4ip` (the default) and `instaon`, or a profile of your own.
- **Relay or direct:** `relay` goes through the cloud's relay agent and works behind 4G and carrier-grade NAT. `direct` punches through to the device, so video flows straight between you and it, with no cloud in the path. `auto` tries direct, then falls back to the relay.
- **Channel authentication** for devices that answer `403` without it (CP Plus DVRs on InstaOn do).
- **Several connections at once** over one P2P session (for example, a camera's main stream and another's sub stream). If a device refuses, the tunnel switches to one at a time by itself.
- **A reliable PTCP layer:** retransmission, reordering, duplicate detection, 32-bit wrap-around and byte-level reassembly of re-segmented retransmissions.
- **Back-pressure:** a reader that can't keep up only loses its own connection (past 8 MB by default), never the session.
- **Supervisor:** reconnects with backoff, a readiness deadline, keep-alive `always` or `on-demand`, and a local port that stays open across reconnects.
- **RTSP client:** Digest auth, video track, H.264/H.265 RTP depacketized into Annex B access units, and keyframe capture. Audio on request (`audio: true`): G.711, G.726 and L16 as sent, AAC split into access units, with `adtsFrame` to make them playable.
- **Through the tunnel port, everything:** `tunnel` and `listen()` pass RTSP through untouched, so ffmpeg, go2rtc or an NVR gets the audio track too.
- **Diagnostics:** secrets are hidden in every log line, and `doctor` prints a report you can share in an issue.

Pure Node.js and TypeScript, with no native dependencies. Node 22 or later.

## Install

```bash
npm install dahua-instaon-p2p      # library
npx dahua-instaon-p2p --help       # CLI
```

## Credentials

- **Device login:** your DVR or camera username and password. They are needed for RTSP, and for channel authentication on devices that require it. On the CLI, please prefer the `DAHUA_P2P_USER` and `DAHUA_P2P_PASS` environment variables over `-u`/`-p`, since command-line arguments are visible to other users of the machine.
- **InstaOn client identity:** the `instaon` profile needs a client username and key, which **you supply yourself**: pass `client: { username, userkey }`, or set `INSTAON_CLIENT_USERNAME` and `INSTAON_CLIENT_USERKEY`. This project doesn't include or distribute them. Easy4ip's client identity is built in.

## CLI

```bash
# Expose a CP Plus DVR's RTSP on 127.0.0.1:1554, direct P2P with relay fallback, reconnecting as needed
export INSTAON_CLIENT_USERNAME=… INSTAON_CLIENT_USERKEY=… DAHUA_P2P_USER=admin DAHUA_P2P_PASS=…
dahua-instaon-p2p tunnel <SERIAL> --profile instaon --mode auto -l 1554
ffplay "rtsp://admin:…@127.0.0.1:1554/cam/realmonitor?channel=1&subtype=1"

# An Easy4ip camera over the relay (the defaults)
dahua-instaon-p2p tunnel <SERIAL> -l 1554

# A report to attach to an issue (no secrets or addresses in it)
dahua-instaon-p2p doctor <SERIAL> --profile instaon --mode auto

# 10 photos, one every 5 s, each with its wire cost; the first one saved as JPEG (needs ffmpeg)
dahua-instaon-p2p snapshot <SERIAL> -n 10 -i 5 -o photo.jpg

# Stability test: live video for 10 minutes, fails on a 5 s stall
dahua-instaon-p2p soak <SERIAL> -m 10

# Is there audio? Count its frames for a minute and save it (AAC as .aac, G.711 A-law as raw: ffplay -f alaw -ar 8000 sound.raw)
dahua-instaon-p2p soak <SERIAL> -m 1 -s 0 --audio-out sound.aac
```

Common options: `--profile easy4ip|instaon`, `--mode relay|direct|auto`, `--channel-auth auto|always|never`, `--realms concurrent|serial`, and `-v` for a (redacted) protocol log.

## Library

```ts
import { Supervisor, openTunnel, openRtsp, captureKeyframe } from 'dahua-instaon-p2p';

// Long-running: a supervised tunnel with a local RTSP port that survives reconnects
const dvr = new Supervisor({
  serial: '<SERIAL>',
  profile: 'instaon',
  client: { username: '…', userkey: '…' },   // or INSTAON_CLIENT_USERNAME / INSTAON_CLIENT_USERKEY
  auth: { username: 'admin', password: '…' },
  mode: 'auto',
  keepAlive: 'always',
});
dvr.on('state', (state, detail) => console.log(state, detail ?? ''));
dvr.on('notice', message => console.warn(message));
const port = await dvr.listen({ host: '127.0.0.1', port: 0, targetPort: 554 });

// One-off: a single session, live frames and a photo
const tunnel = await openTunnel({ serial: '<SERIAL>' });
const rtsp = await openRtsp(tunnel, { user: 'admin', pass: '…', channel: 1, subtype: 1 });
rtsp.on('frame', f => console.log(f.codec, f.keyframe, f.data.length));

// Audio too, if the stream has it (enable it per stream in the device's encode settings)
const live = await openRtsp(tunnel, { user: 'admin', pass: '…', channel: 1, subtype: 0, audio: true });
console.log(live.audioTrack); // { codec: 'aac' | 'pcma' | 'pcmu' | ..., sampleRate, channels, config? } or null
live.on('audio', a => console.log(a.codec, a.timestamp, a.data.length));
const { frame, bytes } = await captureKeyframe(tunnel, { user: 'admin', pass: '…' });
console.log(tunnel.stats); // udpBytesIn/Out, PTCP counters, mode
tunnel.close();
```

## Measured

**CP Plus 16-channel DVR on InstaOn** (HEVC main 2560×1440, sub 720×576, 2026-12-01):

| | |
|---|---|
| Handshake | relay ~1 s; direct ~6 s, of which 5 s is InstaOn's hole-punch receive window |
| Two connections at once, direct, 60 s | ch1 main and ch2 sub: 1200 and 1190 frames, no retransmissions |

**Intelbras iM4-C on Easy4ip** (sub stream 640×480 H.264, relay, 2026-09-30, upstream):

| | |
|---|---|
| Handshake | ~0.5 s (p90 0.55 s) |
| Live, 10 × 30 s | 10/10 intact streams; 12–143 datagrams per session arrived out of order, all reordered |
| Photo | ~0.8 s, 52–111 KB on the wire |
| Idle tunnel | a heartbeat every 5 s, under 2 MB/month |

## P2P sessions are limited: please keep one per device

Devices accept only a few P2P sessions at a time (a CP Plus DVR allows 4), and they hold a closed or dropped session for a while: about 15–20 s on Easy4ip relays and up to ~90 s on CP Plus. Opening tunnels in a quick loop can lock everyone out for a minute or two, the vendor app included.

So please **keep one tunnel per device** and reuse it: RTSP sessions and photos come and go inside it. The `Supervisor` does this for you, and backs off between reconnects (5, 10, 30, 60, then 300 s). `openTunnel` also waits for a busy relay (`busyRetryMs`, 35 s by default) before throwing `DeviceBusy`.

## Troubleshooting

- **`DeviceAuthRequired` / `DeviceAuthFailed`:** the device wants channel authentication. Please pass the device login (`auth`), and check it.
- **`Unauthorized` from the cloud right after a restart:** InstaOn sometimes answers this for a minute or two. The `Supervisor` retries, and only gives up after an hour of rejections; if it persists, please check your client username and key.
- **Stalls that look like protocol bugs:** a saturated Wi-Fi link or uplink can starve the session. Please check the link before anything else.
- **Please run `doctor`** and attach its output when opening an issue.

## Source layout

Lower layers never import from higher ones.

| Folder | Layer | Files |
|---|---|---|
| `src/protocol/` | Wire formats: DH-HTTP, PTCP, crypto, cloud profiles, log redaction | `dhhttp`, `ptcp`, `crypto`, `profiles`, `redact` |
| `src/transport/` | Getting a session up and carrying TCP over it: relay and direct handshakes, realms | `handshake`, `direct`, `tunnel` |
| `src/media/` | RTSP over a tunnel: RTP depacketizing, frames, keyframes | `rtsp`, `camera` |
| `src/` | Public API and the high-level `Supervisor` | `index`, `supervisor` |
| `src/cli/` | The `dahua-instaon-p2p` command and `doctor` | `main`, `doctor` |

`test/` mirrors `src/`, with `test/helpers/` (a fake device) and `test/fixtures/` (reference vectors).
`tools/` holds the long-run soak test.

## Tests

```bash
npm test            # PTCP over a lossy link, re-segmented retransmissions, wrap-around, tunnel and
                    # Supervisor against a fake device, direct mode over UDP, RTP depacketization,
                    # and InstaOn requests and crypto checked byte for byte against a reference
npm run typecheck
```

## License

MIT. Please refer to [LICENSE](LICENSE).
