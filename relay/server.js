// mac-remote (Orbit) relay: zero-Express HTTP/SSE + WebSocket bridge behind password + TOTP.
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { ACTION_NAMES } from '../shared/actions.js';
import {
  RateLimit, SessionStore, Throttle, bindLifecycle, clientIp, cookieValue, createAudit, createHttpServer,
  loadStaticDir, readJsonBody, redirect, rejectUpgrade, sendJson, sendText, setCookieHeader, verifyAgentToken,
} from '../shared/relay-core.js';
import { base32Decode, checkTotp, verifyPassword } from './auth.js';

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url));
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const READ_ONLY = new Set(['state.get', 'apps.installed', 'apps.icon']);
const ACTION_SET = new Set(ACTION_NAMES);
const SESSION_MAX_AGE_S = 7 * 24 * 3600;
const SEC_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

export function configFromEnv(env = process.env) {
  const missing = ['PASSWORD_HASH', 'TOTP_SECRET', 'AGENT_TOKEN_SHA256'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing ${missing.join(', ')} (generate them with relay/setup.js)`);
  if (!env.PASSWORD_HASH.startsWith('scrypt:')) throw new Error('PASSWORD_HASH must come from relay/setup.js');
  if (base32Decode(env.TOTP_SECRET).length < 10) throw new Error('TOTP_SECRET is too short');
  if (!/^[0-9a-f]{64}$/i.test(env.AGENT_TOKEN_SHA256)) throw new Error('AGENT_TOKEN_SHA256 must be 64 hex characters');
  const port = Number(env.PORT || 3030);
  return {
    port, host: env.HOST || '127.0.0.1', publicOrigin: (env.PUBLIC_ORIGIN || `http://127.0.0.1:${port}`).replace(/\/$/, ''),
    passwordHash: env.PASSWORD_HASH, totpSecret: env.TOTP_SECRET, agentTokenSha256: env.AGENT_TOKEN_SHA256.toLowerCase(),
    dataDir: env.RELAY_DATA_DIR || fileURLToPath(new URL('./data/', import.meta.url)),
  };
}

export function createRelay(config) {
  const secure = config.publicOrigin.startsWith('https://'), cookieName = secure ? '__Host-sid' : 'sid';
  const sessions = new SessionStore(), throttle = new Throttle(), actionLimit = new RateLimit({ burst: 40, perMinute: 180 });
  const audit = createAudit(join(config.dataDir, 'audit.jsonl')), agentDigest = Buffer.from(config.agentTokenSha256, 'hex');
  const pubStatic = loadStaticDir(join(WEB_ROOT, 'public'), { cacheControl: 'public, max-age=3600' });
  const appStatic = loadStaticDir(join(WEB_ROOT, 'app'), { cacheControl: 'no-cache' });

  let lastTotpCounter = -1, agent = null, state = null, stateAt = 0, lastSeen = 0, reportedViewers = -1;
  let installed = { at: 0, apps: null };
  const pending = new Map(), pollViewers = new Map(), sseClients = new Set(), icons = new Map();

  const statePayload = () => ({ ok: true, online: Boolean(agent), lastSeen, stateAt, state });
  const broadcastSse = () => {
    if (!sseClients.size) return;
    const frame = `data: ${JSON.stringify(statePayload())}\n\n`;
    for (const c of sseClients) { try { c.res.write(frame); } catch { sseClients.delete(c); } }
  };
  const rememberState = (next) => { if (next && typeof next === 'object') { state = next; stateAt = Date.now(); broadcastSse(); } };
  const syncViewers = () => {
    const now = Date.now();
    for (const [k, at] of pollViewers) if (now - at > 8_000) pollViewers.delete(k);
    const active = new Set(pollViewers.keys());
    for (const c of sseClients) active.add(c.sessionKey);
    if (agent && active.size !== reportedViewers) { agent.ws.send(JSON.stringify({ type: 'viewers', count: active.size })); reportedViewers = active.size; }
  };
  const rpc = (action, params, { confirmed = false, meta } = {}) => new Promise((resolve) => {
    if (!agent) return resolve({ ok: false, error: 'agent-offline' });
    const id = randomUUID();
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: 'agent-timeout' }); }, 20_000);
    pending.set(id, { resolve, timer });
    agent.ws.send(JSON.stringify({ type: 'rpc', id, action, params, confirmed, meta }));
  });
  const sessionOf = (req) => sessions.touch(cookieValue(req.headers, cookieName));
  const sameOrigin = (req) => (req.headers.origin ? req.headers.origin === config.publicOrigin : req.headers['sec-fetch-site'] === 'same-origin');

  const server = createHttpServer(async (req, res) => {
    for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v);
    const { pathname } = new URL(req.url, 'http://relay'), ip = clientIp(req), m = req.method;

    if ((m === 'GET' || m === 'HEAD') && pathname === '/robots.txt') return sendText(res, 200, 'User-agent: *\nDisallow: /\n');
    if ((m === 'GET' || m === 'HEAD') && pathname === '/') { res.setHeader('Cache-Control', 'no-store'); return sessionOf(req) ? redirect(res, '/app/') : pubStatic.serve(req, res, '/login.html', 'no-store'); }

    if (m === 'POST' && pathname === '/auth/login') {
      res.setHeader('Cache-Control', 'no-store');
      if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'bad-origin' });
      const gate = throttle.check(ip);
      if (!gate.allowed) {
        const s = Math.ceil(gate.retryAfterMs / 1000);
        return sendJson(res, 429, { ok: false, error: 'too-many-attempts', retryAfterSec: s }, { 'Retry-After': String(s) });
      }
      const { password, code } = await readJsonBody(req, 2048);
      const pwOk = typeof password === 'string' && password.length <= 256 && await verifyPassword(password, config.passwordHash);
      const counter = pwOk ? checkTotp(config.totpSecret, String(code ?? ''), { lastCounter: lastTotpCounter }) : null;
      if (counter === null) { throttle.fail(ip); audit({ event: 'login-failed', ip }); return sendJson(res, 401, { ok: false, error: 'invalid-credentials' }); }
      lastTotpCounter = counter; throttle.succeed(ip);
      const sid = sessions.create({ ip, ua: req.headers['user-agent'] });
      audit({ event: 'login', ip });
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': setCookieHeader(cookieName, sid, SESSION_MAX_AGE_S, secure) });
    }

    if (m === 'POST' && pathname === '/auth/logout') {
      res.setHeader('Cache-Control', 'no-store');
      if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'bad-origin' });
      const id = cookieValue(req.headers, cookieName);
      if (id) {
        const key = sessions.destroy(id);
        for (const c of sseClients) if (c.sessionKey === key) { c.res.end(); sseClients.delete(c); }
        syncViewers();
      }
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': setCookieHeader(cookieName, '', 0, secure) });
    }

    if ((m === 'GET' || m === 'HEAD') && (pathname === '/app' || pathname.startsWith('/app/'))) {
      if (!sessionOf(req)) return redirect(res, '/');
      if (pathname === '/app') return redirect(res, '/app/');
      return appStatic.serve(req, res, pathname === '/app/' ? '/index.html' : pathname.slice(4)) || sendText(res, 404, 'Not found');
    }

    if (pathname.startsWith('/api/')) {
      const found = sessionOf(req);
      if (!found) return sendJson(res, 401, { ok: false, error: 'unauthenticated' });
      if (m === 'GET' && pathname === '/api/state') {
        res.setHeader('Cache-Control', 'no-store'); pollViewers.set(found.key, Date.now()); syncViewers();
        return sendJson(res, 200, statePayload());
      }
      if (m === 'GET' && pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        const client = { res, sessionKey: found.key };
        sseClients.add(client); res.write(`data: ${JSON.stringify(statePayload())}\n\n`); syncViewers();
        req.on('close', () => { sseClients.delete(client); syncViewers(); });
        return;
      }
      if (m === 'POST' && pathname === '/api/action') {
        res.setHeader('Cache-Control', 'no-store');
        if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'bad-origin' });
        if (!actionLimit.take(found.key)) return sendJson(res, 429, { ok: false, error: 'slow-down' });
        const { action, params = {}, confirmed = false } = await readJsonBody(req, 16_384);
        if (!ACTION_SET.has(action)) return sendJson(res, 400, { ok: false, error: 'unknown-action' });
        const reply = await rpc(action, params, { confirmed: confirmed === true, meta: { ip } });
        if (!READ_ONLY.has(action)) audit({ event: 'action', action, params, ok: reply.ok, error: reply.error, ip });
        return sendJson(res, reply.ok ? 200 : { 'agent-offline': 503, 'agent-timeout': 504 }[reply.error] ?? 400, reply);
      }
      if (m === 'GET' && pathname === '/api/installed') {
        res.setHeader('Cache-Control', 'no-store');
        if (!installed.apps || Date.now() - installed.at > 10 * 60_000) {
          const reply = await rpc('apps.installed', {});
          if (!reply.ok) return sendJson(res, reply.error === 'agent-offline' ? 503 : 502, reply);
          installed = { at: Date.now(), apps: reply.result };
        }
        return sendJson(res, 200, { ok: true, apps: installed.apps });
      }
      if (m === 'GET' && pathname.startsWith('/api/icon/')) {
        const bundleId = decodeURIComponent(pathname.slice(10));
        if (!BUNDLE_ID.test(bundleId)) return sendText(res, 400, 'Bad request');
        let icon = icons.get(bundleId);
        if (!icon) {
          const reply = await rpc('apps.icon', { bundleId });
          if (!reply.ok) return sendText(res, reply.error === 'agent-offline' ? 503 : 404, '');
          const png = Buffer.from(String(reply.result?.png ?? ''), 'base64');
          if (!png.length || png.length > 2_000_000) return sendText(res, 502, '');
          icon = { png, etag: `"${createHash('sha1').update(png).digest('hex').slice(0, 20)}"` };
          if (icons.size >= 400) icons.clear();
          icons.set(bundleId, icon);
        }
        res.setHeader('Cache-Control', 'private, max-age=604800'); res.setHeader('ETag', icon.etag);
        if (req.headers['if-none-match'] === icon.etag) { res.writeHead(304); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': icon.png.length });
        return res.end(icon.png);
      }
      return sendText(res, 404, 'Not found');
    }

    if ((m === 'GET' || m === 'HEAD') && pubStatic.serve(req, res, pathname)) return;
    sendText(res, 404, 'Not found');
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 << 20, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://relay').pathname !== '/agent') return rejectUpgrade(socket, '404 Not Found');
    if (!verifyAgentToken(req.headers.authorization, agentDigest)) { audit({ event: 'agent-rejected', ip: socket.remoteAddress }); return rejectUpgrade(socket, '401 Unauthorized'); }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  wss.on('connection', (ws) => {
    if (agent) agent.ws.close(4000, 'replaced');
    const link = { ws, alive: true, version: '' };
    agent = link; lastSeen = Date.now(); reportedViewers = -1;
    syncViewers(); broadcastSse(); audit({ event: 'agent-connected' });
    ws.on('pong', () => { link.alive = true; lastSeen = Date.now(); });
    ws.on('message', (data) => {
      lastSeen = Date.now();
      let msg; try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'hello') link.version = String(msg.version ?? '');
      else if (msg.type === 'state') rememberState(msg.state);
      else if (msg.type === 'result' && pending.has(msg.id)) {
        const { resolve, timer } = pending.get(msg.id);
        pending.delete(msg.id); clearTimeout(timer); rememberState(msg.state);
        const { type: _t, id: _i, ...body } = msg;
        resolve(body);
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (agent !== link) return;
      agent = null;
      for (const { resolve, timer } of pending.values()) { clearTimeout(timer); resolve({ ok: false, error: 'agent-offline' }); }
      pending.clear(); broadcastSse(); audit({ event: 'agent-disconnected' });
    });
  });

  const timers = [
    setInterval(syncViewers, 2_000),
    setInterval(() => {
      if (agent) { if (!agent.alive) agent.ws.terminate(); else { agent.alive = false; agent.ws.ping(); } }
      for (const c of sseClients) { try { c.res.write(': ping\n\n'); } catch { sseClients.delete(c); } }
      sessions.sweep();
    }, 25_000),
  ];
  for (const t of timers) t.unref();

  return bindLifecycle(server, config, async () => {
    for (const t of timers) clearInterval(t);
    for (const c of sseClients) c.res.end();
    sseClients.clear();
    for (const c of wss.clients) c.terminate();
    await audit.flush();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = configFromEnv(), relay = createRelay(config), port = await relay.listen();
  console.log(`relay listening on ${config.host}:${port} (public origin ${config.publicOrigin})`);
  const stop = () => relay.close().finally(() => process.exit(0));
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
