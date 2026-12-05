# Changelog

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
