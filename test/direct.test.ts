import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { punchPackets } from '../src/direct.js';

// Built with the same expressions as the Python dh-p2p tunnel (main.py), fixed inputs.
const v = JSON.parse(fs.readFileSync(new URL('./fixtures/punch-vectors.json', import.meta.url), 'utf8'));
const hex = (s: string) => Buffer.from(s, 'hex');

test('hole-punch packets match the Python tunnel byte for byte', () => {
  const [lh, lp] = v.local.split(':');
  const p = punchPackets(hex(v.identify), { host: v.pub[0], port: v.pub[1] }, { host: lh, port: Number(lp) }, hex(v.cookie), hex(v.transId));
  assert.equal(p.first.toString('hex'), v.first);
  assert.equal(p.second(hex(v.replyTransId)).toString('hex'), v.second);
  assert.equal(p.auth(hex(v.replyTransId)).toString('hex'), v.auth);
});
