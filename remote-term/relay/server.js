// remote-term relay: zero-Express HTTP + WebSocket bridge behind passkey login (opaque E2E ciphertext only).
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { fromB64u, toB64u } from '../shared/bytes.js';
import { SIZES, loginChallenge } from '../shared/channel.js';
import { LIMITS, linkFrame, parseLinkFrame } from '../shared/frames.js';
import { verifyAuthenticationResponse } from '../shared/webauthn.js';

const {
  RateLimit, SessionStore, Throttle, bindLifecycle, clientIp, cookieValue, createAudit, createHttpServer,
  loadStaticDir, readJsonBody, redirect, rejectUpgrade, sendJson, sendText, setCookieHeader, verifyAgentToken,
} = await import(existsSync(new URL('./relay-core.js', import.meta.url)) ? './relay-core.js' : '../../shared/relay-core.js');

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url));
const SHARED_ROOT = fileURLToPath(new URL('../shared/', import.meta.url));
const BROWSER_SHARED = new Set(['/bytes.js', '/channel.js', '/frames.js']);
const DAY = 24 * 3600_000, COOKIE_MAX_AGE_S = 90 * 24 * 3600;
const LOCK_REASONS = new Set(['unknown-ticket', 'bad-ticket-proof', 'ticket-expired', 'locked', 'device-removed']);

export function configFromEnv(env = process.env) {
  if (!/^[0-9a-f]{64}$/i.test(env.AGENT_TOKEN_SHA256 ?? '')) throw new Error('AGENT_TOKEN_SHA256 must be the 64 hex characters printed by agent/setup.js');
  const port = Number(env.PORT || 3040);
  const publicOrigin = (env.PUBLIC_ORIGIN || `http://localhost:${port}`).replace(/\/$/, '');
  const { hostname, protocol } = new URL(publicOrigin);
  if (protocol !== 'https:' && hostname !== 'localhost') throw new Error('PUBLIC_ORIGIN must be https:// (http:// only for localhost)');
  return {
    port, host: env.HOST || '127.0.0.1', publicOrigin, rpId: hostname,
    agentTokenSha256: env.AGENT_TOKEN_SHA256.toLowerCase(),
    dataDir: env.RELAY_DATA_DIR || fileURLToPath(new URL('./data/', import.meta.url)),
  };
}

export async function createRelay(config) {
  const secure = config.publicOrigin.startsWith('https://'), cookieName = secure ? '__Host-rt' : 'rt';
  const wsOrigin = config.publicOrigin.replace(/^http/, 'ws'), agentDigest = Buffer.from(config.agentTokenSha256, 'hex');
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });

  const sessions = await new SessionStore({ file: join(config.dataDir, 'sessions.json'), idleMs: 30 * DAY, absoluteMs: 90 * DAY }).load();
  const loginThrottle = new Throttle(), pairThrottle = new Throttle({ globalLimit: 20 }), startLimit = new RateLimit({ burst: 10, perMinute: 20 });
  const audit = createAudit(join(config.dataDir, 'audit.jsonl'));
  const pubStatic = loadStaticDir(join(WEB_ROOT, 'public'), { cacheControl: 'public, max-age=600', overrides: { 'sw.js': 'no-cache' } });
  const appStatic = loadStaticDir(join(WEB_ROOT, 'app'), { cacheControl: 'no-cache' });
  const sharedStatic = loadStaticDir(SHARED_ROOT, { cacheControl: 'public, max-age=600' });

  const PUBLIC_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";
  const APP_CSP = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ${wsOrigin}; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`;
  const BASE_HEADERS = {
    'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
  };

  const credFile = join(config.dataDir, 'credentials.json');
  let credentials = new Map(), pairing = null, credentialsTail = Promise.resolve(), agent = null, lastLinkId = 0;
  const rpcs = new Map(), phones = new Map(), pendingLogins = new Map();
  try { for (const c of JSON.parse(await readFile(credFile, 'utf8')).credentials ?? []) credentials.set(c.id, c); } catch {}

  function updateCredentials(list, nextPairing) {
    if (Array.isArray(list)) {
      const next = new Map();
      for (const i of list.slice(0, 50)) {
        if (typeof i?.id !== 'string' || typeof i.publicKey !== 'string') continue;
        next.set(i.id, { id: i.id, publicKey: i.publicKey, counter: Number.isSafeInteger(i.counter) ? i.counter : 0, transports: Array.isArray(i.transports) ? i.transports.filter((t) => typeof t === 'string').slice(0, 8) : [] });
      }
      credentials = next;
      const snap = JSON.stringify({ credentials: [...next.values()] });
      credentialsTail = credentialsTail.then(async () => { await writeFile(`${credFile}.tmp`, snap, { mode: 0o600 }); await rename(`${credFile}.tmp`, credFile); }).catch(() => {});
    }
    pairing = typeof nextPairing?.pid === 'string' && Number.isFinite(nextPairing.expiresAt) ? { pid: nextPairing.pid, expiresAt: nextPairing.expiresAt } : null;
  }

  const rpc = (method, params, timeoutMs = 10_000) => new Promise((resolve) => {
    if (!agent) return resolve({ ok: false, error: 'agent-offline' });
    const rid = randomBytes(12).toString('base64url');
    const timer = setTimeout(() => { rpcs.delete(rid); resolve({ ok: false, error: 'agent-timeout' }); }, timeoutMs);
    rpcs.set(rid, { resolve, timer });
    agent.ws.send(JSON.stringify({ type: 'rpc', rid, method, params }));
  });
  const sendStatus = (p) => { if (p.ws.readyState === p.ws.OPEN) p.ws.send(JSON.stringify({ type: 'agent', online: Boolean(agent) })); };
  const decode = (v, n) => { try { return fromB64u(v, n); } catch { return null; } };
  const sessionOf = (req) => sessions.touch(cookieValue(req.headers, cookieName));
  const checkThrottle = (res, t, ip) => {
    const v = t.check(ip);
    if (v.allowed) return true;
    const s = Math.ceil(v.retryAfterMs / 1000);
    sendJson(res, 429, { ok: false, error: 'too-many-attempts', retryAfterSec: s }, { 'Retry-After': String(s) });
    return false;
  };

  const server = createHttpServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://relay'), ip = clientIp(req), m = req.method;
    for (const [k, v] of Object.entries(BASE_HEADERS)) res.setHeader(k, v);
    res.setHeader('Content-Security-Policy', pathname.startsWith('/app') ? APP_CSP : PUBLIC_CSP);

    if ((m === 'GET' || m === 'HEAD') && pathname === '/robots.txt') return sendText(res, 200, 'User-agent: *\nDisallow: /\n');
    if ((m === 'GET' || m === 'HEAD') && pathname === '/') { res.setHeader('Cache-Control', 'no-store'); return sessionOf(req) ? redirect(res, '/app/') : pubStatic.serve(req, res, '/login.html', 'no-store'); }
    if ((m === 'GET' || m === 'HEAD') && pathname === '/pair') return pubStatic.serve(req, res, '/pair.html', 'no-store');
    if ((m === 'GET' || m === 'HEAD') && pathname.startsWith('/shared/')) {
      const rel = pathname.slice(7);
      return (BROWSER_SHARED.has(rel) && sharedStatic.serve(req, res, rel)) || sendText(res, 404, 'Not found');
    }
    if ((m === 'GET' || m === 'HEAD') && (pathname === '/app' || pathname.startsWith('/app/'))) {
      if (!sessionOf(req)) return redirect(res, '/');
      if (pathname === '/app') return redirect(res, '/app/');
      return appStatic.serve(req, res, pathname === '/app/' ? '/index.html' : pathname.slice(4)) || sendText(res, 404, 'Not found');
    }

    if (pathname.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
      if (m === 'GET' && pathname === '/api/status') {
        if (!sessionOf(req)) return sendJson(res, 401, { ok: false, error: 'unauthenticated' });
        return sendJson(res, 200, { ok: true, online: Boolean(agent), version: agent?.version ?? null, paired: credentials.size > 0 });
      }
      if (m === 'POST') {
        if (req.headers.origin !== config.publicOrigin) return sendJson(res, 403, { ok: false, error: 'bad-origin' });

        if (pathname === '/api/login/options') {
          if (!checkThrottle(res, loginThrottle, ip)) return;
          if (!startLimit.take(ip)) return sendJson(res, 429, { ok: false, error: 'slow-down' });
          if (!credentials.size) return sendJson(res, 409, { ok: false, error: 'not-paired' });
          const body = await readJsonBody(req, 4096), phonePub = decode(body?.e, SIZES.pub);
          if (!phonePub) return sendJson(res, 400, { ok: false, error: 'bad-request' });
          const at = Date.now();
          for (const [k, item] of pendingLogins) if (at - item.at > 120_000) pendingLogins.delete(k);
          if (pendingLogins.size >= 64) return sendJson(res, 503, { ok: false, error: 'busy' });
          const reply = await rpc('login-start', { e: body.e }, 5000);
          const agentPart = reply.ok && decode(reply.result?.hid, SIZES.hid) && decode(reply.result?.e, SIZES.pub) && decode(reply.result?.n, SIZES.nonce)
            ? { hid: reply.result.hid, e: reply.result.e, n: reply.result.n } : null;
          const relayNonce = randomBytes(SIZES.nonce);
          const challenge = await loginChallenge({ relayNonce, phonePub, agent: agentPart && { hid: agentPart.hid, pub: fromB64u(agentPart.e), nonce: fromB64u(agentPart.n) } });
          const lid = randomBytes(16).toString('base64url');
          pendingLogins.set(lid, { relayNonce, e: body.e, agent: agentPart, challenge, at });
          return sendJson(res, 200, {
            ok: true, lid, n: toB64u(relayNonce), agent: agentPart,
            options: { challenge: toB64u(challenge), rpId: config.rpId, timeout: 60_000, userVerification: 'required', allowCredentials: [...credentials.values()].map(({ id, transports }) => ({ id, type: 'public-key', transports })) },
          });
        }

        if (pathname === '/api/login/verify') {
          if (!checkThrottle(res, loginThrottle, ip)) return;
          const body = await readJsonBody(req, 16_384);
          const pending = typeof body?.lid === 'string' ? pendingLogins.get(body.lid) : undefined;
          if (!pending || Date.now() - pending.at > 120_000) return sendJson(res, 400, { ok: false, error: 'expired' });
          pendingLogins.delete(body.lid);
          const cred = credentials.get(body?.response?.id);
          let verified = false;
          if (cred) {
            try {
              verified = (await verifyAuthenticationResponse({
                response: body.response, expectedChallenge: toB64u(pending.challenge), expectedOrigin: config.publicOrigin, expectedRPID: config.rpId,
                credential: { id: cred.id, publicKey: fromB64u(cred.publicKey), counter: cred.counter, transports: cred.transports }, requireUserVerification: true,
              })).verified;
            } catch {}
          }
          if (!verified) { loginThrottle.fail(ip); audit({ event: 'login-failed', ip }); return sendJson(res, 401, { ok: false, error: 'invalid-credentials' }); }
          loginThrottle.succeed(ip);
          const sid = sessions.create({ ip, ua: req.headers['user-agent'] });
          audit({ event: 'login', ip, credential: cred.id.slice(0, 8) });
          let sealed = null, agentError = pending.agent ? null : 'agent-offline';
          if (pending.agent) {
            const reply = await rpc('login-finish', { hid: pending.agent.hid, relayNonce: toB64u(pending.relayNonce), e: pending.e, response: body.response }, 15_000);
            if (reply.ok && typeof reply.result?.sealed === 'string') sealed = reply.result.sealed;
            else agentError = reply.error ?? 'internal';
          }
          return sendJson(res, 200, { ok: true, sealed, agentError }, { 'Set-Cookie': setCookieHeader(cookieName, sid, COOKIE_MAX_AGE_S, secure) });
        }

        if (pathname === '/api/pair/options') {
          if (!checkThrottle(res, pairThrottle, ip)) return;
          if (!startLimit.take(ip)) return sendJson(res, 429, { ok: false, error: 'slow-down' });
          const { pid, e } = await readJsonBody(req, 4096);
          if (!pairing || pairing.pid !== pid || pairing.expiresAt <= Date.now()) return sendJson(res, 410, { ok: false, error: 'pairing-closed' });
          if (!decode(e, SIZES.pub)) return sendJson(res, 400, { ok: false, error: 'bad-request' });
          const reply = await rpc('pair-start', { pid, e }, 10_000);
          return sendJson(res, reply.ok ? 200 : (reply.error === 'agent-offline' ? 503 : 400), reply.ok ? { ok: true, ...reply.result } : reply);
        }

        if (pathname === '/api/pair/verify') {
          if (!checkThrottle(res, pairThrottle, ip)) return;
          const { pid, hid, response, proof, name } = await readJsonBody(req, 32_768);
          if (!pairing || pairing.pid !== pid) return sendJson(res, 410, { ok: false, error: 'pairing-closed' });
          const reply = await rpc('pair-finish', { pid, hid, response, proof, name: String(name ?? '').slice(0, 60) }, 20_000);
          if (!reply.ok || typeof reply.result?.sealed !== 'string') {
            if (reply.error !== 'agent-offline' && reply.error !== 'agent-timeout') pairThrottle.fail(ip);
            audit({ event: 'pair-failed', ip, error: reply.error });
            return sendJson(res, reply.error === 'agent-offline' ? 503 : 400, { ok: false, error: reply.error ?? 'internal' });
          }
          const sid = sessions.create({ ip, ua: req.headers['user-agent'] });
          audit({ event: 'paired', ip });
          return sendJson(res, 200, { ok: true, sealed: reply.result.sealed }, { 'Set-Cookie': setCookieHeader(cookieName, sid, COOKIE_MAX_AGE_S, secure) });
        }

        if (pathname === '/api/logout') {
          const id = cookieValue(req.headers, cookieName);
          if (id) { const key = sessions.destroy(id); for (const p of phones.values()) if (p.sessionKey === key) p.ws.close(4401, 'logged-out'); }
          return sendJson(res, 200, { ok: true }, { 'Set-Cookie': setCookieHeader(cookieName, '', 0, secure) });
        }
      }
      return sendText(res, 404, 'Not found');
    }

    if ((m === 'GET' || m === 'HEAD') && pubStatic.serve(req, res, pathname)) return;
    sendText(res, 404, 'Not found');
  });

  const phoneServer = new WebSocketServer({ noServer: true, maxPayload: LIMITS.phoneFrame, perMessageDeflate: false });
  const agentServer = new WebSocketServer({ noServer: true, maxPayload: 16 << 20, perMessageDeflate: false });

  server.on('upgrade', (req, socket, head) => {
    let pathname; try { pathname = new URL(req.url, 'http://relay').pathname; } catch { return rejectUpgrade(socket, '400 Bad Request'); }
    if (pathname === '/agent') {
      if (!verifyAgentToken(req.headers.authorization, agentDigest)) { audit({ event: 'agent-rejected' }); return rejectUpgrade(socket, '401 Unauthorized'); }
      return agentServer.handleUpgrade(req, socket, head, agentConnected);
    }
    if (pathname === '/ws') {
      const found = sessions.touch(cookieValue(req.headers, cookieName));
      if (!found) return rejectUpgrade(socket, '401 Unauthorized');
      if (req.headers.origin !== config.publicOrigin) return rejectUpgrade(socket, '403 Forbidden');
      if (phones.size >= 16) return rejectUpgrade(socket, '503 Service Unavailable');
      const mine = [...phones.values()].filter((p) => p.sessionKey === found.key);
      if (mine.length >= 4) mine[0].ws.close(4429, 'replaced');
      return phoneServer.handleUpgrade(req, socket, head, (ws) => phoneConnected(ws, found.key));
    }
    rejectUpgrade(socket, '404 Not Found');
  });

  function phoneConnected(ws, sessionKey) {
    do lastLinkId = (lastLinkId % 0xfffffffe) + 1; while (phones.has(lastLinkId));
    const phone = { id: lastLinkId, ws, sessionKey, alive: true, tokens: 300, at: Date.now() };
    phones.set(phone.id, phone); ws._socket?.setNoDelay?.(true); sendStatus(phone);
    agent?.ws.send(JSON.stringify({ type: 'link-open', link: phone.id }));
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const at = Date.now();
      phone.tokens = Math.min(300, phone.tokens + (at - phone.at) * 0.2); phone.at = at;
      if (phone.tokens < 1) return ws.close(4408, 'too-fast');
      phone.tokens -= 1;
      if (!agent) return;
      if (agent.ws.bufferedAmount > (16 << 20)) return ws.close(4503, 'busy');
      agent.ws.send(linkFrame(phone.id, data), { binary: true });
    });
    ws.on('pong', () => { phone.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (phones.get(phone.id) !== phone) return;
      phones.delete(phone.id); agent?.ws.send(JSON.stringify({ type: 'link-close', link: phone.id }));
    });
  }

  function agentConnected(ws) {
    if (agent) agent.ws.close(4000, 'replaced');
    const link = { ws, alive: true, version: '' };
    agent = link; ws._socket?.setNoDelay?.(true); audit({ event: 'agent-connected' });
    for (const p of phones.values()) { ws.send(JSON.stringify({ type: 'link-open', link: p.id })); sendStatus(p); }
    ws.on('message', (data, isBinary) => {
      if (agent !== link) return;
      if (isBinary) {
        const f = parseLinkFrame(data), p = f && phones.get(f.linkId);
        if (!p || p.ws.readyState !== p.ws.OPEN) return;
        if (p.ws.bufferedAmount > (4 << 20)) return p.ws.close(4503, 'slow');
        return p.ws.send(f.payload, { binary: true });
      }
      let msg; try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'hello') { link.version = String(msg.version ?? '').slice(0, 20); updateCredentials(msg.credentials, msg.pairing); }
      else if (msg.type === 'credentials') updateCredentials(msg.list, msg.pairing);
      else if (msg.type === 'rpc-result') {
        const p = rpcs.get(msg.rid);
        if (!p) return;
        rpcs.delete(msg.rid); clearTimeout(p.timer);
        p.resolve(msg.ok === true ? { ok: true, result: msg.result } : { ok: false, error: String(msg.error ?? 'internal') });
      } else if (msg.type === 'drop') {
        const reason = String(msg.reason ?? '').replace(/[^a-z-]/g, '').slice(0, 60);
        phones.get(msg.link)?.ws.close(LOCK_REASONS.has(reason) ? 4401 : 4400, reason);
      }
    });
    ws.on('pong', () => { link.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (agent !== link) return;
      agent = null;
      for (const p of rpcs.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'agent-offline' }); }
      rpcs.clear();
      for (const p of phones.values()) sendStatus(p);
      audit({ event: 'agent-disconnected' });
    });
  }

  const heartbeat = setInterval(() => {
    for (const peer of [...phones.values(), ...(agent ? [agent] : [])]) {
      if (!peer.alive) peer.ws.terminate(); else { peer.alive = false; peer.ws.ping(); }
    }
    sessions.sweep();
  }, 25_000);
  heartbeat.unref();

  return bindLifecycle(server, config, async () => {
    clearInterval(heartbeat);
    for (const c of [...phoneServer.clients, ...agentServer.clients]) c.terminate();
    await Promise.allSettled([audit.flush(), credentialsTail, sessions.tail]);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = configFromEnv(), relay = await createRelay(config), port = await relay.listen();
  console.log(`relay listening on ${config.host}:${port} (public origin ${config.publicOrigin})`);
  const stop = () => relay.close().finally(() => process.exit(0));
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
