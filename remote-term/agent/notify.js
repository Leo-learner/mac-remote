// Zero-dependency Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256) and notification rules.
import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { JsonFile } from './config.js';

const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const DEFAULT_PREFS = { commands: true, minSeconds: 30, bells: true, programs: true };
const b64u = (b) => Buffer.from(b).toString('base64url');
class PushError extends Error { constructor(code) { super(code); this.code = code; } }

export function vapidKeys() {
  const { x, y, d } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')])), privateKey: d };
}

export function vapidAuthHeader(endpoint, { subject, publicKey, privateKey }) {
  const pub = Buffer.from(publicKey, 'base64url');
  const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: privateKey } });
  const hdr = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = sign('sha256', Buffer.from(`${hdr}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${hdr}.${body}.${b64u(sig)}, k=${publicKey}`;
}

function postViaProxy(proxyUrl, endpoint, headers, body, timeout) {
  return new Promise((resolve, reject) => {
    const p = new URL(proxyUrl), t = new URL(endpoint);
    const req = httpRequest({ host: p.hostname, port: p.port || 80, method: 'CONNECT', path: `${t.hostname}:${t.port || 443}`, timeout });
    req.once('error', reject); req.once('timeout', () => req.destroy(new Error('proxy timeout')));
    req.once('connect', (res, sock) => {
      if (res.statusCode !== 200) { sock.destroy(); return reject(new Error(`proxy HTTP ${res.statusCode}`)); }
      const tls = tlsConnect({ socket: sock, servername: t.hostname });
      const r2 = httpsRequest({ hostname: t.hostname, port: t.port || 443, path: t.pathname + t.search, method: 'POST', headers: { ...headers, 'Content-Length': body.length }, createConnection: () => tls, timeout }, (r) => {
        r.resume();
        if (r.statusCode >= 400) reject(Object.assign(new Error(`push HTTP ${r.statusCode}`), { statusCode: r.statusCode })); else resolve();
      });
      r2.once('error', reject); r2.end(body);
    });
    req.end();
  });
}

export async function sendWebPush({ endpoint, keys }, payload, { vapidDetails, TTL = 3600, urgency = 'high', topic, timeout = 15_000, proxy }) {
  const uaPub = Buffer.from(keys.p256dh, 'base64url'), auth = Buffer.from(keys.auth, 'base64url');
  const ecdh = createECDH('prime256v1'), asPub = ecdh.generateKeys(), shared = ecdh.computeSecret(uaPub), salt = randomBytes(16);
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  const enc = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const hdr = Buffer.alloc(21); salt.copy(hdr, 0); hdr.writeUInt32BE(4096, 16); hdr[20] = asPub.length;
  const body = Buffer.concat([hdr, asPub, enc]);
  const headers = { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', TTL: String(TTL), Urgency: urgency, Authorization: vapidAuthHeader(endpoint, vapidDetails), ...(topic ? { Topic: topic } : {}) };
  if (proxy) return postViaProxy(proxy, endpoint, headers, body, timeout);
  const res = await fetch(endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw Object.assign(new Error(`push HTTP ${res.status}`), { statusCode: res.status });
}

export function shouldNotify(ev, { prefs, focused }) {
  if (focused) return false;
  return ev.kind === 'command' ? prefs.commands && ev.durationMs >= prefs.minSeconds * 1000 : ev.kind === 'bell' ? prefs.bells : ev.kind === 'program' ? prefs.programs : false;
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} 分 ${s % 60} 秒` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

const cut = (t, n) => { const v = String(t ?? '').trim(); return v.length > n ? `${v.slice(0, n - 1)}…` : v; };

export function sessionLabel(s) {
  const p = s.foreground?.() ?? null;
  return s.name || (p && !/^-?(zsh|bash|fish|sh|login)$/.test(p) ? p : '') || (s.cwd ? basename(s.cwd) : '') || 'shell';
}

export function describe(ev) {
  if (ev.kind === 'command') {
    const took = `用时 ${formatDuration(ev.durationMs)}`;
    return ev.exitCode === 0 ? { title: `完成 · ${cut(ev.command, 40)}`, body: `${took} · ${ev.label}` }
      : { title: `失败 · ${cut(ev.command, 40)}`, body: `退出码 ${ev.exitCode ?? '?'} · ${took} · ${ev.label}` };
  }
  if (ev.kind === 'bell') return { title: `${ev.label} 响铃了`, body: '' };
  if (ev.kind === 'program') {
    const claude = /claude/i.test(ev.process ?? '') || /claude/i.test(ev.title ?? '');
    return { title: cut(ev.title || (claude ? 'Claude Code' : ev.label), 60), body: cut(ev.body, 180) };
  }
  return { title: cut(ev.title, 60), body: cut(ev.body, 180) };
}

export class Notifier {
  constructor({ file, subject, send = null, now = Date.now, log = () => {}, isFocused = () => false, proxy }) {
    Object.assign(this, {
      store: new JsonFile(file, { vapid: null, subscriptions: [], prefs: {} }),
      subject: /^https:\/\//.test(subject ?? '') && !/^https:\/\/localhost\b/.test(subject) ? subject : 'mailto:owner@remote-term.invalid',
      send: send ?? sendWebPush, now, log, isFocused, proxy, lastBell: new Map(),
    });
  }
  async load() {
    const v = await this.store.load();
    if (!v.vapid?.publicKey || !v.vapid?.privateKey) { v.vapid = vapidKeys(); await this.store.save(); }
    if (!Array.isArray(v.subscriptions)) v.subscriptions = [];
    if (!v.prefs || typeof v.prefs !== 'object') v.prefs = {};
    return this;
  }
  get publicKey() { return this.store.value.vapid.publicKey; }
  get prefs() { return { ...DEFAULT_PREFS, ...this.store.value.prefs }; }
  get subscriptions() { return this.store.value.subscriptions; }
  setPrefs(prefs) {
    const next = {};
    for (const k of ['commands', 'bells', 'programs']) if (typeof prefs?.[k] === 'boolean') next[k] = prefs[k];
    const m = Number(prefs?.minSeconds);
    if (Number.isInteger(m) && m >= 0 && m <= 86_400) next.minSeconds = m;
    this.store.value.prefs = { ...this.store.value.prefs, ...next }; this.store.save();
    return this.prefs;
  }
  subscribe(credentialId, sub, prefs) {
    let url; try { url = new URL(String(sub?.endpoint ?? '')); } catch { throw new PushError('bad-subscription'); }
    if (url.protocol !== 'https:' || !PUSH_HOSTS.some((h) => h.test(url.hostname))) throw new PushError('bad-subscription');
    const { p256dh, auth } = sub.keys ?? {};
    if (typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh.length > 200 || auth.length > 100) throw new PushError('bad-subscription');
    const list = this.subscriptions.filter((i) => i.endpoint !== url.href);
    list.push({ credentialId, endpoint: url.href, keys: { p256dh, auth }, createdAt: this.now() });
    while (list.length > 10) list.shift();
    this.store.value.subscriptions = list; this.store.save();
    if (prefs) this.setPrefs(prefs);
  }
  unsubscribe(endpoint) { this.store.value.subscriptions = this.subscriptions.filter((i) => i.endpoint !== endpoint); this.store.save(); }
  removeCredential(cid) { this.store.value.subscriptions = this.subscriptions.filter((i) => i.credentialId !== cid); this.store.save(); }
  async notify(ev) {
    if (!this.subscriptions.length || !shouldNotify(ev, { prefs: this.prefs, focused: ev.sessionId ? this.isFocused(ev.sessionId) : false })) return 0;
    if (ev.kind === 'bell') { const at = this.now(); if (at - (this.lastBell.get(ev.sessionId) ?? -Infinity) < 30_000) return 0; this.lastBell.set(ev.sessionId, at); }
    return this.deliver(this.subscriptions, { ...describe(ev), kind: ev.kind, sessionId: ev.sessionId ?? null, at: this.now() }, ev.sessionId);
  }
  test(cid) { return this.deliver(this.subscriptions.filter((i) => i.credentialId === cid), { title: '通知已开启', body: '这是一条测试通知', kind: 'test', sessionId: null, at: this.now() }); }
  async deliver(subs, payload, topic) {
    const { publicKey, privateKey } = this.store.value.vapid;
    const res = await Promise.all(subs.map(async (item) => {
      try {
        await this.send({ endpoint: item.endpoint, keys: item.keys }, JSON.stringify(payload), { vapidDetails: { subject: this.subject, publicKey, privateKey }, TTL: 3600, urgency: 'high', timeout: 15_000, ...(topic ? { topic } : {}), ...(this.proxy ? { proxy: this.proxy } : {}) });
        return 1;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) this.unsubscribe(item.endpoint);
        this.log('push-failed', { status: e.statusCode ?? null, message: e.message });
        return 0;
      }
    }));
    return res.reduce((a, b) => a + b, 0);
  }
  flush() { return this.store.tail; }
}
