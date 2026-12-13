// Idle agent process check: status reply, Full Disk Access probe, and lazy heavy-module loading.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import module from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { waitFor } from './helpers/phone.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRELOAD = new URL('./helpers/loaded-modules.js', import.meta.url).href;
const TCC_DB = '/Library/Application Support/com.apple.TCC/TCC.db';
const HEAVY = ['@simplewebauthn/server', '@xterm/headless', '@xterm/addon-serialize', '@xterm/addon-unicode11', 'node-pty', 'web-push', 'qrcode-terminal'];

async function closedPort() {
  const probe = createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  return port;
}
const readable = (p) => { try { accessSync(p, constants.R_OK); return true; } catch { return false; } };

async function startIdleAgent() {
  const home = await mkdtemp(join(tmpdir(), 'rt-idle-')), port = await closedPort(), loaded = join(home, 'loaded.json');
  await writeFile(join(home, 'agent.json'), JSON.stringify({ relayUrl: `ws://localhost:${port}/agent`, deviceToken: randomBytes(32).toString('base64url') }));
  const child = spawn(process.execPath, ['--import', PRELOAD, 'agent/index.js'], {
    cwd: ROOT, env: { ...process.env, REMOTE_TERM_HOME: home, REMOTE_TERM_PARENT_PIPE: '1', LOADED_MODULES_OUT: loaded }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const events = []; let buf = '';
  child.stdout.on('data', (c) => {
    buf += c;
    for (let nl; (nl = buf.indexOf('\n')) >= 0;) { try { events.push(JSON.parse(buf.slice(0, nl))); } catch {} buf = buf.slice(nl + 1); }
  });
  const exited = new Promise((r) => child.once('exit', r));
  return { child, events, loaded, stop: () => { child.stdin.end(); return exited; } };
}

test('an idle agent answers status with whether it has Full Disk Access, and reports no sessions', async () => {
  const agent = await startIdleAgent();
  try {
    await waitFor(() => agent.events.some((e) => e.event === 'status' && e.status === 'disconnected'), { what: 'disconnected' });
    agent.child.stdin.write(`${JSON.stringify({ id: 'status-1', cmd: 'status' })}\n`);
    const reply = await waitFor(() => agent.events.find((e) => e.event === 'reply' && e.id === 'status-1'), { what: 'status reply' });
    assert.equal(reply.ok, true); assert.equal(reply.fullDiskAccess, readable(TCC_DB));
    assert.deepEqual([reply.sessions, reply.links, reply.devices, reply.pairing], [0, 0, 0, null]);
    assert.equal(agent.events.filter((e) => e.event === 'sessions').length, 0);
  } finally { assert.equal(await agent.stop(), 0); }
});

test('starting and idling loads none of the heavy modules', { skip: typeof module.registerHooks !== 'function' && 'needs Node 22.15+' }, async () => {
  const agent = await startIdleAgent();
  try {
    await waitFor(() => agent.events.some((e) => e.event === 'started'), { what: 'started' });
    await waitFor(() => agent.events.some((e) => e.event === 'status' && e.status === 'disconnected'), { what: 'disconnected' });
    agent.child.stdin.write(`${JSON.stringify({ id: 'status-1', cmd: 'status' })}\n`);
    await waitFor(() => agent.events.find((e) => e.event === 'reply'), { what: 'status reply' });
  } finally { assert.equal(await agent.stop(), 0); }
  const urls = JSON.parse(await readFile(agent.loaded, 'utf8'));
  const pkgs = new Set(urls.flatMap((u) => /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(u)?.[1] ?? []));
  assert.ok(pkgs.has('ws')); assert.ok(urls.some((u) => u.endsWith('/agent/sessions.js')));
  assert.deepEqual(HEAVY.filter((n) => pkgs.has(n)), []);
});
