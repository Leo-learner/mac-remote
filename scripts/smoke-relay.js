// End-to-end smoke test against a running Orbit relay + agent.
import { readFile } from 'node:fs/promises';
import { totpAt } from '../relay/auth.js';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
if (!opt('--env') || !opt('--password-file')) { console.error('usage: node scripts/smoke-relay.js --env <env> --password-file <file> [--base <origin>]'); process.exit(1); }

const env = Object.fromEntries((await readFile(opt('--env'), 'utf8')).split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const base = (opt('--base') ?? env.PUBLIC_ORIGIN).replace(/\/$/, ''), password = (await readFile(opt('--password-file'), 'utf8')).trim();
let cookie = '';
const call = async (path, { method = 'GET', body } = {}) => {
  const res = await fetch(base + path, { method, redirect: 'manual', headers: { origin: base, cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = (res.headers.get('content-type') ?? '').includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, body: data };
};
const check = (label, ok, detail = '') => { console.log(`${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`); if (!ok) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let login;
for (let i = 0; i < 2; i += 1) {
  login = await call('/auth/login', { method: 'POST', body: { password, code: totpAt(env.TOTP_SECRET, Math.floor(Date.now() / 30_000)) } });
  if (login.status !== 401 || i === 1) break;
  await sleep(30_000 - (Date.now() % 30_000) + 500);
}
check('login (password + TOTP)', login.status === 200, `HTTP ${login.status}`);
cookie = login.headers.getSetCookie()[0]?.split(';')[0] ?? '';

let state;
for (let i = 0; i < 20; i += 1) { state = await call('/api/state'); if (state.body.online && state.body.state) break; await sleep(500); }
check('agent online', state.body.online === true);
const snap = state.body.state ?? {};
check('snapshot', Boolean(snap.host), `${snap.host?.name} · ${snap.apps?.length} apps · volume ${snap.sound?.volume}`);

const installed = await call('/api/installed');
check('installed apps', installed.status === 200 && installed.body.apps?.length > 0, `${installed.body.apps?.length} apps`);
const icon = await call('/api/icon/com.apple.finder');
check('icon', icon.status === 200 && icon.body.subarray(1, 4).toString() === 'PNG', `${icon.body.length} bytes`);
if (Number.isInteger(snap.sound?.volume)) {
  const v = await call('/api/action', { method: 'POST', body: { action: 'sound.volume.set', params: { value: snap.sound.volume } } });
  check('action round trip', v.status === 200 && v.body.ok === true, JSON.stringify(v.body.result));
}
const bad = await call('/api/action', { method: 'POST', body: { action: 'sound.volume.set', params: { value: 500 } } });
check('agent rejects bad params', bad.status === 400 && bad.body.error === 'bad-params', bad.body.message);
await call('/auth/logout', { method: 'POST' });
