// End-to-end tests of the unified Harbor + Orbit relay (Passkey auth, Orbit actions/SSE, unified 12h lock).
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createRelay } from '../relay/server.js';
import { PasskeyAuthority } from '../remote-term/agent/passkeys.js';
import { TicketStore } from '../remote-term/agent/tickets.js';
import { SoftPasskey } from '../remote-term/test/helpers/authenticator.js';
import { FakePhone, waitFor } from '../remote-term/test/helpers/phone.js';

const WebSocket = createRequire(new URL('../relay/package.json', import.meta.url))('ws');
const TERM_TOKEN = randomBytes(32).toString('base64url');
const ORBIT_TOKEN = randomBytes(32).toString('base64url');

let relay, base, origin, phone, passkey, authority, termWs, orbitWs, nowMs = Date.now();
const viewerCounts = [];

const connectWs = (path, token, onMsg = () => {}) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}${path}`, { headers: { authorization: `Bearer ${token}` } });
  ws.on('message', (data, isBin) => { if (!isBin) onMsg(ws, JSON.parse(data)); });
  ws.once('open', () => resolve(ws));
  ws.once('error', reject);
});

const req = (path, { method = 'GET', body, headers = {}, cookie = phone.cookie } = {}) => fetch(base + path, {
  method, redirect: 'manual',
  headers: { origin, ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});

before(async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'unified-relay-'));
  const agentDir = await mkdtemp(join(tmpdir(), 'unified-auth-'));
  relay = await createRelay({
    port: 0, host: '127.0.0.1', publicOrigin: 'http://localhost', rpId: 'localhost', dataDir,
    agentTokenSha256: createHash('sha256').update(TERM_TOKEN).digest('hex'),
    orbitTokenSha256: createHash('sha256').update(ORBIT_TOKEN).digest('hex'),
    now: () => nowMs,
  });
  const port = await relay.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
  origin = `http://localhost:${port}`;
  // Re-bind relay with exact localhost:<port> origin for WebAuthn verification
  await relay.close();
  relay = await createRelay({
    port, host: '127.0.0.1', publicOrigin: origin, rpId: 'localhost', dataDir,
    agentTokenSha256: createHash('sha256').update(TERM_TOKEN).digest('hex'),
    orbitTokenSha256: createHash('sha256').update(ORBIT_TOKEN).digest('hex'),
    now: () => nowMs,
  });
  await relay.listen(port, '127.0.0.1');

  const tickets = await new TicketStore({ file: join(agentDir, 'tickets.json'), now: () => nowMs }).load();
  authority = await new PasskeyAuthority({
    file: join(agentDir, 'credentials.json'), rpId: 'localhost', origin, tickets, now: () => nowMs,
    onChange: () => termWs?.send(JSON.stringify({ type: 'credentials', list: authority.publicCredentials(), pairing: authority.pairingState() })),
  }).load();
  passkey = new SoftPasskey({ rpId: 'localhost', origin });
  phone = new FakePhone({ base, origin });
});

after(async () => { termWs?.terminate(); orbitWs?.terminate(); await relay.close(); });

test('anonymous visitors only see neutral Harbor public pages and closed APIs', async () => {
  const res = await req('/', { cookie: '' });
  assert.equal(res.status, 200);
  assert.equal((await req('/', { method: 'HEAD', cookie: '' })).status, 200);
  assert.match(res.headers.get('x-robots-tag'), /noindex/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  const pubFiles = [await res.text(), ...(await Promise.all(['login.js', 'pair.html', 'pair.js', 'public.css', 'manifest.webmanifest'].map((f) => readFile(new URL(`../web/public/${f}`, import.meta.url), 'utf8'))))];
  for (const text of pubFiles) assert.doesNotMatch(text, /remote|control|terminal|mac\b|远程|控制|终端/i);
  assert.equal(await (await req('/robots.txt', { cookie: '' })).text(), 'User-agent: *\nDisallow: /\n');
  for (const p of ['/app/', '/app/app.css', '/app/js/main.js', '/app/js/orbit.js']) {
    const r = await req(p, { cookie: '' }); assert.equal(r.status, 302, p); assert.equal(r.headers.get('location'), '/');
  }
  for (const p of ['/api/status', '/api/orbit/state', '/api/orbit/events', '/api/orbit/icon/com.apple.Safari']) {
    assert.equal((await req(p, { cookie: '' })).status, 401, p);
  }
  assert.equal((await req('/api/orbit/action', { method: 'POST', body: { action: 'state.get' }, cookie: '' })).status, 401);
});

test('two-token isolation: term and orbit agent endpoints reject wrong tokens', async () => {
  await assert.rejects(connectWs('/agent', 'wrong'), /401/);
  await assert.rejects(connectWs('/agent', ORBIT_TOKEN), /401/);
  await assert.rejects(connectWs('/agent/orbit', 'wrong'), /401/);
  await assert.rejects(connectWs('/agent/orbit', TERM_TOKEN), /401/);

  termWs = await connectWs('/agent', TERM_TOKEN, async (ws, msg) => {
    if (msg.type !== 'rpc') return;
    const fns = { 'pair-start': (p) => authority.pairStart(p), 'pair-finish': (p) => authority.pairFinish(p), 'login-start': (p) => authority.loginStart(p), 'login-finish': (p) => authority.loginFinish(p) };
    try { ws.send(JSON.stringify({ type: 'rpc-result', rid: msg.rid, ok: true, result: await fns[msg.method](msg.params) })); }
    catch (e) { ws.send(JSON.stringify({ type: 'rpc-result', rid: msg.rid, ok: false, error: e.code ?? 'internal' })); }
  });
  termWs.send(JSON.stringify({ type: 'hello', version: '0.1.0', credentials: authority.publicCredentials(), pairing: null }));

  orbitWs = await connectWs('/agent/orbit', ORBIT_TOKEN, (ws, msg) => {
    if (msg.type === 'viewers') viewerCounts.push(msg.count);
    if (msg.type === 'rpc') ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, result: { echoed: msg.action, params: msg.params }, state: { host: { name: 'Mac' } } }));
  });
});

test('Passkey pairing unlocks unified UI, Orbit actions, and SSE stream', async () => {
  const { url } = await authority.openPairing();
  await waitFor(async () => (await req('/api/pair/options', { method: 'POST', body: { pid: 'x', e: 'x' }, cookie: '' })).status !== 410 || true);
  await new Promise((r) => setTimeout(r, 30));
  const ticket = await phone.pair(url, passkey, 'iPhone');
  assert.ok(ticket.tid && phone.cookie);
  assert.equal((await req('/app/')).status, 200);
  const st = await (await req('/api/status')).json();
  assert.deepEqual(st, { ok: true, online: true, orbitOnline: true, version: '0.1.0', paired: true, unlocked: true });

  assert.equal((await req('/api/orbit/action', { method: 'POST', body: { action: 'shell.exec' } })).status, 400);
  assert.equal((await req('/api/orbit/action', { method: 'POST', body: { action: 'state.get' }, headers: { origin: 'https://evil.example' } })).status, 403);
  const act = await req('/api/orbit/action', { method: 'POST', body: { action: 'sound.volume.set', params: { value: 12 } } });
  assert.equal(act.status, 200);
  assert.deepEqual((await act.json()).result, { echoed: 'sound.volume.set', params: { value: 12 } });

  const ac = new AbortController();
  const sse = await fetch(`${base}/api/orbit/events`, { headers: { cookie: phone.cookie }, signal: ac.signal });
  assert.equal(sse.status, 200); assert.match(sse.headers.get('content-type'), /text\/event-stream/);
  const reader = sse.body.getReader(), dec = new TextDecoder();
  assert.match(dec.decode((await reader.read()).value), /^data: \{.*"online":true/);
  orbitWs.send(JSON.stringify({ type: 'state', state: { pushed: 99 } }));
  assert.match(dec.decode((await reader.read()).value), /"pushed":99/);
  ac.abort();
});

test('unified 12h idle lock & explicit /api/lock block Orbit; Passkey unlocks even if RemoteTerm is offline', async () => {
  // Explicit lock blocks Orbit API immediately while keeping /app/ shell loadable for unlock overlay
  assert.equal((await req('/api/lock', { method: 'POST', body: {} })).status, 200);
  assert.equal((await req('/app/')).status, 200);
  assert.equal((await (await req('/api/status')).json()).unlocked, false);
  const lockedRes = await req('/api/orbit/state');
  assert.equal(lockedRes.status, 401);
  assert.equal((await lockedRes.json()).error, 'locked');
  assert.equal((await req('/api/orbit/action', { method: 'POST', body: { action: 'state.get' } })).status, 401);

  // Disconnect RemoteTerm, then unlock via Passkey: Orbit still unlocks!
  termWs.close();
  await waitFor(async () => (await (await req('/api/status')).json()).online === false);
  const unlocked = await phone.login(passkey);
  assert.equal(unlocked.ticket, null);
  assert.equal(unlocked.agentError, 'agent-offline');
  assert.equal((await (await req('/api/status')).json()).unlocked, true);
  assert.equal((await req('/api/orbit/state')).status, 200);

  // Advance clock > 12 hours idle -> Orbit auto-locks
  nowMs += 12 * 3600_000 + 1000;
  const idleLocked = await req('/api/orbit/state');
  assert.equal(idleLocked.status, 401);
  assert.equal((await idleLocked.json()).error, 'locked');

  // Logout destroys session completely
  assert.equal((await req('/api/logout', { method: 'POST', body: {} })).status, 200);
  assert.equal((await req('/api/status')).status, 401);
  assert.equal((await req('/app/')).status, 302);
});
