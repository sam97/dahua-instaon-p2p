import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { AudioDepacketizer, AudioFrame, adtsFrame, parseAudioSpecificConfig, parseSdpAudio } from '../../src/media/audio.js';
import { parseSdpVideo, RtspClient, VideoFrame } from '../../src/media/rtsp.js';

// AAC-LC, 16 kHz, mono: object type 2, frequency index 8, channel configuration 1
const ASC = '1408';

const sdp = (audio: string[]) =>
  [
    'v=0',
    'o=- 2251938210 2251938210 IN IP4 0.0.0.0',
    's=Media Server',
    'm=video 0 RTP/AVP 96',
    'a=control:trackID=0',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 packetization-mode=1;profile-level-id=4D401E;sprop-parameter-sets=Z01AHpWoKA9puAgICBA=,aO48gA==',
    'a=recvonly',
    ...audio,
  ].join('\r\n');

const AAC_SDP = sdp([
  'm=audio 0 RTP/AVP 97',
  'a=control:trackID=1',
  'a=rtpmap:97 MPEG4-GENERIC/16000',
  `a=fmtp:97 streamtype=5;profile-level-id=1;mode=AAC-hbr;sizelength=13;indexlength=3;indexdeltalength=3;config=${ASC}`,
  'a=recvonly',
]);

const PCMA_SDP = sdp(['m=audio 0 RTP/AVP 8', 'a=control:trackID=1', 'a=rtpmap:8 PCMA/8000', 'a=recvonly']);

const rtp = (seq: number, ts: number, marker: boolean, payload: Buffer, pt: number) => {
  const h = Buffer.alloc(12);
  h[0] = 0x80;
  h[1] = (marker ? 0x80 : 0) | pt;
  h.writeUInt16BE(seq, 2);
  h.writeUInt32BE(ts, 4);
  return Buffer.concat([h, payload]);
};

/** RFC 3640 AAC-hbr payload: AU-headers-length, 13-bit size + 3-bit index per AU, then the AUs. */
const aacPayload = (sizes: number[], data: Buffer) => {
  const h = Buffer.alloc(2 + sizes.length * 2);
  h.writeUInt16BE(sizes.length * 16, 0);
  sizes.forEach((size, i) => h.writeUInt16BE(size << 3, 2 + i * 2));
  return Buffer.concat([h, data]);
};

test('SDP: AAC track with its AU-header layout and AudioSpecificConfig', () => {
  const t = parseSdpAudio(AAC_SDP)!;
  assert.equal(t.codec, 'aac');
  assert.equal(t.encoding, 'MPEG4-GENERIC');
  assert.equal(t.payloadType, 97);
  assert.equal(t.control, 'trackID=1');
  assert.equal(t.sampleRate, 16000);
  assert.equal(t.channels, 1); // from the config: the rtpmap gives none
  assert.deepEqual(t.aac, { sizeLength: 13, indexLength: 3, indexDeltaLength: 3 });
  assert.equal(t.config?.toString('hex'), ASC);
  // The video track is unaffected by an audio section after it
  assert.equal(parseSdpVideo(AAC_SDP)?.codec, 'h264');
});

test('SDP: G.711 by static payload type, without an rtpmap line', () => {
  const t = parseSdpAudio(sdp(['m=audio 0 RTP/AVP 0', 'a=control:trackID=1']))!;
  assert.equal(t.codec, 'pcmu');
  assert.equal(t.sampleRate, 8000);
  assert.equal(t.channels, 1);
});

test('SDP: an ONVIF backchannel (sendonly) is not taken for the audio the device sends', () => {
  const back = ['m=audio 0 RTP/AVP 0', 'a=control:trackID=2', 'a=rtpmap:0 PCMU/8000', 'a=sendonly'];
  assert.equal(parseSdpAudio(sdp(back)), null);
  assert.equal(parseSdpAudio(sdp([...back, 'm=audio 0 RTP/AVP 8', 'a=control:trackID=1', 'a=rtpmap:8 PCMA/8000']))?.control, 'trackID=1');
  assert.equal(parseSdpAudio(sdp([])), null);
});

test('AudioSpecificConfig and ADTS header', () => {
  assert.deepEqual(parseAudioSpecificConfig(Buffer.from(ASC, 'hex')), { objectType: 2, sampleRate: 16000, channels: 1, frameLength: 1024 });
  const au = Buffer.alloc(100, 1);
  const f = adtsFrame(Buffer.from(ASC, 'hex'), au);
  assert.equal(f.length, 107);
  assert.equal(f.readUInt16BE(0) & 0xfff6, 0xfff0); // syncword, MPEG-4, layer 0
  assert.equal(f[1] & 1, 1); // no CRC
  assert.equal(f[2] >> 6, 1); // profile = LC (object type - 1)
  assert.equal((f[2] >> 2) & 0xf, 8); // 16 kHz
  assert.equal(((f[2] & 1) << 2) | (f[3] >> 6), 1); // mono
  assert.equal(((f[3] & 3) << 11) | (f[4] << 3) | (f[5] >> 5), 107); // frame length
  assert.ok(f.subarray(7).equals(au));
  assert.throws(() => adtsFrame(Buffer.from('2b8a08', 'hex'), au)); // HE-AAC (object type 5)
});

test('G.711: the RTP payload passes through with its timestamp', () => {
  const frames: AudioFrame[] = [];
  const d = new AudioDepacketizer(parseSdpAudio(PCMA_SDP)!, f => frames.push(f));
  d.push(rtp(1, 160, true, Buffer.alloc(160, 0xd5), 8));
  d.push(rtp(2, 320, true, Buffer.alloc(160, 0x55), 96)); // video payload type: not ours
  assert.equal(frames.length, 1);
  assert.deepEqual({ ...frames[0], data: frames[0].data.length }, { codec: 'pcma', sampleRate: 8000, channels: 1, timestamp: 160, data: 160 });
});

test('AAC: several access units in one packet, each with its own timestamp', () => {
  const frames: AudioFrame[] = [];
  const d = new AudioDepacketizer(parseSdpAudio(AAC_SDP)!, f => frames.push(f));
  const a = Buffer.alloc(30, 0xa);
  const b = Buffer.alloc(45, 0xb);
  d.push(rtp(1, 5000, true, aacPayload([30, 45], Buffer.concat([a, b])), 97));
  assert.equal(frames.length, 2);
  assert.ok(frames[0].data.equals(a));
  assert.ok(frames[1].data.equals(b));
  assert.equal(frames[0].timestamp, 5000);
  assert.equal(frames[1].timestamp, 5000 + 1024);
  assert.equal(frames[0].codec, 'aac');
});

test('AAC: a fragmented access unit is reassembled, and dropped when a fragment is lost', () => {
  const frames: AudioFrame[] = [];
  const d = new AudioDepacketizer(parseSdpAudio(AAC_SDP)!, f => frames.push(f));
  const au = Buffer.from(Array.from({ length: 900 }, (_, i) => i & 0xff));
  d.push(rtp(1, 1000, false, aacPayload([900], au.subarray(0, 400)), 97));
  d.push(rtp(2, 1000, true, aacPayload([900], au.subarray(400)), 97));
  assert.equal(frames.length, 1);
  assert.ok(frames[0].data.equals(au));

  d.push(rtp(3, 2024, false, aacPayload([900], au.subarray(0, 300)), 97));
  // seq 4 lost
  d.push(rtp(5, 2024, true, aacPayload([900], au.subarray(600)), 97));
  d.push(rtp(6, 3048, true, aacPayload([10], Buffer.alloc(10)), 97));
  assert.equal(frames.length, 2);
  assert.equal(frames[1].timestamp, 3048);
  assert.equal(frames[1].data.length, 10);
});

/** A device that speaks just enough RTSP: DESCRIBE, SETUP, PLAY, then one video and one audio packet. */
async function fakeRtspDevice(body: string, o: { rejectAudio?: boolean } = {}) {
  const setups: string[] = [];
  const server = net.createServer(sock => {
    let buf = '';
    sock.on('data', d => {
      buf += d.toString('latin1');
      for (let end; (end = buf.indexOf('\r\n\r\n')) >= 0; ) {
        const head = buf.slice(0, end);
        buf = buf.slice(end + 4);
        const [method, url] = head.split(' ');
        const cseq = /CSeq: (\d+)/.exec(head)?.[1];
        const transport = /Transport: (.*)/.exec(head)?.[1];
        const reply = (status: string, headers: string[] = [], content = '') =>
          sock.write(
            [`RTSP/1.0 ${status}`, `CSeq: ${cseq}`, ...headers, `Content-Length: ${Buffer.byteLength(content)}`].join('\r\n') + '\r\n\r\n' + content,
          );
        if (method === 'DESCRIBE') reply('200 OK', ['Content-Base: rtsp://127.0.0.1/live/', 'Content-Type: application/sdp'], body);
        else if (method === 'SETUP') {
          setups.push(`${url} ${transport}`);
          if (o.rejectAudio && url.endsWith('trackID=1')) reply('461 Unsupported Transport');
          else reply('200 OK', ['Session: 77;timeout=60', `Transport: ${transport}`]);
        } else if (method === 'PLAY') {
          reply('200 OK', ['Session: 77']);
          const frame = (ch: number, packet: Buffer) => Buffer.concat([Buffer.from([0x24, ch, packet.length >> 8, packet.length & 0xff]), packet]);
          sock.write(frame(0, rtp(1, 9000, true, Buffer.from([0x65, 1, 2, 3]), 96)));
          sock.write(frame(2, rtp(1, 160, true, Buffer.alloc(160, 0xd5), 8)));
        } else reply('200 OK');
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return { setups, port, close: () => new Promise(r => server.close(r)) };
}

async function play(port: number, audio: boolean) {
  const client = new RtspClient(net.connect(port, '127.0.0.1'), { url: 'rtsp://127.0.0.1/live', audio });
  const video: VideoFrame[] = [];
  const sound: AudioFrame[] = [];
  client.on('frame', f => video.push(f));
  client.on('audio', f => sound.push(f));
  await client.start();
  await new Promise(r => setTimeout(r, 100));
  await client.close();
  return { client, video, sound };
}

test('RtspClient with audio: SETUPs both tracks and emits video and audio frames', async () => {
  const dev = await fakeRtspDevice(PCMA_SDP);
  const { client, video, sound } = await play(dev.port, true);
  assert.deepEqual(dev.setups, [
    'rtsp://127.0.0.1/live/trackID=0 RTP/AVP/TCP;unicast;interleaved=0-1',
    'rtsp://127.0.0.1/live/trackID=1 RTP/AVP/TCP;unicast;interleaved=2-3',
  ]);
  assert.equal(client.audioTrack?.codec, 'pcma');
  assert.equal(video.length, 1);
  assert.equal(sound.length, 1);
  assert.equal(sound[0].data.length, 160);
  await dev.close();
});

test('RtspClient without audio (the default): video only, audio packets ignored', async () => {
  const dev = await fakeRtspDevice(PCMA_SDP);
  const { client, video, sound } = await play(dev.port, false);
  assert.equal(dev.setups.length, 1);
  assert.equal(client.audioTrack, null);
  assert.equal(client.offeredAudio?.codec, 'pcma', 'what the stream offers is known without playing it');
  assert.equal(video.length, 1);
  assert.equal(sound.length, 0);
  await dev.close();
});

test('RtspClient: a device that refuses the audio SETUP still plays video', async () => {
  const dev = await fakeRtspDevice(PCMA_SDP, { rejectAudio: true });
  const { client, video, sound } = await play(dev.port, true);
  assert.equal(dev.setups.length, 2);
  assert.equal(client.audioTrack, null);
  assert.equal(video.length, 1);
  assert.equal(sound.length, 0);
  await dev.close();
});
