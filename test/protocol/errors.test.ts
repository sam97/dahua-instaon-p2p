import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { DhSocket } from '../../src/protocol/dhhttp.js';
import { redactError } from '../../src/protocol/redact.js';

// Error messages reach apps' normal (not debug) logs, e.g. as the supervisor's backoff detail:
// no serial, relay token or device address in them.

const SERIAL = 'ABCDEFGH12345678';

test('redactError: serials and relay tokens in paths, and bare addresses (not loopback)', () => {
  const out = redactError(
    `/probe/device/${SERIAL}: 404 Not Found; /relay/start/TOKEN-abc123: 403 Forbidden; ` +
    'timeout waiting for 203.0.113.7:8800; LAN 192.168.1.50:37777; local 127.0.0.1:1554',
  );
  for (const leak of [SERIAL, 'TOKEN-abc123', '203.0.113.7', '192.168.1.50']) assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
  assert.ok(out.includes('/probe/device/ABCD…5678: 404 Not Found'), out);
  assert.ok(out.includes('timeout waiting for <address>:8800'), out);
  assert.ok(out.includes('127.0.0.1:1554'), 'loopback is kept');
});

test("a cloud error for a path with the serial doesn't carry the serial", async () => {
  // A stand-in cloud server that answers every request with 404, echoing its CSeq.
  const cloud = dgram.createSocket('udp4');
  cloud.on('message', (msg, from) => {
    const cseq = /CSeq:\s*(\d+)/i.exec(msg.toString())?.[1] ?? '1';
    cloud.send(`HTTP/1.1 404 Not Found\r\nCSeq: ${cseq}\r\n\r\n`, from.port, from.address);
  });
  await new Promise<void>(resolve => cloud.bind(0, '127.0.0.1', resolve));
  const sock = new DhSocket();
  await sock.bind();
  try {
    await assert.rejects(sock.call({ host: '127.0.0.1', port: cloud.address().port }, `/probe/device/${SERIAL}`), (err: Error & { code?: number }) => {
      assert.equal(err.code, 404);
      assert.ok(!err.message.includes(SERIAL), err.message);
      assert.equal(err.message, '/probe/device/ABCD…5678: 404 Not Found');
      return true;
    });
  } finally {
    sock.close();
    cloud.close();
  }
});
