# Changelog

## 0.2.1 (2026-12-10)

### Fixed

- **Errors no longer carry the serial, a relay token or the device's address.** Error messages
  reach apps' normal logs (for example the supervisor's backoff detail), and a cloud error showed
  its request path with the full serial (`/probe/device/{SN}: 404 Not Found`), a timeout the
  device's address. Now `DhSocket.call` redacts the path, timeouts mask the address, and the
  supervisor redacts every state detail, `stats.lastError` and `down` reason. New: `redactError()`,
  which is `redact()` plus bare IPv4 addresses (loopback kept).

## 0.2.0 (2026-12-06)

### Added

- **Audio in the RTSP client.** With `audio: true`, `RtspClient` and `openRtsp` also set up the
  stream's audio track and emit `audio` events (`AudioFrame`). G.711, G.726 and L16 come through as
  the RTP payload; AAC (MPEG4-GENERIC) is split into raw access units, fragmented ones reassembled,
  and `adtsFrame` turns one into a playable ADTS frame. A device that refuses the audio track still
  plays video. Audio stays off by default. The `tunnel` port always passed audio through.
- **`RtspClient.offeredAudio`**, and `audio` in `captureKeyframe`'s result: the audio track the
  stream offers (or null), read from its SDP whether or not audio is played. Handy to show which
  cameras have a microphone.
- **`soak --audio` / `--audio-out <file>`** to check whether a stream carries audio, and save it.

### Changed

- The RTSP client reads the interleaved channel the device confirms in its `SETUP` reply, instead
  of assuming channel 0.

## 0.1.1 (2026-12-05)

### Changed

- **Faster return after a network outage.** While attempts fail because the network itself is down
  (DNS lookups failing, network unreachable), the `Supervisor` retries at least every 60 s
  (`networkRetrySeconds`) instead of backing off to 5 minutes. Other failures back off as before.

## 0.1.0 (2026-12-05)

First release as `dahua-instaon-p2p`, a fork of [ludufre/dahua-p2p](https://github.com/ludufre/dahua-p2p)
1.0.0. Everything below is new in this fork.

### Added

- **Cloud profiles.** `easy4ip` (the upstream default) and `instaon` (CP Plus). The InstaOn profile
  needs your own client key; none is shipped.
- **Channel authentication.** Devices that require a login on `p2p-channel` and `relay-channel`
  (`channelAuth`: `auto`, `always` or `never`; `auto` retries once with the login after a 403).
- **Direct P2P mode.** UDP hole punching, with the relay as fallback (`mode`: `relay`, `direct` or
  `auto`; the default stays `relay`, as upstream).
- **Several realms at once.** Snapshots and live streams of different channels over one session
  (`realms`: `concurrent` or `serial`; concurrent falls back to serial if the device refuses).
- **`Supervisor`.** Keeps the tunnel up: backoff (5/10/30/60/300 s), a fresh connection after
  repeated failures, `always` or `on-demand` keep-alive, a local port that stays open across
  reconnects, and a clean disconnect so the device frees its slots at once.
- **Diagnostics.** `notice` events, redacted logs (logins, keys, nonces, the device's addresses and
  most of its serial), and a `doctor` command whose report is safe to post.
- **Soak tool** (`tools/soak-long.ts`) for long runs.

### Fixed

- **Re-segmented retransmissions.** The stream is now reassembled byte by byte, so a device that
  re-cuts a retransmission no longer corrupts it.
- **Out-of-band `0x0a` messages.** These short messages take no space in the stream; counting them
  made the session misread the next message and drop.
- **Back-pressure.** A reader that can't keep up loses only its own connection, not the session.

### Tested

- Node 22, 24 and 26.
- A CP Plus NVR over InstaOn, direct and relay, including a 12-hour run that crossed the 2^32
  stream-counter wrap.
