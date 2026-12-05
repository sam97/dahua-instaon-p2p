// Audio over RTSP: the SDP's audio track, and RTP → audio frames.
// Sample-based codecs (G.711 A-law/µ-law, G.726, L16, ...) pass through as the RTP payload;
// AAC (MPEG4-GENERIC, RFC 3640) is split into raw access units, with fragmented ones reassembled.

export type AudioCodec = 'pcma' | 'pcmu' | 'aac' | 'g726' | 'l16' | 'opus' | 'other';

export interface AacLayout {
  /** Bits per AU-header field (RFC 3640); AAC-hbr is 13/3/3. */
  sizeLength: number;
  indexLength: number;
  indexDeltaLength: number;
}

export interface AudioTrack {
  control: string;
  payloadType: number;
  /** Encoding name from the SDP, upper case: PCMA, PCMU, MPEG4-GENERIC, G726-32, L16, ... */
  encoding: string;
  codec: AudioCodec;
  /** RTP clock rate, which for these codecs is the sample rate. */
  sampleRate: number;
  channels: number;
  /** AAC only: the AudioSpecificConfig from the SDP (`config=`). */
  config?: Buffer;
  /** AAC only: how the AU headers are laid out. */
  aac?: AacLayout;
}

export interface AudioFrame {
  /** AAC: one raw access unit, without ADTS (see `adtsFrame`). Other codecs: the RTP payload as sent. */
  data: Buffer;
  codec: AudioCodec;
  sampleRate: number;
  channels: number;
  /** RTP timestamp, in units of `sampleRate`. */
  timestamp: number;
}

/** RTP static payload types a device may use without an a=rtpmap line (RFC 3551). */
const STATIC: Record<number, [string, number, number]> = {
  0: ['PCMU', 8000, 1],
  8: ['PCMA', 8000, 1],
  10: ['L16', 44100, 2],
  11: ['L16', 44100, 1],
};

function codecOf(encoding: string): AudioCodec {
  if (encoding === 'PCMA') return 'pcma';
  if (encoding === 'PCMU') return 'pcmu';
  if (encoding === 'MPEG4-GENERIC') return 'aac';
  if (/^(AAL2-)?G726/.test(encoding)) return 'g726';
  if (encoding === 'L16') return 'l16';
  if (encoding === 'OPUS') return 'opus';
  return 'other';
}

interface MediaSection {
  media: string;
  formats: string[];
  /** Attribute lines without the leading "a=". */
  attrs: string[];
}

function mediaSections(sdp: string): MediaSection[] {
  const sections: MediaSection[] = [];
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('m=')) {
      const [media, , , ...formats] = line.slice(2).trim().split(/\s+/);
      sections.push({ media, formats, attrs: [] });
    } else if (line.startsWith('a=') && sections.length) {
      sections[sections.length - 1].attrs.push(line.slice(2).trim());
    }
  }
  return sections;
}

/**
 * The first audio track the device sends. A track marked `sendonly` is an ONVIF backchannel
 * (audio *to* the device), and is skipped.
 */
export function parseSdpAudio(sdp: string): AudioTrack | null {
  for (const s of mediaSections(sdp)) {
    if (s.media !== 'audio' || s.attrs.includes('sendonly') || !s.formats.length) continue;
    const payloadType = Number(s.formats[0]);
    let control = '';
    let rtpmap: [string, number, number] | undefined = STATIC[payloadType];
    let fmtp = '';
    for (const a of s.attrs) {
      if (a.startsWith('control:')) control = a.slice(8).trim();
      const m = /^rtpmap:(\d+)\s+([^/\s]+)\/(\d+)(?:\/(\d+))?/.exec(a);
      if (m && Number(m[1]) === payloadType) rtpmap = [m[2].toUpperCase(), Number(m[3]), Number(m[4] || 0)];
      if (a.startsWith(`fmtp:${payloadType} `)) fmtp = a.slice(a.indexOf(' ') + 1);
    }
    if (!rtpmap) continue;
    const [encoding, sampleRate, channels] = rtpmap;
    const codec = codecOf(encoding);
    const track: AudioTrack = { control, payloadType, encoding, codec, sampleRate, channels: channels || 1 };
    if (codec === 'aac') {
      const p: Record<string, string> = {};
      for (const kv of fmtp.split(';')) {
        const i = kv.indexOf('=');
        if (i > 0) p[kv.slice(0, i).trim().toLowerCase()] = kv.slice(i + 1).trim();
      }
      track.aac = {
        sizeLength: Number(p.sizelength || 0),
        indexLength: Number(p.indexlength || 0),
        indexDeltaLength: Number(p.indexdeltalength || 0),
      };
      if (p.config && /^([0-9a-f]{2})+$/i.test(p.config)) {
        track.config = Buffer.from(p.config, 'hex');
        if (!channels) track.channels = parseAudioSpecificConfig(track.config).channels || 1;
      }
    }
    return track;
  }
  return null;
}

class BitReader {
  private bit = 0;
  constructor(private buf: Buffer) {}
  read(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++, this.bit++) {
      const byte = this.buf[this.bit >> 3] ?? 0;
      v = v * 2 + ((byte >> (7 - (this.bit & 7))) & 1);
    }
    return v;
  }
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export interface AudioSpecificConfig {
  /** 2 = AAC-LC. */
  objectType: number;
  sampleRate: number;
  /** Channel configuration; 0 means it is given in-band. */
  channels: number;
  /** Samples per access unit: 1024, or 960. */
  frameLength: number;
}

/** Reads the start of an MPEG-4 AudioSpecificConfig (ISO 14496-3 §1.6.2.1). */
export function parseAudioSpecificConfig(config: Buffer): AudioSpecificConfig {
  const r = new BitReader(config);
  let objectType = r.read(5);
  if (objectType === 31) objectType = 32 + r.read(6);
  const freqIndex = r.read(4);
  const sampleRate = freqIndex === 15 ? r.read(24) : (AAC_RATES[freqIndex] ?? 0);
  const channels = r.read(4);
  // GASpecificConfig starts with frameLengthFlag for the AAC object types devices use
  const frameLength = [1, 2, 3, 4, 6, 7].includes(objectType) && r.read(1) ? 960 : 1024;
  return { objectType, sampleRate, channels, frameLength };
}

/**
 * One raw AAC access unit with a 7-byte ADTS header in front, the form ffmpeg, players and
 * `.aac` files take. Throws for profiles ADTS cannot describe (only AAC Main, LC, SSR and LTP).
 */
export function adtsFrame(config: Buffer, au: Buffer): Buffer {
  const asc = parseAudioSpecificConfig(config);
  if (asc.objectType < 1 || asc.objectType > 4) throw new Error(`ADTS cannot carry AAC object type ${asc.objectType}`);
  const freqIndex = AAC_RATES.indexOf(asc.sampleRate);
  if (freqIndex < 0) throw new Error(`ADTS cannot carry a ${asc.sampleRate} Hz sample rate`);
  const len = 7 + au.length;
  if (len > 0x1fff) throw new Error(`access unit too large for ADTS (${au.length} B)`);
  const profile = asc.objectType - 1;
  const ch = asc.channels & 7;
  const h = Buffer.from([
    0xff,
    0xf1, // MPEG-4, layer 0, no CRC
    (profile << 6) | (freqIndex << 2) | (ch >> 2),
    ((ch & 3) << 6) | (len >> 11),
    (len >> 3) & 0xff,
    ((len & 7) << 5) | 0x1f,
    0xfc, // buffer fullness 0x7FF (VBR), one raw data block
  ]);
  return Buffer.concat([h, au]);
}

/** RTP → audio frames. An AAC access unit that lost a fragment is dropped. */
export class AudioDepacketizer {
  private lastSeq: number | null = null;
  private fragment: { ts: number; size: number; parts: Buffer[]; got: number } | null = null;
  private readonly frameLength: number;

  constructor(
    private track: AudioTrack,
    private onFrame: (f: AudioFrame) => void,
  ) {
    this.frameLength = track.config ? parseAudioSpecificConfig(track.config).frameLength : 1024;
  }

  push(rtp: Buffer): void {
    if (rtp.length < 12 || rtp[0] >> 6 !== 2) return;
    const csrc = rtp[0] & 0x0f;
    const hasExt = (rtp[0] & 0x10) !== 0;
    const padding = (rtp[0] & 0x20) !== 0;
    if ((rtp[1] & 0x7f) !== this.track.payloadType) return;
    const seq = rtp.readUInt16BE(2);
    const ts = rtp.readUInt32BE(4);
    let off = 12 + csrc * 4;
    if (hasExt && rtp.length >= off + 4) off += 4 + rtp.readUInt16BE(off + 2) * 4;
    let end = rtp.length;
    if (padding) end -= rtp[rtp.length - 1];
    if (off >= end) return;
    const payload = rtp.subarray(off, end);

    const lost = this.lastSeq !== null && ((this.lastSeq + 1) & 0xffff) !== seq;
    this.lastSeq = seq;
    if (this.track.codec === 'aac') this.aac(payload, ts, lost);
    else this.emit(payload, ts);
  }

  private emit(data: Buffer, timestamp: number): void {
    const { codec, sampleRate, channels } = this.track;
    this.onFrame({ data, codec, sampleRate, channels, timestamp: timestamp >>> 0 });
  }

  private aac(p: Buffer, ts: number, lost: boolean): void {
    if (lost) this.fragment = null;
    const layout = this.track.aac;
    // No AU headers declared: one access unit per packet
    if (!layout || layout.sizeLength === 0) return this.emit(p, ts);
    if (p.length < 2) return;
    const headerBits = p.readUInt16BE(0);
    const dataStart = 2 + Math.ceil(headerBits / 8);
    if (dataStart > p.length) return;
    const reader = new BitReader(p.subarray(2, dataStart));
    const sizes: number[] = [];
    for (let bits = 0; ; ) {
      const step = layout.sizeLength + (sizes.length ? layout.indexDeltaLength : layout.indexLength);
      if (bits + step > headerBits) break;
      sizes.push(reader.read(layout.sizeLength));
      reader.read(step - layout.sizeLength);
      bits += step;
    }
    const data = p.subarray(dataStart);

    // A fragmented access unit: one AU header carrying the whole size, the same timestamp throughout
    if (this.fragment) {
      const f = this.fragment;
      if (sizes.length === 1 && sizes[0] === f.size && ts === f.ts) {
        f.parts.push(data);
        f.got += data.length;
        if (f.got >= f.size) {
          this.fragment = null;
          if (f.got === f.size) this.emit(Buffer.concat(f.parts), ts);
        }
        return;
      }
      this.fragment = null; // never completed: drop it
    }
    if (sizes.length === 1 && sizes[0] > data.length) {
      if (!lost) this.fragment = { ts, size: sizes[0], parts: [data], got: data.length };
      return;
    }
    let at = 0;
    for (let i = 0; i < sizes.length && at + sizes[i] <= data.length; i++) {
      this.emit(data.subarray(at, at + sizes[i]), ts + i * this.frameLength);
      at += sizes[i];
    }
  }
}
