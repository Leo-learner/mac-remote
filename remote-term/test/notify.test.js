import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Notifier, vapidAuthHeader, vapidKeys } from '../agent/notify.js';

const point = (jwk) => Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
async function closedPort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('zero-dep VAPID keys are full length and sign valid ES256 JWTs', () => {
  for (let i = 0; i < 300; i += 1) {
    const keys = vapidKeys();
    assert.equal(Buffer.from(keys.publicKey, 'base64url').length, 65);
    assert.equal(Buffer.from(keys.privateKey, 'base64url').length, 32);
  }
  const keys = vapidKeys();
  const auth = vapidAuthHeader('https://web.push.apple.com/sub', { subject: 'mailto:owner@remote-term.invalid', ...keys });
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(auth);
  assert.equal(k, keys.publicKey);
  const raw = Buffer.from(keys.publicKey, 'base64url');
  const pub = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33, 65).toString('base64url') } });
  const [h, p, s] = jwt.split('.');
  assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('a first start makes and keeps its VAPID keys', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'rt-push-')), 'push.json');
  const n = await new Notifier({ file }).load();
  assert.equal(Buffer.from(n.publicKey, 'base64url').length, 65);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).vapid.publicKey, n.publicKey);
  assert.equal((await new Notifier({ file }).load()).publicKey, n.publicKey);
});

test('a network failure via proxy is logged, not thrown, and keeps the subscription', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'rt-push-')), 'push.json');
  const logs = [];
  const n = await new Notifier({ file, subject: 'https://term.example.test', proxy: `http://127.0.0.1:${await closedPort()}`, log: (e, d) => logs.push({ event: e, ...d }) }).load();
  const k = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  n.subscribe('phone', { endpoint: 'https://web.push.apple.com/QGuQyavXutnMH4XlAX2bjJGm0B', keys: { p256dh: point(k).toString('base64url'), auth: randomBytes(16).toString('base64url') } });
  assert.equal(await n.notify({ kind: 'bell', sessionId: 's1', label: 'zsh' }), 0);
  assert.deepEqual(logs.map(({ event, status }) => ({ event, status })), [{ event: 'push-failed', status: null }]);
  assert.match(logs[0].message, /ECONNREFUSED/);
  assert.equal(n.subscriptions.length, 1);
  await n.flush();
});
