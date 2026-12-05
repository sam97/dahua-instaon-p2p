import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildDhRequest } from '../../src/protocol/dhhttp.js';
import { MissingClientCredentials, resolveProfile, wsseCreated } from '../../src/protocol/profiles.js';
import { redact } from '../../src/protocol/redact.js';

// Generated from the Python dh-p2p helpers with fake credentials and a fixed nonce and clock.
const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'python-vectors.json'), 'utf8'));
const client = { username: 'test-client-user', userkey: 'test-client-key' };
const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');

test('instaon requests are byte-exact with the Python tunnel', () => {
  const profile = resolveProfile('instaon', { client, env: {} });
  const fixed = { nonce: vectors.nonce, created: vectors.created['local-offset'] };
  const reqs = vectors.requests.filter((r: { cloud: string }) => r.cloud === 'instaon');
  assert.equal(reqs.length, 2);
  for (const r of reqs) {
    const built = buildDhRequest(r.path, r.cseq, r.body ?? undefined, profile, fixed).toString();
    assert.equal(built, crlf(r.bytes));
  }
});

test('easy4ip GET requests match the Python tunnel; POSTs keep upstream format', () => {
  const profile = resolveProfile('easy4ip', { client });
  const fixed = { nonce: vectors.nonce, created: vectors.created.utc };
  const get = vectors.requests.find((r: { cloud: string; body: string | null }) => r.cloud === 'easy4ip' && !r.body);
  assert.equal(buildDhRequest(get.path, get.cseq, undefined, profile, fixed).toString(), crlf(get.bytes));
  const post = buildDhRequest('/x', 1, '<body/>', profile, fixed).toString();
  assert.match(post, /^DHPOST \/x HTTP\/1.1\r\nCSeq: 1\r\nAuthorization: /);
  assert.doesNotMatch(post, /Content-Length/);
  assert.ok(post.endsWith('\r\n\r\n<body/>'));
});

test('WSSE time styles', () => {
  const now = new Date(Date.UTC(2026, 11, 1, 10, 0, 45, 123));
  assert.equal(wsseCreated('utc', now), vectors.created.utc);
  assert.equal(wsseCreated('local-offset', now, 330), vectors.created['local-offset']);
  assert.equal(wsseCreated('local-offset', now, -180), '2026-12-01T07:00:45-03:00');
  assert.equal(wsseCreated('local-offset', now, 0), '2026-12-01T10:00:45+00:00');
});

test('instaon needs user-supplied client credentials', () => {
  assert.throws(() => resolveProfile('instaon', { env: {} }), MissingClientCredentials);
  assert.throws(() => resolveProfile('instaon', { env: { INSTAON_CLIENT_USERNAME: 'u' } }), MissingClientCredentials);
  const p = resolveProfile('instaon', { env: { INSTAON_CLIENT_USERNAME: 'u', INSTAON_CLIENT_USERKEY: 'k' } });
  assert.deepEqual(p.client, { username: 'u', userkey: 'k' });
  assert.equal(p.methodPrefix, 'NF');
  assert.equal(resolveProfile('easy4ip').methodPrefix, 'DH');
  assert.throws(() => resolveProfile('nope' as never), /unknown profile/);
});

test('custom profiles and overrides', () => {
  const base = resolveProfile('easy4ip');
  const p = resolveProfile({ ...base, name: 'mine', server: 'p2p.example.com:8800' }, { client: { userkey: 'other' } });
  assert.equal(p.server, 'p2p.example.com:8800');
  assert.equal(p.client.userkey, 'other');
  assert.equal(base.client.userkey, resolveProfile('easy4ip').client.userkey, 'built-in profile is not mutated');
});

test('redact hides secrets, addresses and most of the serial in headers, paths, XML and JSON', () => {
  const line =
    'X-WSSE: UsernameToken Username="me", PasswordDigest="abc=", Nonce="1", Created="2026" ' +
    '<body><CreateDate>1</CreateDate><DevAuth>xyz</DevAuth><Nonce>5</Nonce><RandSalt>s</RandSalt><UserName>admin</UserName>' +
    '<LocalAddr>enc==</LocalAddr><Identify>1 2</Identify></body> ' +
    '{"body/LocalAddr":"10.0.0.2:1","body/Nonce":"7","body/Info":"aGk=","body/PubAddr":"1.2.3.4:5"} ' +
    '{"body/PortMapAddr":"10.9.8.7:6"} <agentAddr>5.6.7.8:9</agentAddr> ' +
    'NFPOST /relay/start/ABC123-def456 <body> NFGET /online/p2psrv/1234567890ABCDEF NFPOST /device/1234567890ABCDEF/p2p-channel';
  const out = redact(line);
  for (const secret of ['ABC123', '"me"', 'abc=', '"2026"', 'xyz', '>admin<', 'enc==', '10.0.0.2', 'aGk=', '>s<',
    '1.2.3.4', '10.9.8.7', '5.6.7.8', '567890AB']) {
    assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
  }
  assert.ok(out.includes('<Identify>1 2</Identify>'));
  assert.ok(out.includes('/online/p2psrv/1234…CDEF') && out.includes('/device/1234…CDEF/p2p-channel'), out);
});

test('doctor fails clearly, without a network call, when the instaon key is missing', async () => {
  const { doctor } = await import('../../src/cli/doctor.js');
  const saved = { u: process.env.INSTAON_CLIENT_USERNAME, k: process.env.INSTAON_CLIENT_USERKEY };
  delete process.env.INSTAON_CLIENT_USERNAME;
  delete process.env.INSTAON_CLIENT_USERKEY;
  try {
    const r = await doctor({ serial: '1234567890ABCDEF', profile: 'instaon' });
    assert.equal(r.ok, false);
    assert.match(r.report, /needs your cloud client username and key/);
    assert.ok(!r.report.includes('1234567890ABCDEF'), 'serial is shortened');
  } finally {
    if (saved.u !== undefined) process.env.INSTAON_CLIENT_USERNAME = saved.u;
    if (saved.k !== undefined) process.env.INSTAON_CLIENT_USERKEY = saved.k;
  }
});
