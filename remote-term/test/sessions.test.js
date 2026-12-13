import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import headless from '../agent/node_modules/@xterm/headless/lib-headless/xterm-headless.js';
import { LIMITS, SessionError, SessionManager } from '../agent/sessions.js';
import { waitFor } from './helpers/phone.js';

const { Terminal } = headless, dec = new TextDecoder(), managers = [];
after(() => { for (const m of managers) m.dispose(); });

async function makeManager(opts = {}) {
  const home = await mkdtemp(join(tmpdir(), 'rt-home-'));
  await writeFile(join(home, '.zshrc'), "PS1='%# '\nunsetopt PROMPT_SP\n");
  const manager = new SessionManager({ shell: '/bin/zsh', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, USER: 'tester', LANG: 'en_US.UTF-8', REMOTE_TERM_SECRET: 'x', MAC_REMOTE_CONFIG: 'y' }, ...opts });
  managers.push(manager);
  return { manager, home };
}

function recorder() {
  const rec = { events: [], text: '', bytes: 0 };
  rec.sink = {
    snapshot(b, size) { const t = dec.decode(b); rec.events.push({ kind: 'snapshot', size, text: t }); rec.text = t; rec.bytes += b.length; },
    output(b) { const t = dec.decode(b); rec.events.push({ kind: 'output', text: t }); rec.text += t; rec.bytes += b.length; },
  };
  return rec;
}
const ready = (s) => waitFor(() => s.promptMarker, { what: 'prompt' });

test('shell integration, clean env, preview, bells and OSC 9/777 notifications', async () => {
  const { manager, home } = await makeManager(), ends = [], bells = [], notes = [];
  manager.on('command-end', (_s, d) => ends.push(d));
  manager.on('bell', (s) => bells.push(s.id));
  manager.on('notify', (_s, d) => notes.push(d));
  const s = await manager.create({ cols: 80, rows: 24 }); await ready(s);
  const rec = recorder(); s.attach(rec.sink);
  s.write('print -r -- "Z=${ZDOTDIR-unset} R=${RT_USER_ZDOTDIR-unset} S=${REMOTE_TERM_SECRET-unset} M=${MAC_REMOTE_CONFIG-unset} H=$HISTFILE T=$TERM_PROGRAM C=$COLORTERM"\r');
  const line = await waitFor(() => /Z=\S+ R=\S+ S=\S+ M=\S+ H=\S+ T=\S+ C=\S+/.exec(rec.text.replace(/print -r[^\n]*/, ''))?.[0], { what: 'env' });
  assert.equal(line, `Z=unset R=unset S=unset M=unset H=${home}/.zsh_history T=remote-term C=truecolor`);
  s.write('cd /usr/bin && (exit 3)\r');
  await waitFor(() => ends.length >= 2, { what: 'cmd end' });
  assert.equal(ends.at(-1).exitCode, 3); assert.equal(ends.at(-1).text, 'cd /usr/bin && (exit 3)');
  await waitFor(() => s.cwd === '/usr/bin', { what: 'osc7' });
  s.write("echo preview-line; printf '\\a\\e]9;4;1;50\\a\\e]9;hello nine\\a\\e]777;notify;Title;Body;semi\\a'\r");
  await waitFor(() => bells.length === 1 && notes.length === 2, { what: 'notes' });
  assert.deepEqual(notes, [{ title: '', body: 'hello nine' }, { title: 'Title', body: 'Body;semi' }]);
  await waitFor(() => s.summary().preview === 'preview-line', { what: 'preview' });
});

test('snapshot + live output matches Mac mid-stream, and resize/exit/hangup work', async () => {
  const { manager } = await makeManager(); let ends = 0; const exits = [];
  manager.on('command-end', () => { ends += 1; }); manager.on('exit', (_s, d) => exits.push(d));
  const s = await manager.create({ cols: 50, rows: 12 }); await ready(s);
  s.write('for i in {1..4000}; do print "line $i \\e[3${i: -1}mcolour\\e[0m"; done; print done\r');
  await waitFor(() => s.lastOutputAt > s.createdAt + 50 && s.term.buffer.active.length > 300, { what: 'stream' });
  const rec = recorder(); s.attach(rec.sink, { lines: 3000 });
  await waitFor(() => ends === 1, { what: 'loop', timeout: 20_000 });
  await new Promise((r) => s.term.write('', r));
  const phone = new Terminal({ cols: 50, rows: 12, scrollback: 5000, allowProposedApi: true });
  for (const ev of rec.events) { if (ev.kind === 'snapshot') phone.reset(); await new Promise((r) => phone.write(ev.text, r)); }
  const dump = (t) => { const b = t.buffer.active, o = []; for (let y = Math.max(0, b.length - 400); y < b.length; y++) o.push(b.getLine(y).translateToString(true)); return o.join('\n'); };
  assert.equal(dump(phone), dump(s.term)); assert.match(dump(phone), /line 4000/);

  assert.equal(s.resize(101, 33), true); assert.equal(s.resize(101, 33), false);
  s.write('stty size\r'); await waitFor(() => /33 101/.test(rec.text), { what: 'stty' });
  s.write('exit 7\r'); await waitFor(() => exits.length === 1, { what: 'exit' });
  assert.equal(exits[0].code, 7); assert.equal(s.write('echo nope\r'), false);

  const s2 = await manager.create(); await ready(s2); const { pid } = s2;
  s2.write('sleep 30\r'); await waitFor(() => s2.command, { what: 'sleep' });
  assert.equal(manager.remove(s2.id), true);
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, { what: 'hangup' });
});

test('flow control stalls & resyncs, session limits enforce cap, and wide attach gets more history', async () => {
  const { manager, home } = await makeManager({ maxSessions: 2 });
  const s = await manager.create({ cols: 50, rows: 12, cwd: '/definitely/not/here' }); assert.equal(s.cwd, home);
  await ready(s);
  const rec = recorder(), sub = s.attach(rec.sink);
  await waitFor(() => sub.state === 'live', { what: 'live' }); sub.ack(sub.sent);
  s.write('head -c 3000000 /dev/zero | tr "\\0" "x"; echo; echo finished\r');
  await waitFor(() => sub.state === 'stalled', { what: 'stall', timeout: 20_000 });
  assert.ok(sub.sent - sub.acked <= LIMITS.flowHigh);
  const before = rec.events.filter((e) => e.kind === 'snapshot').length;
  await waitFor(() => /finished/.test(s.preview()) || /finished/.test(s.term.buffer.active.getLine(s.term.buffer.active.baseY + s.term.buffer.active.cursorY - 1)?.translateToString(true) ?? ''), { what: 'finished', timeout: 20_000 });
  sub.ack(sub.sent);
  await waitFor(() => rec.events.filter((e) => e.kind === 'snapshot').length === before + 1 && sub.state === 'live', { what: 'resync' });
  assert.match(rec.events.findLast((e) => e.kind === 'snapshot').text, /finished/);
  sub.close();

  const res = await Promise.allSettled([manager.create({ cwd: '/usr' }), manager.create()]);
  assert.deepEqual(res.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.ok(res[1].reason instanceof SessionError && res[1].reason.code === 'too-many-sessions');

  let ends = 0; manager.on('command-end', () => { ends += 1; });
  const s2 = res[0].value; s2.resize(50, 12); await ready(s2);
  s2.write(`for i in {1..3000}; do print "L$i ${'x'.repeat(80)}"; done\r`);
  await waitFor(() => ends >= 1, { what: 'wrap output', timeout: 20_000 });
  const countLines = async () => {
    const r = recorder(), sb = s2.attach(r.sink, { lines: 2000 });
    await waitFor(() => r.events.length > 0, { what: 'snap' }); sb.close();
    return new Set([...r.events[0].text.matchAll(/L(\d+) x/g)].map((m) => m[1])).size;
  };
  const narrow = await countLines(); s2.resize(100, 12); const wide = await countLines();
  assert.ok(narrow >= 900 && wide > narrow * 1.5, `wide=${wide} narrow=${narrow}`);
});
