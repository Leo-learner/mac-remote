// Shared zero-dependency HTTP/WebSocket relay core (no Express).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PERSIST_SEEN_MS = 10 * 60_000;

export function clientIp(req) {
  const r = req.socket?.remoteAddress || '';
  if (LOOPBACK.has(r) && typeof req.headers['x-forwarded-for'] === 'string') {
    const ip = req.headers['x-forwarded-for'].split(',')[0].trim();
    if (ip) return ip;
  }
  return r;
}

export function cookieValue(headers, name) {
  for (const part of (headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export const setCookieHeader = (name, value, maxAge, secure) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

export function sendJson(res, status, body, extra = {}) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, ...extra });
  res.end(buf);
}

export function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  const buf = Buffer.from(text);
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length });
  res.end(buf);
}

export const redirect = (res, location, status = 302) => { res.writeHead(status, { Location: location, 'Content-Length': 0 }); res.end(); };

export function readJsonBody(req, limit = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const fail = (status, msg) => reject(Object.assign(new Error(msg), { status }));
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.destroy(); return fail(413, 'too-large'); }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { fail(400, 'bad-request'); }
    });
    req.on('error', () => fail(400, 'bad-request'));
  });
}

// Preload static directory into memory: zero disk I/O on hot path and immune to path traversal.
export function loadStaticDir(dir, { cacheControl = 'public, max-age=3600', overrides = {} } = {}) {
  const files = new Map();
  const walk = (cur, prefix) => {
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = join(cur, e.name), urlPath = `${prefix}/${e.name}`;
      if (e.isDirectory()) walk(full, urlPath);
      else if (e.isFile()) {
        const body = readFileSync(full);
        const etag = `"${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
        files.set(urlPath, { body, etag, type: MIME[extname(e.name)] || 'application/octet-stream', cache: overrides[e.name] ?? cacheControl });
      }
    }
  };
  walk(dir, '');
  return {
    get: (p) => files.get(p),
    serve(req, res, relPath, cacheOverride) {
      const entry = files.get(relPath);
      if (!entry) return false;
      const headers = { 'Content-Type': entry.type, 'Cache-Control': cacheOverride ?? entry.cache, ETag: entry.etag };
      if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); res.end(); return true; }
      res.writeHead(200, { ...headers, 'Content-Length': entry.body.length });
      res.end(req.method === 'HEAD' ? undefined : entry.body);
      return true;
    },
  };
}

export function createAudit(file) {
  let tail = mkdir(dirname(file), { recursive: true, mode: 0o700 }).catch(() => {});
  const write = (entry) => {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
    tail = tail.then(() => appendFile(file, line, { mode: 0o600 })).catch(() => {});
  };
  write.flush = () => tail;
  return write;
}

export function verifyAgentToken(authHeader, expectedDigest) {
  if (!expectedDigest) return false;
  const token = /^Bearer (\S+)$/.exec(authHeader ?? '')?.[1];
  return Boolean(token) && timingSafeEqual(createHash('sha256').update(token).digest(), expectedDigest);
}

export const rejectUpgrade = (socket, status) => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };

export class SessionStore {
  constructor({ file = null, idleMs = 30 * 24 * 3600_000, absoluteMs = 90 * 24 * 3600_000, unlockIdleMs = 12 * 3600_000, now = Date.now, maxSessions = 50 } = {}) {
    Object.assign(this, { file, idleMs, absoluteMs, unlockIdleMs, now, maxSessions, entries: new Map(), tail: Promise.resolve() });
  }
  static keyOf(id) { return createHash('sha256').update(String(id)).digest('hex'); }
  async load() {
    if (!this.file) return this;
    try { for (const [k, s] of Object.entries(JSON.parse(await readFile(this.file, 'utf8')).sessions ?? {})) this.entries.set(k, s); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    this.sweep();
    return this;
  }
  save() {
    if (!this.file) return this.tail;
    const snap = JSON.stringify({ sessions: Object.fromEntries(this.entries) });
    this.tail = this.tail.then(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(`${this.file}.tmp`, snap, { mode: 0o600 });
      await rename(`${this.file}.tmp`, this.file);
    }).catch(() => {});
    return this.tail;
  }
  expired(s, at) { return at - s.seenAt > this.idleMs || at - s.createdAt > this.absoluteMs; }
  isUnlocked(s, at = this.now()) { return !s.locked && at - (s.unlockedAt ?? s.seenAt ?? s.createdAt) <= this.unlockIdleMs; }
  create(info = {}) {
    const id = randomBytes(32).toString('base64url'), at = this.now();
    this.entries.set(SessionStore.keyOf(id), {
      ip: info.ip ?? '', ua: String(info.ua ?? '').slice(0, 160), createdAt: at, seenAt: at, savedSeenAt: at, unlockedAt: at, locked: false,
    });
    while (this.entries.size > this.maxSessions) this.entries.delete(this.entries.keys().next().value);
    this.save();
    return id;
  }
  touch(id) {
    if (typeof id !== 'string' || !id || id.length > 128) return null;
    const key = SessionStore.keyOf(id), s = this.entries.get(key);
    if (!s) return null;
    const at = this.now();
    if (this.expired(s, at)) { this.entries.delete(key); this.save(); return null; }
    s.seenAt = at;
    if (this.file && at - (s.savedSeenAt ?? 0) > PERSIST_SEEN_MS) { s.savedSeenAt = at; this.save(); }
    return { key, session: s, unlocked: this.isUnlocked(s, at) };
  }
  touchUnlocked(id) {
    const found = this.touch(id);
    if (!found || !found.unlocked) return found ? { ...found, unlocked: false } : null;
    const at = this.now();
    found.session.unlockedAt = at;
    if (this.file && at - (found.session.savedSeenAt ?? 0) > PERSIST_SEEN_MS) { found.session.savedSeenAt = at; this.save(); }
    return found;
  }
  lockKey(key) { const s = this.entries.get(key); if (s && !s.locked) { s.locked = true; this.save(); } }
  lock(id) { const key = SessionStore.keyOf(id); this.lockKey(key); return key; }
  unlock(id) {
    const found = this.touch(id);
    if (!found) return false;
    found.session.locked = false; found.session.unlockedAt = this.now(); this.save();
    return true;
  }
  destroy(id) { const key = SessionStore.keyOf(id); if (this.entries.delete(key)) this.save(); return key; }
  sweep() {
    const at = this.now();
    let changed = false;
    for (const [k, s] of this.entries) if (this.expired(s, at)) { this.entries.delete(k); changed = true; }
    if (changed) this.save();
  }
}

export const failureDelayMs = (n) => (n < 3 ? 0 : Math.min(30_000 * 2 ** (n - 3), 3_600_000));

export class Throttle {
  constructor({ now = Date.now, globalLimit = 30, globalWindowMs = 15 * 60_000 } = {}) {
    Object.assign(this, { now, globalLimit, globalWindowMs, byIp: new Map(), recentFailures: [] });
  }
  check(ip) {
    const at = this.now();
    this.recentFailures = this.recentFailures.filter((ts) => at - ts < this.globalWindowMs);
    if (this.recentFailures.length >= this.globalLimit) return { allowed: false, retryAfterMs: this.globalWindowMs - (at - this.recentFailures[0]) };
    const e = this.byIp.get(ip);
    return e && e.until > at ? { allowed: false, retryAfterMs: e.until - at } : { allowed: true, retryAfterMs: 0 };
  }
  fail(ip) {
    const at = this.now();
    this.recentFailures.push(at);
    const e = this.byIp.get(ip) ?? { count: 0, until: 0 };
    e.until = at + failureDelayMs(++e.count);
    this.byIp.set(ip, e);
    if (this.byIp.size > 10_000) this.byIp.delete(this.byIp.keys().next().value);
  }
  succeed(ip) { this.byIp.delete(ip); }
}

export class RateLimit {
  constructor({ burst = 10, perMinute = 10, now = Date.now } = {}) {
    Object.assign(this, { burst, perMs: perMinute / 60_000, now, buckets: new Map() });
  }
  take(key) {
    const at = this.now(), b = this.buckets.get(key) ?? { tokens: this.burst, at };
    b.tokens = Math.min(this.burst, b.tokens + (at - b.at) * this.perMs); b.at = at;
    this.buckets.set(key, b);
    if (this.buckets.size > 10_000) this.buckets.delete(this.buckets.keys().next().value);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}

export function createHttpServer(handler) {
  return createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (res.headersSent) return res.end();
      const s = err?.status ?? 500;
      sendJson(res, s, { ok: false, error: s === 400 ? 'bad-request' : s === 413 ? 'too-large' : 'internal' });
    });
  });
}

export function bindLifecycle(server, config, onClose) {
  return {
    server,
    listen: (port = config.port, host = config.host) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve(server.address().port));
    }),
    async close() {
      await onClose();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
  };
}
