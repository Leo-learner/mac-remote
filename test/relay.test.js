// End-to-end checks of the relay's security boundary with a fake agent.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { base32Encode, hashPassword, totpAt } from '../relay/auth.js';
import { createRelay } from '../relay/server.js';

const WebSocket = createRequire(new URL('../relay/package.json', import.meta.url))('ws');
const PASSWORD = 'test-password-123', TOTP_SECRET = base32Encode(randomBytes(20)), AGENT_TOKEN = randomBytes(32).toString('base64url');
const config = { port: 0, host: '127.0.0.1', publicOrigin: 'http://127.0.0.1', passwordHash: '', totpSecret: TOTP_SECRET, agentTokenSha256: createHash('sha256').update(AGENT_TOKEN).digest('hex'), dataDir: '' };

let relay, base, cookie = '', agentSocket;
const viewerCounts = [];
const counter = () => Math.floor(Date.now() / 30_000);

before(async () => {
  config.passwordHash = await hashPassword(PASSWORD);
  config.dataDir = await mkdtemp(join(tmpdir(), 'relay-test-'));
  relay = createRelay(config);
  base = `http://127.0.0.1:${await relay.listen(0, '127.0.0.1')}`;
  config.publicOrigin = base;
});
after(async () => { agentSocket?.terminate(); await relay.close(); });

const request = (path, { method = 'GET', body, headers = {} } = {}) => fetch(base + path, {
  method, redirect: 'manual',
  headers: { origin: base, cookie, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});
const login = (code, extra = {}) => request('/auth/login', { method: 'POST', body: { password: PASSWORD, code }, ...extra });
const connectAgent = (token, onMessage = () => {}) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/agent`, { headers: { authorization: `Bearer ${token}` } });
  ws.on('message', (data) => onMessage(ws, JSON.parse(data)));
  ws.once('open', () => resolve(ws)); ws.once('error', reject);
});

test('anonymous visitors only get a neutral login page', async () => {
  const res = await request('/', { headers: { cookie: '' } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('x-robots-tag'), /noindex/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  const files = [await res.text(), ...(await Promise.all(['login.js', 'login.css', 'manifest.webmanifest'].map((f) => readFile(new URL(`../web/public/${f}`, import.meta.url), 'utf8'))))];
  for (const text of files) assert.doesNotMatch(text, /remote|control|terminal|mac\b|远程|控制|终端/i);
  assert.equal(await (await request('/robots.txt')).text(), 'User-agent: *\nDisallow: /\n');
});

test('the control UI and API are closed without a session', async () => {
  for (const p of ['/app/', '/app/app.js', '/app/app.css']) { const r = await request(p); assert.equal(r.status, 302, p); assert.equal(r.headers.get('location'), '/'); }
  assert.equal((await request('/api/state')).status, 401);
  assert.equal((await request('/api/action', { method: 'POST', body: { action: 'state.get' } })).status, 401);
  assert.equal((await request('/api/icon/com.apple.Safari')).status, 401);
});

test('login rejects a foreign Origin and wrong credentials', async () => {
  assert.equal((await login(totpAt(TOTP_SECRET, counter()), { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request('/auth/login', { method: 'POST', body: { password: 'nope', code: '000000' } })).status, 401);
});

test('password + TOTP logs in; the same code cannot be replayed', async () => {
  const code = totpAt(TOTP_SECRET, counter()), res = await login(code);
  assert.equal(res.status, 200);
  const sc = res.headers.getSetCookie()[0];
  assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/);
  cookie = sc.split(';')[0];
  assert.equal((await login(code, { headers: { cookie: '' } })).status, 401, 'replayed code');
});

test('with a session: UI loads, agent offline is reported', async () => {
  assert.equal((await request('/app/')).status, 200);
  assert.equal((await (await request('/api/state')).json()).online, false);
  assert.equal((await request('/api/action', { method: 'POST', body: { action: 'sound.volume.set', params: { value: 5 } } })).status, 503);
  assert.equal((await request('/api/action', { method: 'POST', body: { action: 'shell.exec' } })).status, 400);
  assert.equal((await request('/api/action', { method: 'POST', body: { action: 'state.get' }, headers: { origin: 'https://evil.example' } })).status, 403);
});

test('agents need the right token', async () => {
  await assert.rejects(connectAgent('wrong-token'), /401/);
  agentSocket = await connectAgent(AGENT_TOKEN, (ws, msg) => {
    if (msg.type === 'viewers') viewerCounts.push(msg.count);
    if (msg.type === 'rpc') ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, result: { echoed: msg.action, params: msg.params, confirmed: msg.confirmed }, state: { fake: true } }));
  });
});

test('actions are forwarded to the agent and state flows back', async () => {
  const res = await request('/api/action', { method: 'POST', body: { action: 'sound.volume.set', params: { value: 7 }, confirmed: true } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).result, { echoed: 'sound.volume.set', params: { value: 7 }, confirmed: true });
  const state = await (await request('/api/state')).json();
  assert.equal(state.online, true); assert.deepEqual(state.state, { fake: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(viewerCounts.includes(1), `viewer count sent to agent: ${viewerCounts}`);
});

test('SSE /api/events pushes state updates immediately', async () => {
  const ac = new AbortController(), res = await fetch(`${base}/api/events`, { headers: { cookie }, signal: ac.signal });
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader(), dec = new TextDecoder();
  assert.match(dec.decode((await reader.read()).value), /^data: \{.*"online":true/);
  agentSocket.send(JSON.stringify({ type: 'state', state: { pushed: 42 } }));
  assert.match(dec.decode((await reader.read()).value), /"pushed":42/);
  ac.abort();
});

test('logout ends the session', async () => {
  assert.equal((await request('/auth/logout', { method: 'POST' })).status, 200);
  assert.equal((await request('/api/state')).status, 401);
});

test('repeated failures are throttled', async () => {
  const statuses = [];
  for (let i = 0; i < 4; i += 1) statuses.push((await request('/auth/login', { method: 'POST', body: { password: 'wrong', code: '123456' }, headers: { cookie: '' } })).status);
  assert.deepEqual(statuses.slice(-1), [429], statuses.join(','));
});
