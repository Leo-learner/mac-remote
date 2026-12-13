// remote-term agent: persistent PTY sessions served E2E-encrypted through the relay.
import { accessSync, constants } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { loadConfig, paths } from './config.js';
import { Link } from './link.js';
import { Notifier, sessionLabel } from './notify.js';
import { PasskeyAuthority } from './passkeys.js';
import { startRelayClient } from './relay-client.js';
import { SessionManager } from './sessions.js';
import { TicketStore } from './tickets.js';

const VERSION = '0.1.0';
const { values: flags } = parseArgs({ options: { pair: { type: 'boolean', default: false } } });
const report = (event, details = {}) => process.stdout.write(`${JSON.stringify({ event, ...details, ts: Date.now() })}\n`);
const config = await loadConfig();
const links = new Map();
let client = null;

const tickets = await new TicketStore({ file: paths.tickets }).load();
const authority = await new PasskeyAuthority({
  file: paths.credentials, rpId: config.rpId, origin: config.origin, tickets,
  onChange: () => client?.sendJson({ type: 'credentials', list: authority.publicCredentials(), pairing: authority.pairingState() }),
}).load();
const notifier = await new Notifier({
  file: paths.push, subject: config.origin, proxy: config.pushProxy, log: report,
  isFocused: (id) => [...links.values()].some((l) => l.isFocused(id)),
}).load();
const sessions = new SessionManager({ integrationDir: /^[\x20-\x7e]+$/.test(paths.zsh) ? paths.zsh : undefined, log: report });
const info = () => ({ version: VERSION, host: hostname().replace(/\.local$/, ''), user: userInfo().username });
const hasFDA = () => { try { accessSync('/Library/Application Support/com.apple.TCC/TCC.db', constants.R_OK); return true; } catch { return false; } };

let reportedSessions = 0;
sessions.on('list', (items) => {
  for (const l of links.values()) if (l.state === 'open') l.control({ t: 'sessions', items });
  if (items.length !== reportedSessions) { reportedSessions = items.length; report('sessions', { count: items.length }); }
});
sessions.on('removed', (s) => { for (const l of links.values()) l.sessionRemoved(s.id); });
sessions.on('command-end', (s, f) => notifier.notify({ kind: 'command', sessionId: s.id, label: sessionLabel(s), command: f.text, exitCode: f.exitCode, durationMs: f.durationMs }));
sessions.on('bell', (s) => notifier.notify({ kind: 'bell', sessionId: s.id, label: sessionLabel(s) }));
sessions.on('notify', (s, { title, body }) => notifier.notify({ kind: 'program', sessionId: s.id, label: sessionLabel(s), process: s.foreground(), title, body }));

function openLink(id) {
  links.get(id)?.close();
  const link = new Link({
    id, send: (b) => client.sendFrame(id, b),
    drop: (reason) => { if (links.get(id) === link) links.delete(id); client.sendJson({ type: 'drop', link: id, reason }); report('links', { count: links.size }); },
    tickets, sessions, authority, notifier, info, log: report,
  });
  links.set(id, link); report('links', { count: links.size });
}

function closeLink(id) { links.get(id)?.close(); links.delete(id); report('links', { count: links.size }); }

const RPC = {
  'pair-start': (p) => authority.pairStart(p), 'pair-finish': (p) => authority.pairFinish(p),
  'login-start': (p) => authority.loginStart(p), 'login-finish': (p) => authority.loginFinish(p),
};
async function answerRpc({ rid, method, params }) {
  if (typeof rid !== 'string') return;
  if (!Object.hasOwn(RPC, method)) return client.sendJson({ type: 'rpc-result', rid, ok: false, error: 'unknown-method' });
  try {
    client.sendJson({ type: 'rpc-result', rid, ok: true, result: await RPC[method](params ?? {}) });
    report('auth', { method, ok: true });
  } catch (e) {
    client.sendJson({ type: 'rpc-result', rid, ok: false, error: e.code ?? 'internal' });
    report('auth', { method, ok: false, error: e.code ?? 'internal', ...(e.code ? {} : { message: e.message }) });
  }
}

client = startRelayClient({
  url: config.relayUrl, token: config.deviceToken,
  hello: () => ({ type: 'hello', version: VERSION, credentials: authority.publicCredentials(), pairing: authority.pairingState() }),
  onStatus(status, details) {
    report('status', { status, ...details });
    if (status === 'disconnected') for (const id of [...links.keys()]) closeLink(id);
  },
  onMessage(m) {
    if (m.type === 'link-open' && Number.isInteger(m.link)) openLink(m.link);
    else if (m.type === 'link-close' && Number.isInteger(m.link)) closeLink(m.link);
    else if (m.type === 'rpc') answerRpc(m);
  },
  onFrame: (id, payload) => links.get(id)?.receive(payload),
});

async function openPairing() {
  const p = await authority.openPairing();
  report('pairing', { url: p.url, expiresAt: p.expiresAt });
  return p;
}

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  client.stop();
  for (const l of links.values()) l.close();
  sessions.dispose();
  await Promise.allSettled([tickets.flush(), authority.flush(), notifier.flush()]);
  process.exit(0);
}
process.on('SIGTERM', stop); process.on('SIGINT', stop); process.stdout.on('error', stop);

if (process.env.REMOTE_TERM_PARENT_PIPE === '1') {
  const cmds = {
    pair: async () => { const { url, expiresAt } = await openPairing(); return { url, expiresAt }; },
    status: () => ({
      sessions: sessions.sessions.size, links: [...links.values()].filter((l) => l.state === 'open').length,
      devices: authority.credentials.length, pairing: authority.pairingState(), fullDiskAccess: hasFDA(),
    }),
  };
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      let req; try { req = JSON.parse(line); } catch { continue; }
      try {
        if (!Object.hasOwn(cmds, req.cmd)) throw Object.assign(new Error('unknown-command'), { code: 'unknown-command' });
        report('reply', { id: req.id, ok: true, ...(await cmds[req.cmd]()) });
      } catch (e) { report('reply', { id: req.id, ok: false, error: e.code ?? 'internal' }); }
    }
    if (buf.length > 4096) buf = '';
  });
  process.stdin.on('end', stop); process.stdin.on('error', stop); process.stdin.resume();
}

report('started', { version: VERSION, relay: new URL(config.relayUrl).host, origin: config.origin });
if (flags.pair) {
  const { url, expiresAt } = await openPairing();
  process.stderr.write(`\nOpen or scan within 10 minutes (until ${new Date(expiresAt).toLocaleTimeString()}):\n${url}\n\n`);
}
