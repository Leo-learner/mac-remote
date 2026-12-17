// Node phone simulator for e2e tests and production smoke checks.
import { createRequire } from 'node:module';
import { decoder, encoder, fromB64u, toB64u } from '../../shared/bytes.js';
import { ephemeralKey, loginChallenge, openBox, pairChallenge, pairProof, pairingId, startResume } from '../../shared/channel.js';
import { OP, OUTER, controlFrame, dataFrame, handshakeFrame, outer, parseInner, parseOuter } from '../../shared/frames.js';

const WebSocket = createRequire(new URL('../../../relay/package.json', import.meta.url))('ws');

export async function waitFor(check, { timeout = 10_000, what = 'condition' } = {}) {
  for (const t0 = Date.now(); ;) {
    const v = await check();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export class FakePhone {
  constructor({ base, origin }) { this.base = base; this.origin = origin; this.cookie = null; }

  async post(path, body, { origin = this.origin } = {}) {
    const res = await fetch(`${this.base}${path}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', origin, ...(this.cookie ? { cookie: this.cookie } : {}) },
    });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(';');
      if (/=.+/.test(pair)) this.cookie = pair;
    }
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  async pair(pairingUrl, passkey, name = 'Test Phone') {
    const secret = fromB64u(new URL(pairingUrl).hash.slice(1)), pid = await pairingId(secret), phone = await ephemeralKey();
    const start = await this.post('/api/pair/options', { pid, e: toB64u(phone.pub) });
    if (start.status !== 200) throw Object.assign(new Error(`pair options ${start.status}`), { reply: start });
    const { hid, e, n, options } = start.json;
    const challenge = await pairChallenge({ pid, phonePub: phone.pub, agentPub: fromB64u(e), agentNonce: fromB64u(n) });
    if (toB64u(challenge) !== options.challenge) throw new Error('relay altered pairing challenge');
    const response = passkey.create(options);
    const proof = await pairProof(secret, fromB64u(response.response.clientDataJSON), fromB64u(response.response.attestationObject));
    const finish = await this.post('/api/pair/verify', { pid, hid, response, proof: toB64u(proof), name });
    if (finish.status !== 200) throw Object.assign(new Error(`pair verify ${finish.status}`), { reply: finish });
    return JSON.parse(decoder.decode(await openBox({ privateKey: phone.privateKey, peerPub: fromB64u(e), salt: secret, context: challenge }, fromB64u(finish.json.sealed))));
  }

  async login(passkey, { tamper } = {}) {
    const phone = await ephemeralKey(), start = await this.post('/api/login/options', { e: toB64u(phone.pub) });
    if (start.status !== 200) throw Object.assign(new Error(`login options ${start.status}`), { reply: start });
    const { lid, n, agent, options } = start.json;
    const challenge = await loginChallenge({ relayNonce: fromB64u(n), phonePub: phone.pub, agent: agent && { hid: agent.hid, pub: fromB64u(agent.e), nonce: fromB64u(agent.n) } });
    if (toB64u(challenge) !== options.challenge) throw new Error('relay altered login challenge');
    const finish = await this.post('/api/login/verify', { lid, response: passkey.get(options, tamper) });
    if (finish.status !== 200) throw Object.assign(new Error(`login verify ${finish.status}`), { reply: finish });
    if (!finish.json.sealed) return { ticket: null, agentError: finish.json.agentError };
    return { ticket: JSON.parse(decoder.decode(await openBox({ privateKey: phone.privateKey, peerPub: fromB64u(agent.e), context: challenge }, fromB64u(finish.json.sealed)))) };
  }

  connect(ticket, { origin = this.origin, cookie = this.cookie } = {}) {
    return new Connection(`${this.base.replace(/^http/, 'ws')}/ws`, ticket, { origin, cookie });
  }
}

export class Connection {
  constructor(url, ticket, { origin, cookie }) {
    Object.assign(this, { ticket, status: [], rejects: [], controls: [], raw: [], screens: new Map(), received: new Map(), channel: null, closed: null, inbox: Promise.resolve() });
    this.ws = new WebSocket(url, { headers: { origin, ...(cookie ? { cookie } : {}) } });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('unexpected-response', (_r, res) => reject(Object.assign(new Error(`upgrade ${res.statusCode}`), { status: res.statusCode })));
      this.ws.once('error', reject);
    });
    this.ws.on('message', (d, bin) => { this.inbox = this.inbox.then(() => this.handle(d, bin)).catch((e) => { this.error = e; }); });
    this.ws.on('close', (code, reason) => { this.closed = { code, reason: reason.toString() }; });
  }

  async handle(data, isBinary) {
    if (!isBinary) {
      const m = JSON.parse(data); this.status.push(m);
      if (m.type === 'agent' && m.online) { this.channel = null; this.pending = await startResume({ tid: this.ticket.tid, key: fromB64u(this.ticket.k) }); this.ws.send(handshakeFrame(this.pending.hello)); }
      else if (m.type === 'agent') this.channel = null;
      return;
    }
    const bytes = new Uint8Array(data); this.raw.push(bytes);
    const f = parseOuter(bytes);
    if (f.type === OUTER.HANDSHAKE) { if (f.message.t === 'welcome') this.channel = await this.pending.finish(f.message); else this.rejects.push(f.message); return; }
    await this.channel.receive(f.payload, (plain) => {
      const inner = parseInner(plain);
      if (inner.op === OP.CONTROL) return this.controls.push(inner.message);
      this.screens.set(inner.channel, (inner.op === OP.SNAPSHOT ? '' : (this.screens.get(inner.channel) ?? '')) + decoder.decode(inner.data));
      const n = (this.received.get(inner.channel) ?? 0) + inner.data.length;
      this.received.set(inner.channel, n);
      this.send({ t: 'ack', ch: inner.channel, n });
    });
  }

  sealed(p) { return this.channel.send(p, (ct) => this.ws.send(outer(OUTER.SEALED, ct))); }
  send(m) { return this.sealed(controlFrame(m)); }
  input(ch, t) { return this.sealed(dataFrame(OP.INPUT, ch, encoder.encode(t))); }
  ready() { return waitFor(() => this.controls.find((m) => m.t === 'ready'), { what: 'ready' }); }
  reply(pred, what) { return waitFor(() => this.controls.find(pred), { what }); }
  close() { this.ws.close(); }
}
