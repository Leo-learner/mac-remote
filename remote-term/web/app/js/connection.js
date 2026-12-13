// Phone side of the E2E protocol: WebSocket to relay + ECDH/AES-GCM channel + reconnect.
import { startResume } from '/shared/channel.js';
import { OP, OUTER, controlFrame, dataFrame, handshakeFrame, outer, parseInner, parseOuter } from '/shared/frames.js';
import { clearTicket, loadTicket } from '/lib/tickets.js';

const RETRY_MS = [300, 1000, 2000, 4000, 8000];

export class Connection extends EventTarget {
  constructor({ url = `${location.origin.replace(/^http/, 'ws')}/ws` } = {}) {
    super();
    Object.assign(this, { url, state: 'idle', ws: null, channel: null, resume: null, ticket: null, attempt: 0, retryTimer: null, pingTimer: null, pongTimer: null, hiddenAt: 0, refs: 0, pending: new Map(), inbox: Promise.resolve(), rtt: null, agent: null });
    document.addEventListener('visibilitychange', () => this.onVisibility());
    window.addEventListener('online', () => this.reconnectNow());
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  setState(state, detail = {}) { this.state = state; this.emit('state', { state, ...detail }); }
  async start() {
    clearTimeout(this.retryTimer);
    if (this.ws) return;
    this.ticket = await loadTicket();
    if (!this.ticket) return this.setState('locked', { reason: 'no-ticket' });
    if (this.ws) return;
    this.setState(this.attempt === 0 ? 'connecting' : 'retrying');
    const ws = new WebSocket(this.url); ws.binaryType = 'arraybuffer'; this.ws = ws;
    ws.onmessage = (e) => { this.inbox = this.inbox.then(() => this.receive(ws, e.data)).catch(() => this.abort(ws)); };
    ws.onclose = (e) => this.closed(ws, e);
  }
  reconnectNow() { if (this.state !== 'locked' && !this.ws) { this.attempt = 0; this.start(); } }
  restart() { if (this.ws) this.abort(this.ws, { silent: true }); this.attempt = 0; this.start(); }
  abort(ws, { silent = false } = {}) {
    if (this.ws !== ws) return;
    ws.onclose = ws.onmessage = null; try { ws.close(); } catch {}
    this.closed(ws, { code: 1006, reason: '' }, { silent });
  }
  async closed(ws, ev, { silent = false } = {}) {
    if (this.ws !== ws) return;
    this.ws = this.channel = this.resume = null; this.stopPing(); this.failPending('disconnected');
    if (ev.code === 4401) { if (ev.reason !== 'logged-out') await clearTicket(); return this.setState('locked', { reason: ev.reason || 'ticket' }); }
    if (silent || this.state === 'locked') return;
    if (this.attempt > 0) { try { if ((await fetch('/api/status', { cache: 'no-store' })).status === 401) return this.setState('locked', { reason: 'signed-out' }); } catch {} }
    const delay = RETRY_MS[Math.min(this.attempt++, RETRY_MS.length - 1)];
    this.setState('retrying', { delay }); clearTimeout(this.retryTimer);
    if (document.visibilityState === 'visible') this.retryTimer = setTimeout(() => this.start(), delay * (0.8 + Math.random() * 0.4));
  }
  onVisibility() {
    const visible = document.visibilityState === 'visible';
    if (!visible) { this.hiddenAt = Date.now(); return this.emit('visibility', { visible }); }
    const hiddenFor = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
    this.emit('visibility', { visible, hiddenFor });
    if (!this.ws) return this.reconnectNow();
    if (hiddenFor > 15_000) return this.restart();
    if (this.state === 'ready') this.ping(2500);
  }
  async receive(ws, data) {
    if (this.ws !== ws) return;
    if (typeof data === 'string') {
      let msg; try { msg = JSON.parse(data); } catch { return; }
      if (msg.type !== 'agent') return;
      if (msg.online) {
        this.channel = null; this.setState('handshaking'); this.resume = await startResume(this.ticket);
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) ws.send(handshakeFrame(this.resume.hello));
        return;
      }
      this.channel = null; this.stopPing(); this.failPending('agent-offline'); return this.setState('waiting');
    }
    const frame = parseOuter(new Uint8Array(data));
    if (!frame) throw new Error('bad frame');
    if (frame.type === OUTER.HANDSHAKE) { if (frame.message.t === 'welcome' && this.resume) { this.channel = await this.resume.finish(frame.message); this.resume = null; } return; }
    if (this.channel) await this.channel.receive(frame.payload, (plain) => this.deliver(plain));
  }
  deliver(plain) {
    const frame = parseInner(plain); if (!frame) return;
    if (frame.op !== OP.CONTROL) return this.emit('data', frame);
    const m = frame.message;
    if (m.t === 'ready') { this.attempt = 0; this.agent = m.agent; this.setState('ready', { message: m }); this.startPing(); }
    else if (m.t === 'pong') { clearTimeout(this.pongTimer); if (typeof m.ts === 'number') { this.rtt = Math.round(performance.now() - m.ts); this.emit('rtt', { rtt: this.rtt }); } }
    if (m.ref && this.pending.has(m.ref)) {
      const { resolve, reject, timer } = this.pending.get(m.ref); this.pending.delete(m.ref); clearTimeout(timer);
      if (m.t === 'error') reject(Object.assign(new Error(m.code), { code: m.code })); else resolve(m);
    }
    this.emit('control', m);
  }
  sealed(plain) {
    const { ws, channel } = this;
    if (!channel || ws?.readyState !== WebSocket.OPEN) return false;
    channel.send(plain, (ct) => { if (ws.readyState === WebSocket.OPEN) ws.send(outer(OUTER.SEALED, ct)); }).catch(() => this.abort(ws));
    return true;
  }
  send(msg) { return this.sealed(controlFrame(msg)); }
  input(ch, b) { for (let o = 0; o < b.length; o += 16_384) if (!this.sealed(dataFrame(OP.INPUT, ch, b.subarray(o, o + 16_384)))) return false; return true; }
  request(msg, timeout = 15_000) {
    return new Promise((resolve, reject) => {
      const ref = `r${++this.refs}`;
      if (!this.send({ ...msg, ref })) return reject(Object.assign(new Error('offline'), { code: 'offline' }));
      this.pending.set(ref, { resolve, reject, timer: setTimeout(() => { this.pending.delete(ref); reject(Object.assign(new Error('timeout'), { code: 'timeout' })); }, timeout) });
    });
  }
  failPending(code) { for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(Object.assign(new Error(code), { code })); } this.pending.clear(); }
  startPing() { this.stopPing(); this.pingTimer = setInterval(() => this.ping(), 10_000); this.ping(); }
  stopPing() { clearInterval(this.pingTimer); clearTimeout(this.pongTimer); }
  ping(timeout = 6000) {
    if (document.visibilityState !== 'visible' || this.state !== 'ready') return;
    const { ws } = this; if (!this.send({ t: 'ping', ts: performance.now() })) return;
    clearTimeout(this.pongTimer); this.pongTimer = setTimeout(() => this.abort(ws), timeout);
  }
}
