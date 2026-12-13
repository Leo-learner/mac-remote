// Smoke test against a deployed remote-term relay using a software passkey.
import { SoftPasskey } from '../test/helpers/authenticator.js';
import { FakePhone, waitFor } from '../test/helpers/phone.js';

const [origin, pairingUrl] = process.argv.slice(2);
if (!origin || !pairingUrl) { console.error('usage: node scripts/smoke-production.js <origin> <pairing link>'); process.exit(1); }
const step = (name, t) => console.log(`ok  ${name}${t ? ` (${Date.now() - t} ms)` : ''}`);
const phone = new FakePhone({ base: origin, origin }), passkey = new SoftPasskey({ rpId: new URL(origin).hostname, origin });
let conn;

try {
  let t = Date.now();
  const ticket = await phone.pair(pairingUrl, passkey, 'smoke test');
  step('pair verified by Mac & sealed ticket', t);
  t = Date.now(); conn = phone.connect(ticket); await conn.opened;
  const ready = await conn.ready();
  step(`E2E channel ready, agent ${ready.agent.version} on ${ready.agent.host}`, t);

  const pings = [];
  for (let i = 0; i < 5; i += 1) { const s = Date.now(); await conn.send({ t: 'ping', ts: s, n: i }); await conn.reply((m) => m.t === 'pong' && m.ts === s, 'pong'); pings.push(Date.now() - s); }
  step(`round trips phone → Mac → phone: ${pings.join(', ')} ms`);

  t = Date.now();
  await conn.send({ t: 'create', ref: 'c', cols: 60, rows: 20 });
  const { id } = await conn.reply((m) => m.t === 'created' && m.ref === 'c', 'created');
  await conn.send({ t: 'attach', ref: 'a', ch: 1, id, cols: 60, rows: 20 });
  await conn.reply((m) => m.t === 'screen' && m.ch === 1, 'screen');
  step('session created and attached', t);

  t = Date.now();
  await waitFor(() => conn.controls.some((m) => m.t === 'sessions' && m.items.some((x) => x.id === id && x.cwd)), { what: 'shell prompt', timeout: 20_000 });
  await conn.input(1, 'echo smoke-$((6*7))\r');
  await waitFor(() => /smoke-42\r\n/.test(conn.screens.get(1) ?? ''), { what: 'command output', timeout: 20_000 });
  step('command ran in login shell', t);

  const wire = Buffer.concat(conn.raw.map((f) => Buffer.from(f)));
  if (wire.includes(Buffer.from('smoke-42')) || wire.includes(Buffer.from('echo smoke'))) throw new Error('plaintext on the wire');
  step(`${conn.raw.length} encrypted frames, zero plaintext`);

  await conn.send({ t: 'close', ref: 'x', id }); await conn.reply((m) => m.t === 'closed' && m.ref === 'x', 'closed');
  await conn.send({ t: 'device-remove', id: passkey.id });
  await waitFor(() => conn.closed, { what: 'link dropped' });
  step(`test passkey removed, closed with ${conn.closed.code}`);

  const retry = await phone.login(passkey).then(() => 'logged in', (e) => `refused (${e.reply?.status})`);
  if (retry === 'logged in') throw new Error('removed passkey still logged in');
  step(`removed passkey refused: ${retry}`);
} finally { conn?.close(); await phone.post('/api/logout', {}).catch(() => {}); }
