import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { authBlock, decryptDeviceInfo, deviceKey, devAuth, sessionDecrypt, sessionEncrypt } from '../../src/protocol/crypto.js';

// Generated from the Python dh-p2p helpers with fake credentials and a fixed nonce and clock.
const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'python-vectors.json'), 'utf8'));
const c = v.crypto;

test('device key matches Python get_key', () => {
  assert.equal(deviceKey(c.user, c.pass, c.randsalt).toString(), c.key);
});

test('LocalAddr encryption matches Python get_enc / get_dec', () => {
  const key = deviceKey(c.user, c.pass, c.randsalt);
  assert.equal(sessionEncrypt(key, v.nonce, c.plain), c.enc);
  assert.equal(sessionDecrypt(key, v.nonce, c.enc), c.dec);
  assert.equal(sessionDecrypt(key, String(v.nonce), c.enc), c.plain, 'nonce as string (from XML)');
});

test('auth block matches Python get_auth, with and without a salt', () => {
  const key = deviceKey(c.user, c.pass, c.randsalt);
  assert.equal(authBlock(c.user, key, v.nonce, c.randsalt, c.enc, c.createDate), c.auth);
  assert.equal(authBlock(c.user, key, v.nonce, '', '', c.createDate), c.authNoSalt);
  assert.equal(devAuth(key, String(v.nonce), c.createDate, c.enc), /<DevAuth>(.*)<\/DevAuth>/.exec(c.auth)![1]);
});

test('device info decrypts like Python get_device_info', () => {
  assert.deepEqual(decryptDeviceInfo(v.info.enc), v.info.plain);
  assert.deepEqual(v.info.pyDecoded, v.info.plain);
  assert.equal(decryptDeviceInfo('not base64 json'), null);
  assert.equal(decryptDeviceInfo(undefined), null);
});
