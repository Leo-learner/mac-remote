// Passkeys verified locally on the Mac using zero-dependency WebAuthn verification.
import { randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';
import { fromB64u, toB64u } from '../shared/bytes.js';
import { SIZES, ephemeralKey, loginChallenge, pairChallenge, pairingId, sealBox, verifyPairProof } from '../shared/channel.js';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '../shared/webauthn.js';
import { JsonFile } from './config.js';

export class AuthError extends Error { constructor(code, message = code) { super(message); this.code = code; } }
const cleanName = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40);
const decodeField = (v, n, f) => { try { return fromB64u(v, n); } catch { throw new AuthError('bad-request', `bad ${f}`); } };

export class PasskeyAuthority {
  constructor({ file, rpId, origin, tickets, now = Date.now, onChange = () => {} }) {
    Object.assign(this, { store: new JsonFile(file, { userId: null, credentials: [] }), rpId, origin, tickets, now, onChange, pairing: null, pending: new Map() });
  }
  async load() {
    const v = await this.store.load();
    if (!Array.isArray(v.credentials)) v.credentials = [];
    if (!v.userId) { v.userId = randomBytes(16).toString('base64url'); await this.store.save(); }
    return this;
  }
  get credentials() { return this.store.value.credentials; }
  publicCredentials() { return this.credentials.map(({ id, publicKey, counter, transports, name, createdAt, lastUsedAt }) => ({ id, publicKey, counter, transports, name, createdAt, lastUsedAt })); }
  removeCredential(id) {
    const n = this.credentials.length;
    this.store.value.credentials = this.credentials.filter((c) => c.id !== id);
    if (this.credentials.length === n) return false;
    this.tickets.revokeCredential(id); this.store.save(); this.onChange();
    return true;
  }
  remember(state) {
    const at = this.now();
    for (const [k, v] of this.pending) if (at - v.at > 180_000) this.pending.delete(k);
    while (this.pending.size >= 16) this.pending.delete(this.pending.keys().next().value);
    const hid = randomBytes(SIZES.hid).toString('base64url');
    this.pending.set(hid, { ...state, at });
    return hid;
  }
  take(hid, kind) {
    const s = typeof hid === 'string' ? this.pending.get(hid) : undefined;
    if (!s) return null;
    this.pending.delete(hid);
    return s.kind === kind && this.now() - s.at <= 180_000 ? s : null;
  }
  async openPairing(publicOrigin = this.origin) {
    const secret = randomBytes(32), pid = await pairingId(secret);
    this.pairing = { secret, pid, expiresAt: this.now() + 600_000, badProofs: 0 };
    this.onChange();
    return { pid, expiresAt: this.pairing.expiresAt, url: `${publicOrigin}/pair#${toB64u(secret)}` };
  }
  pairingState() { if (this.pairing && this.pairing.expiresAt <= this.now()) this.pairing = null; return this.pairing ? { pid: this.pairing.pid, expiresAt: this.pairing.expiresAt } : null; }
  closePairing() { if (this.pairing) { this.pairing = null; this.onChange(); } }
  openPairingFor(pid) { const s = this.pairingState(); if (!s || s.pid !== pid) throw new AuthError('pairing-closed'); return this.pairing; }

  async pairStart({ pid, e }) {
    this.openPairingFor(pid);
    const phonePub = decodeField(e, SIZES.pub, 'e'), eph = await ephemeralKey(), nonce = randomBytes(SIZES.nonce);
    const challenge = await pairChallenge({ pid, phonePub, agentPub: eph.pub, agentNonce: nonce });
    const hid = this.remember({ kind: 'pair', pid, phonePub, eph, challenge }), user = userInfo().username;
    return {
      hid, e: toB64u(eph.pub), n: toB64u(nonce),
      options: {
        challenge: toB64u(challenge), rp: { id: this.rpId, name: this.rpId }, user: { id: this.store.value.userId, name: user, displayName: user },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], timeout: 120_000, attestation: 'none',
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: this.credentials.map(({ id, transports }) => ({ id, type: 'public-key', transports })), hints: ['client-device'],
      },
    };
  }

  async pairFinish({ pid, hid, response, proof, name }) {
    const state = this.take(hid, 'pair');
    if (!state || state.pid !== pid) throw new AuthError('handshake-expired');
    const pairing = this.openPairingFor(pid);
    const cd = decodeField(response?.response?.clientDataJSON, undefined, 'clientDataJSON');
    const att = decodeField(response?.response?.attestationObject, undefined, 'attestationObject');
    if (!(await verifyPairProof(pairing.secret, decodeField(proof, SIZES.mac, 'proof'), cd, att))) {
      if (++pairing.badProofs >= 3) this.closePairing();
      throw new AuthError('bad-proof');
    }
    let v;
    try { v = await verifyRegistrationResponse({ response, expectedChallenge: toB64u(state.challenge), expectedOrigin: this.origin, expectedRPID: this.rpId, requireUserVerification: true }); }
    catch (e) { throw new AuthError('bad-registration', e.message); }
    if (!v.verified) throw new AuthError('bad-registration');
    const { credential, credentialBackedUp } = v.registrationInfo;
    if (this.credentials.some((c) => c.id === credential.id)) throw new AuthError('already-registered');
    const at = this.now(), deviceName = cleanName(name) || 'iPhone';
    this.credentials.push({ id: credential.id, publicKey: toB64u(credential.publicKey), counter: credential.counter, transports: credential.transports ?? [], backedUp: credentialBackedUp, name: deviceName, createdAt: at, lastUsedAt: at });
    this.pairing = null; await this.store.save(); this.onChange();
    const ticket = this.tickets.mint({ credentialId: credential.id, device: deviceName });
    const sealed = await sealBox({ privateKey: state.eph.privateKey, peerPub: state.phonePub, salt: pairing.secret, context: state.challenge }, JSON.stringify({ tid: ticket.tid, k: toB64u(ticket.key), cid: credential.id }));
    return { credentialId: credential.id, sealed: toB64u(sealed) };
  }

  async loginStart({ e }) {
    if (!this.credentials.length) throw new AuthError('not-paired');
    const phonePub = decodeField(e, SIZES.pub, 'e'), eph = await ephemeralKey(), nonce = randomBytes(SIZES.nonce);
    return { hid: this.remember({ kind: 'login', phonePub, eph, nonce }), e: toB64u(eph.pub), n: toB64u(nonce) };
  }

  async loginFinish({ hid, relayNonce, e, response }) {
    const state = this.take(hid, 'login');
    if (!state) throw new AuthError('handshake-expired');
    const phonePub = decodeField(e, SIZES.pub, 'e');
    if (toB64u(phonePub) !== toB64u(state.phonePub)) throw new AuthError('bad-handshake');
    const challenge = await loginChallenge({ relayNonce: decodeField(relayNonce, SIZES.nonce, 'relayNonce'), phonePub, agent: { hid, pub: state.eph.pub, nonce: state.nonce } });
    const stored = this.credentials.find((c) => c.id === response?.id);
    if (!stored) throw new AuthError('unknown-credential');
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response, expectedChallenge: toB64u(challenge), expectedOrigin: this.origin, expectedRPID: this.rpId,
        credential: { id: stored.id, publicKey: fromB64u(stored.publicKey), counter: stored.counter, transports: stored.transports }, requireUserVerification: true,
      });
    } catch (e) { throw new AuthError('bad-assertion', e.message); }
    if (!v.verified) throw new AuthError('bad-assertion');
    stored.counter = v.authenticationInfo.newCounter; stored.lastUsedAt = this.now(); this.store.save();
    const ticket = this.tickets.mint({ credentialId: stored.id, device: stored.name });
    const sealed = await sealBox({ privateKey: state.eph.privateKey, peerPub: phonePub, context: challenge }, JSON.stringify({ tid: ticket.tid, k: toB64u(ticket.key), cid: stored.id }));
    return { credentialId: stored.id, sealed: toB64u(sealed) };
  }
  flush() { return this.store.tail; }
}
