// One phone connection as seen by this Mac (end-to-end encrypted channel + session subscriptions).
import { ChannelError, answerResume } from '../shared/channel.js';
import { OP, OUTER, controlFrame, dataFrame, handshakeFrame, outer, parseInner, parseOuter } from '../shared/frames.js';

const isChannel = (v) => Number.isInteger(v) && v > 0 && v <= 0xffffffff;
const isSize = (v) => Number.isInteger(v) && v > 0 && v < 10_000;

export class Link {
  constructor({ id, send, drop, tickets, sessions, authority, notifier, info, log = () => {} }) {
    Object.assign(this, {
      id, sendRaw: send, drop, tickets, sessions, authority, notifier, info, log,
      state: 'handshake', handshaking: false, channel: null, ticket: null,
      subs: new Map(), focus: { id: null, visible: false }, recheck: null,
    });
  }

  async receive(frame) {
    if (this.state === 'closing' || this.state === 'closed') return;
    const parsed = parseOuter(frame);
    if (!parsed) return this.fail('bad-frame');
    if (this.state === 'handshake') return this.handshake(parsed);
    if (parsed.type !== OUTER.SEALED) return this.fail('expected-sealed');
    try { await this.channel.receive(parsed.payload, (plain) => this.handle(plain)); }
    catch (e) { this.fail(e instanceof ChannelError ? e.code : 'internal', e); }
  }

  async handshake(parsed) {
    if (parsed.type !== OUTER.HANDSHAKE) return this.fail('expected-hello');
    if (this.handshaking) return;
    this.handshaking = true;
    try {
      let ticket = null;
      const { welcome, channel } = await answerResume(parsed.message, async (tid) => (ticket = this.tickets.use(tid)));
      if (this.state !== 'handshake') return;
      this.channel = channel; this.ticket = ticket; this.state = 'open';
      this.sendRaw(handshakeFrame(welcome));
      this.control({ t: 'ready', agent: this.info(), sessions: this.sessions.list(), device: ticket.credentialId });
      this.recheck = setInterval(() => {
        if (this.state === 'open' && !this.tickets.use(this.ticket.tid)) {
          this.control({ t: 'locked', reason: 'ticket-expired' }); this.fail('ticket-expired');
        }
      }, 5 * 60_000);
      this.recheck.unref?.();
      this.log('link-open', { link: this.id, device: ticket.device });
    } catch (e) {
      const reason = e instanceof ChannelError ? e.code : 'internal';
      this.sendRaw(handshakeFrame({ t: 'reject', reason }));
      this.fail(reason, e instanceof ChannelError ? undefined : e);
    }
  }

  handle(plain) {
    if (this.state !== 'open') return;
    const f = parseInner(plain);
    if (!f) return this.fail('bad-inner-frame');
    if (f.op === OP.INPUT) {
      const entry = this.subs.get(f.channel);
      if (entry) this.sessions.get(entry.sessionId)?.write(Buffer.from(f.data));
      return;
    }
    if (f.op !== OP.CONTROL) return this.fail('unexpected-op');
    const msg = f.message;
    const replyErr = (e) => this.error(msg, e.code ?? 'internal', e.code ? e.message : undefined);
    const fn = Object.hasOwn(this.handlers, msg.t) ? this.handlers[msg.t] : null;
    if (!fn) return this.error(msg, 'unknown-message');
    try { const r = fn(msg); if (r instanceof Promise) r.catch(replyErr); } catch (e) { replyErr(e); }
  }

  get handlers() {
    return (this._h ??= {
      ping: ({ ts }) => this.control({ t: 'pong', ts, at: Date.now() }),
      list: () => this.control({ t: 'sessions', items: this.sessions.list() }),
      create: async (m) => { const s = await this.sessions.create({ cols: m.cols, rows: m.rows, cwd: m.cwd }); this.control({ t: 'created', ref: m.ref, id: s.id }); },
      attach: (m) => this.attach(m),
      detach: ({ ch }) => this.detach(ch),
      resize: ({ ch, cols, rows }) => { const e = this.subs.get(ch); if (e && isSize(cols) && isSize(rows)) this.sessions.get(e.sessionId)?.resize(cols, rows); },
      ack: ({ ch, n }) => this.subs.get(ch)?.subscription.ack(n),
      close: (m) => { this.sessions.remove(m.id); this.control({ t: 'closed', ref: m.ref, id: m.id }); },
      rename: ({ id, name }) => this.sessions.get(id)?.rename(name),
      focus: ({ id, visible }) => { this.focus = { id: typeof id === 'string' ? id : null, visible: visible === true }; },
      devices: () => this.sendDevices(),
      'device-remove': (m) => {
        this.authority.removeCredential(m.id); this.notifier.removeCredential(m.id); this.sendDevices();
        if (m.id === this.ticket.credentialId) this.fail('device-removed');
      },
      'pair-open': async (m) => { const p = await this.authority.openPairing(); this.control({ t: 'pairing', ref: m.ref, url: p.url, expiresAt: p.expiresAt }); },
      'push-key': (m) => this.control({ t: 'push-key', ref: m.ref, key: this.notifier.publicKey }),
      'push-subscribe': (m) => { this.notifier.subscribe(this.ticket.credentialId, m.subscription, m.prefs); this.control({ t: 'push-prefs', ref: m.ref, prefs: this.notifier.prefs, subscribed: true }); },
      'push-unsubscribe': (m) => { this.notifier.unsubscribe(String(m.endpoint ?? '')); this.control({ t: 'push-prefs', ref: m.ref, prefs: this.notifier.prefs, subscribed: false }); },
      'push-prefs': (m) => this.control({ t: 'push-prefs', ref: m.ref, prefs: m.prefs ? this.notifier.setPrefs(m.prefs) : this.notifier.prefs }),
      'push-test': async (m) => this.control({ t: 'push-tested', ref: m.ref, sent: await this.notifier.test(this.ticket.credentialId) }),
      lock: () => { this.tickets.revoke(this.ticket.tid); this.control({ t: 'locked', reason: 'locked' }); this.fail('locked'); },
    });
  }

  attach({ ch, id, cols, rows, lines, ref }) {
    if (!isChannel(ch)) return this.error({ ref }, 'bad-channel');
    const session = this.sessions.get(id);
    if (!session) return this.error({ ref }, 'no-session');
    this.detach(ch);
    if (this.subs.size >= 8) return this.error({ ref }, 'too-many-channels');
    if (isSize(cols) && isSize(rows)) session.resize(cols, rows);
    const subscription = session.attach({
      snapshot: (bytes, size) => { this.control({ t: 'screen', ch, id, cols: size.cols, rows: size.rows }); this.sealed(dataFrame(OP.SNAPSHOT, ch, bytes)); },
      output: (bytes) => this.sealed(dataFrame(OP.OUTPUT, ch, bytes)),
    }, { lines });
    this.subs.set(ch, { sessionId: id, subscription });
    this.control({ t: 'attached', ref, ch, id });
  }

  detach(ch) { const e = this.subs.get(ch); if (e) { e.subscription.close(); this.subs.delete(ch); } }
  sessionRemoved(id) { for (const [ch, e] of this.subs) if (e.sessionId === id) { e.subscription.close(); this.subs.delete(ch); } }
  sendDevices() {
    this.control({ t: 'devices', items: this.authority.publicCredentials().map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt })), current: this.ticket.credentialId });
  }
  isFocused(id) { return this.state === 'open' && this.focus.visible && this.focus.id === id; }

  sealed(plain) {
    if (this.state !== 'open') return;
    this.channel.send(plain, (ct) => { if (this.state !== 'closed') this.sendRaw(outer(OUTER.SEALED, ct)); }).catch((e) => this.fail('internal', e));
  }
  control(msg) { this.sealed(controlFrame(msg)); }
  error(req, code, message) { this.control({ t: 'error', ref: req?.ref, for: req?.t, code, message }); }

  close() { if (this.state !== 'closed') { this.state = 'closed'; this.teardown(); } }
  fail(reason, err) {
    if (this.state === 'closing' || this.state === 'closed') return;
    this.log('link-closed', { link: this.id, reason, ...(err ? { message: err.message } : {}) });
    const flushed = this.channel ? this.channel.sendTail.catch(() => {}) : Promise.resolve();
    this.state = 'closing'; this.teardown();
    flushed.then(() => { if (this.state === 'closing') { this.state = 'closed'; this.drop(reason); } });
  }
  teardown() { clearInterval(this.recheck); for (const e of this.subs.values()) e.subscription.close(); this.subs.clear(); }
}
