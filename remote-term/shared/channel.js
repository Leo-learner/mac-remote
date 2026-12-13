// End-to-end channel between phone and Mac (ECDH P-256 + HKDF-SHA256 + AES-256-GCM).
// Uses synchronous node:crypto AES-GCM on Node.js and WebCrypto in the browser.
import { bytes, concat, fromB64u, randomBytes, toB64u } from './bytes.js';

const subtle = globalThis.crypto.subtle;
const P256 = { name: 'ECDH', namedCurve: 'P-256' }, ZERO_SALT = new Uint8Array(32), DIR = { phoneToAgent: 1, agentToPhone: 2 };
const L = {
  helloMac: 'rt1 hello mac', hello: 'rt1 hello', psk: 'rt1 psk', keys: 'rt1 keys',
  welcome: 'rt1 welcome', seal: 'rt1 seal', pairId: 'rt1 pair id', pair: 'rt1 pair', proof: 'rt1 pair proof', login: 'rt1 login',
};
const nodeCrypto = typeof process !== 'undefined' && process.versions?.node ? await import('node:crypto') : null;

export const SIZES = { tid: 16, hid: 16, pid: 16, nonce: 32, pub: 65, key: 32, mac: 32 };
export class ChannelError extends Error { constructor(code, message = code) { super(message); this.code = code; } }

export const sha256 = async (...parts) => new Uint8Array(await subtle.digest('SHA-256', concat(...parts)));
export const importTicketKey = (raw) => subtle.importKey('raw', bytes(raw), 'HKDF', false, ['deriveBits']);
export async function ephemeralKey() {
  const pair = await subtle.generateKey(P256, false, ['deriveBits']);
  return { privateKey: pair.privateKey, pub: new Uint8Array(await subtle.exportKey('raw', pair.publicKey)) };
}
async function ecdh(privateKey, peerPub) {
  let peer; try { peer = await subtle.importKey('raw', bytes(peerPub), P256, false, []); } catch { throw new ChannelError('bad-public-key'); }
  return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256));
}
async function hkdf(ikm, salt, info, bits) {
  const key = ikm instanceof CryptoKey ? ikm : await importTicketKey(ikm);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: bytes(salt), info: bytes(info) }, key, bits));
}
const hmacKey = (raw, usage) => subtle.importKey('raw', bytes(raw), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
const hmac = async (raw, ...parts) => new Uint8Array(await subtle.sign('HMAC', await hmacKey(raw, 'sign'), concat(...parts)));
const hmacVerify = async (raw, mac, ...parts) => subtle.verify('HMAC', await hmacKey(raw, 'verify'), bytes(mac), concat(...parts));
const aesKey = (raw, usage) => subtle.importKey('raw', bytes(raw), 'AES-GCM', false, usage);
const decode = (v, n, f) => { try { return fromB64u(v, n); } catch { throw new ChannelError('bad-message', `bad ${f}`); } };

async function deriveChannelKeys(ticketKey, shared, transcript) {
  const psk = await hkdf(ticketKey, ZERO_SALT, concat(L.psk, transcript), 256);
  const m = await hkdf(shared, psk, concat(L.keys, transcript), 768);
  return { phoneToAgent: m.subarray(0, 32), agentToPhone: m.subarray(32, 64), confirm: m.subarray(64, 96) };
}

export async function startResume(ticket) {
  const tid = decode(ticket.tid, SIZES.tid, 'tid'), key = ticket.key instanceof CryptoKey ? ticket.key : await importTicketKey(ticket.key);
  const eph = await ephemeralKey(), nonce = randomBytes(SIZES.nonce);
  const mac = await hmac(await hkdf(key, ZERO_SALT, L.helloMac, 256), L.hello, tid, eph.pub, nonce);
  return {
    hello: { t: 'hello', v: 1, tid: ticket.tid, e: toB64u(eph.pub), n: toB64u(nonce), m: toB64u(mac) },
    async finish(welcome) {
      if (welcome?.t !== 'welcome') throw new ChannelError('bad-message', 'expected welcome');
      const agentPub = decode(welcome.e, SIZES.pub, 'e'), agentNonce = decode(welcome.n, SIZES.nonce, 'n'), confirm = decode(welcome.m, SIZES.mac, 'm');
      const transcript = await sha256(L.hello, tid, eph.pub, nonce, agentPub, agentNonce);
      const keys = await deriveChannelKeys(key, await ecdh(eph.privateKey, agentPub), transcript);
      if (!(await hmacVerify(keys.confirm, confirm, L.welcome, transcript))) throw new ChannelError('bad-agent-proof');
      return Channel.create({ sendKey: keys.phoneToAgent, sendDir: DIR.phoneToAgent, recvKey: keys.agentToPhone, recvDir: DIR.agentToPhone });
    },
  };
}

export async function answerResume(hello, lookupTicket) {
  if (hello?.t !== 'hello' || hello.v !== 1) throw new ChannelError('bad-message', 'expected hello v1');
  const tid = decode(hello.tid, SIZES.tid, 'tid'), phonePub = decode(hello.e, SIZES.pub, 'e'), phoneNonce = decode(hello.n, SIZES.nonce, 'n'), mac = decode(hello.m, SIZES.mac, 'm');
  const ticket = await lookupTicket(hello.tid);
  if (!ticket) throw new ChannelError('unknown-ticket');
  const key = ticket.key instanceof CryptoKey ? ticket.key : await importTicketKey(ticket.key);
  if (!(await hmacVerify(await hkdf(key, ZERO_SALT, L.helloMac, 256), mac, L.hello, tid, phonePub, phoneNonce))) throw new ChannelError('bad-ticket-proof');
  const eph = await ephemeralKey(), nonce = randomBytes(SIZES.nonce);
  const transcript = await sha256(L.hello, tid, phonePub, phoneNonce, eph.pub, nonce);
  const keys = await deriveChannelKeys(key, await ecdh(eph.privateKey, phonePub), transcript);
  const confirm = await hmac(keys.confirm, L.welcome, transcript);
  return {
    welcome: { t: 'welcome', e: toB64u(eph.pub), n: toB64u(nonce), m: toB64u(confirm) },
    channel: await Channel.create({ sendKey: keys.agentToPhone, sendDir: DIR.agentToPhone, recvKey: keys.phoneToAgent, recvDir: DIR.phoneToAgent }),
  };
}

export class Channel {
  static async create({ sendKey, sendDir, recvKey, recvDir }) {
    if (nodeCrypto) return new Channel(Buffer.from(bytes(sendKey)), sendDir, Buffer.from(bytes(recvKey)), recvDir, true);
    return new Channel(await aesKey(sendKey, ['encrypt']), sendDir, await aesKey(recvKey, ['decrypt']), recvDir, false);
  }
  constructor(sendKey, sendDir, recvKey, recvDir, sync = false) {
    Object.assign(this, {
      sendKey, sendDir, recvKey, recvDir, sync, sendSeq: 0n, recvSeq: 0n,
      sendTail: Promise.resolve(), recvTail: Promise.resolve(),
      _sIv: new Uint8Array(12), _rIv: new Uint8Array(12),
    });
    this._sView = new DataView(this._sIv.buffer); this._rView = new DataView(this._rIv.buffer);
  }
  static iv(dir, seq) { const iv = new Uint8Array(12), v = new DataView(iv.buffer); v.setUint32(0, dir); v.setBigUint64(4, seq); return iv; }
  send(plaintext, deliver) {
    if (this.sync) {
      this._sView.setUint32(0, this.sendDir); this._sView.setBigUint64(4, this.sendSeq++);
      const c = nodeCrypto.createCipheriv('aes-256-gcm', this.sendKey, this._sIv);
      const body = c.update(bytes(plaintext)), fin = c.final(), tag = c.getAuthTag();
      deliver(Buffer.concat(fin.length ? [body, fin, tag] : [body, tag]));
      return this.sendTail;
    }
    const sealed = subtle.encrypt({ name: 'AES-GCM', iv: Channel.iv(this.sendDir, this.sendSeq++) }, this.sendKey, bytes(plaintext));
    return (this.sendTail = this.sendTail.then(() => sealed).then((ct) => deliver(new Uint8Array(ct))));
  }
  receive(ciphertext, handle) {
    if (this.sync) {
      const ct = bytes(ciphertext);
      this._rView.setUint32(0, this.recvDir); this._rView.setBigUint64(4, this.recvSeq++);
      if (ct.length < 16) return Promise.reject(new ChannelError('bad-frame'));
      try {
        const d = nodeCrypto.createDecipheriv('aes-256-gcm', this.recvKey, this._rIv);
        d.setAuthTag(ct.subarray(ct.length - 16));
        const p1 = d.update(ct.subarray(0, ct.length - 16)), p2 = d.final();
        handle(p2.length ? Buffer.concat([p1, p2]) : p1);
        return this.recvTail;
      } catch { return Promise.reject(new ChannelError('bad-frame')); }
    }
    const opened = subtle.decrypt({ name: 'AES-GCM', iv: Channel.iv(this.recvDir, this.recvSeq++) }, this.recvKey, bytes(ciphertext)).catch(() => { throw new ChannelError('bad-frame'); });
    return (this.recvTail = this.recvTail.then(() => opened).then((plain) => handle(new Uint8Array(plain))));
  }
}

export const pairingId = async (secret) => toB64u((await sha256(L.pairId, bytes(secret))).subarray(0, SIZES.pid));
export const pairChallenge = ({ pid, phonePub, agentPub, agentNonce }) => sha256(L.pair, decode(pid, SIZES.pid, 'pid'), bytes(phonePub), bytes(agentPub), bytes(agentNonce));
export const loginChallenge = ({ relayNonce, phonePub, agent }) => sha256(L.login, bytes(relayNonce), bytes(phonePub), agent ? concat([1], decode(agent.hid, SIZES.hid, 'hid'), bytes(agent.pub), bytes(agent.nonce)) : new Uint8Array([0]));
export const pairProof = async (s, c, a) => hmac(await hkdf(bytes(s), ZERO_SALT, L.proof, 256), L.proof, await sha256(bytes(c)), await sha256(bytes(a)));
export const verifyPairProof = async (s, p, c, a) => hmacVerify(await hkdf(bytes(s), ZERO_SALT, L.proof, 256), bytes(p), L.proof, await sha256(bytes(c)), await sha256(bytes(a)));
const boxKey = async ({ privateKey, peerPub, salt = ZERO_SALT, context }, usage) => aesKey(await hkdf(await ecdh(privateKey, peerPub), salt, concat(L.seal, bytes(context)), 256), usage);
export const sealBox = async (p, pt) => new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, await boxKey(p, ['encrypt']), bytes(pt)));
export async function openBox(p, sealed) {
  try { return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, await boxKey(p, ['decrypt']), bytes(sealed))); }
  catch { throw new ChannelError('bad-box'); }
}
