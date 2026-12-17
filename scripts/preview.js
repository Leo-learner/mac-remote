// Local UI preview server (http://127.0.0.1:3099/app/): previews unified Harbor + Orbit UI with real Mac state.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateParams } from '../shared/actions.js';
import { createHttpServer, loadStaticDir, readJsonBody, redirect, sendJson, sendText } from '../shared/relay-core.js';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const SHARED = fileURLToPath(new URL('../remote-term/shared/', import.meta.url));
const BIN = process.env.MAC_REMOTE_BIN || join(homedir(), 'Applications/MacRemote.app/Contents/MacOS/MacRemote');
const cli = (args) => new Promise((res, rej) => execFile(BIN, ['--cli', ...args], { maxBuffer: 8 << 20 }, (e, out) => (e ? rej(e) : res(JSON.parse(out)))));

let state = existsSync(BIN) ? await cli(['state.get']).catch(() => null) : null;
state ??= { ts: Date.now(), host: { name: 'Mac Preview' }, capabilities: { bluetooth: true, systemProxy: true, openclaw: false, brightness: true, nightShift: true, stageManager: true, mediaKeys: true }, network: { wifi: { device: 'en0', on: true, isUplink: true }, bluetooth: { on: true }, proxy: { on: false } }, display: { dark: true, nightShift: { enabled: false }, stageManager: false, screens: [{ id: 'builtin:1', name: 'Display', brightness: 70, kind: 'builtin' }] }, services: { openclaw: null }, sound: { volume: 40, muted: false, outputs: [{ id: 'out', name: 'Speakers', transport: 'builtin', current: true }] }, apps: [], battery: { percent: 85, onAC: true } };

const pub = loadStaticDir(join(WEB, 'public')), app = loadStaticDir(join(WEB, 'app'), { cacheControl: 'no-cache' }), shared = loadStaticDir(SHARED);
const server = createHttpServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname === '/') return redirect(res, '/app/');
  if (pathname === '/api/status') return sendJson(res, 200, { ok: true, online: false, orbitOnline: true, version: '0.1.0', paired: true, unlocked: true });
  if (pathname === '/api/orbit/state') return sendJson(res, 200, { ok: true, online: true, lastSeen: Date.now(), stateAt: Date.now(), state });
  if (pathname === '/api/orbit/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write(`data: ${JSON.stringify({ ok: true, online: true, lastSeen: Date.now(), stateAt: Date.now(), state })}\n\n`);
    return;
  }
  if (pathname === '/api/orbit/installed') return sendJson(res, 200, { ok: true, apps: existsSync(BIN) ? await cli(['apps.installed']).catch(() => []) : [] });
  if (pathname.startsWith('/api/orbit/icon/') && existsSync(BIN)) {
    const r = await cli(['apps.icon', JSON.stringify({ bundleId: decodeURIComponent(pathname.slice(16)) })]).catch(() => null);
    if (r?.png) { const buf = Buffer.from(r.png, 'base64'); res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length }); return res.end(buf); }
    return sendText(res, 404, '');
  }
  if (req.method === 'POST' && pathname === '/api/orbit/action') {
    const { action, params = {} } = await readJsonBody(req);
    const v = validateParams(action, params);
    if (!v.ok) return sendJson(res, 400, { ok: false, error: 'bad-params', message: v.error });
    if (action === 'sound.volume.set') state.sound.volume = params.value;
    if (action === 'sound.mute.set') state.sound.muted = params.on;
    if (action === 'display.dark.set') state.display.dark = params.on;
    if (action === 'display.nightShift.set' && state.display.nightShift) state.display.nightShift.enabled = params.on;
    if (action === 'display.stageManager.set') state.display.stageManager = params.on;
    if (action === 'bluetooth.set' && state.network.bluetooth) state.network.bluetooth.on = params.on;
    if (action === 'proxy.set' && state.network.proxy) state.network.proxy.on = params.on;
    return sendJson(res, 200, { ok: true, result: params, state });
  }
  if (pathname.startsWith('/shared/') && shared.serve(req, res, pathname.slice(7))) return;
  if (pathname.startsWith('/app/') && app.serve(req, res, pathname === '/app/' ? '/index.html' : pathname.slice(4))) return;
  if (pub.serve(req, res, pathname)) return;
  sendText(res, 404, 'Not found');
});
server.listen(Number(process.env.PORT || 3099), '127.0.0.1', () => console.log(`preview: http://127.0.0.1:${process.env.PORT || 3099}/app/`));
