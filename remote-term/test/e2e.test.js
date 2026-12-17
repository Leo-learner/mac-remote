// End-to-end tests: real relay + real agent subprocess + Node phone simulator.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { toB64u } from '../shared/bytes.js';
import { createRelay } from '../../relay/server.js';
import { SoftPasskey } from './helpers/authenticator.js';
import { FakePhone, waitFor } from './helpers/phone.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let relay, port, origin, dataDir, agentHome, shellHome, agent = null, agentEvents = [], passkey, ticket, phone, cmdId = 0;

async function freePort() {
  const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port: p } = s.address(); await new Promise((r) => s.close(r)); return p;
}

function startAgent() {
  agentEvents = [];
  const child = spawn(process.execPath, ['agent/index.js'], {
    cwd: ROOT, env: { ...process.env, HOME: shellHome, REMOTE_TERM_HOME: agentHome, REMOTE_TERM_PARENT_PIPE: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    for (let nl; (nl = buf.indexOf('\n')) >= 0;) { try { agentEvents.push(JSON.parse(buf.slice(0, nl))); } catch {} buf = buf.slice(nl + 1); }
  });
  agent = child;
  return waitFor(() => agentEvents.some((e) => e.event === 'status' && e.status === 'connected'), { what: 'agent connect' });
}

async function stopAgent() { const c = agent; agent = null; const done = new Promise((r) => c.once('exit', r)); c.stdin.end(); await done; }
async function agentCmd(cmd) {
  const id = String(++cmdId); agent.stdin.write(`${JSON.stringify({ id, cmd })}\n`);
  return waitFor(() => agentEvents.find((e) => e.event === 'reply' && e.id === id), { what: `reply ${cmd}` });
}

before(async () => {
  [dataDir, agentHome, shellHome] = await Promise.all(['rt-relay-', 'rt-agent-', 'rt-shell-'].map((p) => mkdtemp(join(tmpdir(), p))));
  await writeFile(join(shellHome, '.zshrc'), "PS1='%# '\nunsetopt PROMPT_SP\n");
  const token = randomBytes(32).toString('base64url');
  port = await freePort(); origin = `http://localhost:${port}`;
  relay = await createRelay({ port, host: '127.0.0.1', publicOrigin: origin, rpId: 'localhost', dataDir, agentTokenSha256: createHash('sha256').update(token).digest('hex') });
  await relay.listen();
  await writeFile(join(agentHome, 'agent.json'), JSON.stringify({ relayUrl: `ws://127.0.0.1:${port}/agent`, deviceToken: token, origin }));
  await startAgent();
  passkey = new SoftPasskey({ rpId: 'localhost', origin });
  phone = new FakePhone({ base: `http://127.0.0.1:${port}`, origin });
});

after(async () => { if (agent) await stopAgent(); await relay?.close(); });

test('unauthenticated boundary, robots, shared whitelist, and pairing gate', async () => {
  const app = await fetch(`http://127.0.0.1:${port}/app/`, { redirect: 'manual' });
  assert.equal(app.status, 302); assert.equal(app.headers.get('location'), '/');
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`)).status, 401);
  const robots = await fetch(`http://127.0.0.1:${port}/robots.txt`);
  assert.match(await robots.text(), /Disallow: \//); assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  assert.equal((await fetch(`http://127.0.0.1:${port}/shared/package.json`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/shared/webauthn.js`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/shared/channel.js`)).status, 200);
  const stranger = new FakePhone({ base: `http://127.0.0.1:${port}`, origin });
  await assert.rejects(stranger.connect({ tid: toB64u(randomBytes(16)), k: toB64u(randomBytes(32)) }).opened, { status: 401 });
  assert.equal((await stranger.post('/api/login/options', { e: toB64u(randomBytes(65)) })).status, 409);
  await assert.rejects(stranger.pair(`${origin}/pair#${toB64u(randomBytes(32))}`, new SoftPasskey({ rpId: 'localhost', origin })), (e) => e.reply?.status === 410);
});

test('pairing stores passkey on Mac and logs phone in once', async () => {
  const reply = await agentCmd('pair');
  assert.equal(reply.ok, true);
  ticket = await phone.pair(reply.url, passkey, 'iPhone e2e');
  assert.ok(ticket.tid && phone.cookie);
  const st = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { cookie: phone.cookie } });
  assert.deepEqual(await st.json(), { ok: true, online: true, orbitOnline: false, version: '0.1.0', paired: true, unlocked: true });
  const saved = JSON.parse(await readFile(join(agentHome, 'credentials.json'), 'utf8'));
  assert.equal(saved.credentials[0].id, passkey.id);
  assert.equal((await phone.post('/api/pair/options', { pid: 'x', e: toB64u(randomBytes(65)) })).status, 410);
});

test('paired phone runs encrypted shell command; relay only sees ciphertext; passkey login mints ticket', async () => {
  const c = phone.connect(ticket); await c.opened;
  const ready = await c.ready(); assert.equal(ready.agent.version, '0.1.0'); assert.deepEqual(ready.sessions, []);
  await c.send({ t: 'create', ref: 'c1', cols: 70, rows: 20 });
  const created = await c.reply((m) => m.t === 'created' && m.ref === 'c1', 'created');
  await c.send({ t: 'attach', ref: 'a1', ch: 1, id: created.id, cols: 70, rows: 20 });
  await c.reply((m) => m.t === 'screen' && m.ch === 1, 'screen');
  await waitFor(() => /% $/.test(c.screens.get(1) ?? '') || c.controls.some((m) => m.t === 'sessions' && m.items[0]?.cwd), { what: 'prompt' });
  await c.input(1, 'echo e2e-$((6*7))\r');
  await waitFor(() => /e2e-42\r\n/.test(c.screens.get(1) ?? ''), { what: 'output' });
  const list = await c.reply((m) => m.t === 'sessions' && m.items.some((i) => i.lastCommand?.text === 'echo e2e-$((6*7))'), 'cmd done');
  assert.equal(list.items[0].lastCommand.exitCode, 0);
  const wire = Buffer.concat(c.raw.map((f) => Buffer.from(f)));
  assert.equal(wire.includes(Buffer.from('e2e-42')), false);
  c.close();

  const laptop = new FakePhone({ base: `http://127.0.0.1:${port}`, origin });
  const { ticket: fresh } = await laptop.login(passkey);
  assert.ok(fresh && fresh.tid !== ticket.tid);
  const c2 = laptop.connect(fresh); await c2.opened;
  assert.equal((await c2.ready()).sessions.length, 1);
  c2.close();
});

test('launcher sees session count changes only; security refusals, restart resume, lock & logout', async () => {
  const c = phone.connect(ticket); await c.opened; await c.ready();
  const mark = agentEvents.length;
  await c.send({ t: 'create', ref: 'c2', cols: 60, rows: 20 });
  const created = await c.reply((m) => m.t === 'created' && m.ref === 'c2', 'created');
  await c.send({ t: 'attach', ref: 'a2', ch: 2, id: created.id, cols: 60, rows: 20 });
  await c.reply((m) => m.t === 'screen' && m.ch === 2, 'screen');
  await c.input(2, 'for i in 1 2 3; do echo tick-$i; sleep 0.4; done\r');
  await waitFor(() => c.controls.some((m) => m.t === 'sessions' && m.items.some((i) => i.lastCommand?.text.startsWith('for i'))), { what: 'loop' });
  await c.send({ t: 'close', ref: 'x2', id: created.id });
  await c.reply((m) => m.t === 'closed' && m.ref === 'x2', 'closed');
  await waitFor(() => agentEvents.slice(mark).some((e) => e.event === 'sessions' && e.count === 1), { what: 'count 1' });
  assert.deepEqual(agentEvents.slice(mark).filter((e) => e.event === 'sessions').map((e) => e.count), [2, 1]);
  c.close();

  const intruder = new FakePhone({ base: `http://127.0.0.1:${port}`, origin });
  await assert.rejects(intruder.login(new SoftPasskey({ rpId: 'localhost', origin })), (e) => e.reply?.status === 401);
  await assert.rejects(intruder.login(passkey, { tamper: { flags: 0x01 } }), (e) => e.reply?.status === 401);
  await assert.rejects(phone.connect(ticket, { origin: 'https://evil.example' }).opened, { status: 403 });
  assert.equal((await phone.post('/api/login/options', { e: toB64u(randomBytes(65)) }, { origin: 'https://evil.example' })).status, 403);

  const bad = phone.connect({ tid: toB64u(randomBytes(16)), k: toB64u(randomBytes(32)) });
  await bad.opened; await waitFor(() => bad.closed, { what: 'bad close' });
  assert.deepEqual(bad.rejects, [{ t: 'reject', reason: 'unknown-ticket' }]); assert.equal(bad.closed.code, 4401);

  const r = phone.connect(ticket); await r.opened; await r.ready();
  await stopAgent();
  await waitFor(() => r.status.some((m) => m.type === 'agent' && !m.online), { what: 'offline' });
  assert.equal(r.closed, null); r.controls.length = 0;
  await startAgent();
  assert.deepEqual((await r.ready()).sessions, []);
  await r.send({ t: 'lock' }); await waitFor(() => r.closed, { what: 'lock close' });
  assert.equal(r.closed.code, 4401);
  ({ ticket } = await phone.login(passkey));

  const lo = phone.connect(ticket); await lo.opened; await lo.ready();
  assert.equal((await phone.post('/api/logout', {})).status, 200);
  await waitFor(() => lo.closed, { what: 'logout close' });
  assert.equal(lo.closed.code, 4401);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { cookie: phone.cookie } })).status, 401);
});
