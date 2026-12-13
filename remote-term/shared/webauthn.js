// Zero-dependency WebAuthn registration & authentication verification using node:crypto.
// Compatible with existing CBOR COSE_Key publicKey blobs stored by @simplewebauthn/server.
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

const FLAG = { UP: 0x01, UV: 0x04, BS: 0x10, AT: 0x40 };
const sha256 = (data) => createHash('sha256').update(data).digest();
const fromB64u = (s) => { if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('bad base64url'); return Buffer.from(s, 'base64url'); };

export function decodeCbor(buf, offset = 0) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let i = offset;
  const need = (n) => { if (i + n > b.length) throw new Error('truncated cbor'); };
  const len = (ai) => {
    if (ai < 24) return ai;
    if (ai === 24) { need(1); return b[i++]; }
    if (ai === 25) { need(2); const v = b.readUInt16BE(i); i += 2; return v; }
    if (ai === 26) { need(4); const v = b.readUInt32BE(i); i += 4; return v; }
    if (ai === 27) { need(8); const v = Number(b.readBigUInt64BE(i)); i += 8; return v; }
    throw new Error(`unsupported cbor ai ${ai}`);
  };
  const read = () => {
    need(1);
    const head = b[i++], major = head >> 5, ai = head & 0x1f;
    if (major === 0) return len(ai);
    if (major === 1) return -1 - len(ai);
    if (major === 2) { const n = len(ai); need(n); const v = b.subarray(i, i + n); i += n; return v; }
    if (major === 3) { const n = len(ai); need(n); const v = b.toString('utf8', i, i + n); i += n; return v; }
    if (major === 4) { const n = len(ai), a = []; for (let k = 0; k < n; k++) a.push(read()); return a; }
    if (major === 5) { const n = len(ai), m = new Map(); for (let k = 0; k < n; k++) m.set(read(), read()); return m; }
    if (major === 6) { len(ai); return read(); }
    if (major === 7) { if (ai >= 25 && ai <= 27) need(1 << (ai - 24)), i += 1 << (ai - 24); return ai === 20 ? false : ai === 21 ? true : null; }
    throw new Error(`unsupported cbor major ${major}`);
  };
  return { value: read(), next: i };
}

function coseToPublicKey(coseBytes) {
  const { value: m } = decodeCbor(coseBytes);
  if (!(m instanceof Map)) throw new Error('bad cose key');
  const kty = m.get(1), alg = m.get(3);
  if (kty === 2 && alg === -7 && m.get(-1) === 1) {
    const x = m.get(-2), y = m.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error('bad ec key');
    return { alg: 'ES256', key: createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') } }) };
  }
  if (kty === 3 && alg === -257) {
    const n = m.get(-1), e = m.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('bad rsa key');
    return { alg: 'RS256', key: createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') } }) };
  }
  throw new Error(`unsupported cose key kty=${kty} alg=${alg}`);
}

function checkClientData(b64, { type, expectedChallenge, expectedOrigin }) {
  const raw = fromB64u(b64), data = JSON.parse(raw.toString('utf8'));
  if (data.type !== type) throw new Error('bad clientData type');
  if (data.challenge !== expectedChallenge) throw new Error('challenge mismatch');
  if (data.origin !== expectedOrigin) throw new Error('origin mismatch');
  if (data.crossOrigin === true) throw new Error('cross-origin not allowed');
  return raw;
}

function checkAuthData(authData, expectedRPID, requireUV) {
  if (!Buffer.isBuffer(authData) || authData.length < 37) throw new Error('short authData');
  if (!timingSafeEqual(authData.subarray(0, 32), sha256(expectedRPID))) throw new Error('rpId mismatch');
  const flags = authData[32];
  if (!(flags & FLAG.UP)) throw new Error('user not present');
  if (requireUV && !(flags & FLAG.UV)) throw new Error('user not verified');
  return { flags, counter: authData.readUInt32BE(33) };
}

export async function verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin, expectedRPID, requireUserVerification = true }) {
  if (!response?.response) throw new Error('missing response');
  checkClientData(response.response.clientDataJSON, { type: 'webauthn.create', expectedChallenge, expectedOrigin });
  const att = decodeCbor(fromB64u(response.response.attestationObject)).value;
  if (!(att instanceof Map)) throw new Error('bad attestationObject');
  const authData = att.get('authData'), { flags, counter } = checkAuthData(authData, expectedRPID, requireUserVerification);
  if (!(flags & FLAG.AT) || authData.length < 55) throw new Error('missing attested credential data');
  const idLen = authData.readUInt16BE(53);
  if (55 + idLen >= authData.length) throw new Error('bad credential id length');
  const credId = authData.subarray(55, 55 + idLen), coseStart = 55 + idLen;
  const publicKey = new Uint8Array(authData.subarray(coseStart, decodeCbor(authData, coseStart).next));
  coseToPublicKey(publicKey);
  const id = Buffer.from(credId).toString('base64url');
  if (response.id && response.id !== id) throw new Error('credential id mismatch');
  return { verified: true, registrationInfo: { credentialBackedUp: Boolean(flags & FLAG.BS), credential: { id, publicKey, counter, transports: Array.isArray(response.response.transports) ? response.response.transports : [] } } };
}

export async function verifyAuthenticationResponse({ response, expectedChallenge, expectedOrigin, expectedRPID, credential, requireUserVerification = true }) {
  if (!response?.response || !credential?.publicKey) throw new Error('missing auth inputs');
  const clientDataRaw = checkClientData(response.response.clientDataJSON, { type: 'webauthn.get', expectedChallenge, expectedOrigin });
  const authData = fromB64u(response.response.authenticatorData), { counter: newCounter } = checkAuthData(authData, expectedRPID, requireUserVerification);
  const prev = Number(credential.counter) || 0;
  if ((prev > 0 || newCounter > 0) && newCounter <= prev) throw new Error('counter did not increase');
  const sig = fromB64u(response.response.signature), signed = Buffer.concat([authData, sha256(clientDataRaw)]), { alg, key } = coseToPublicKey(credential.publicKey);
  const ok = alg === 'ES256' && sig.length === 64 ? verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, sig) : verify('sha256', signed, key, sig);
  return { verified: Boolean(ok), authenticationInfo: { newCounter } };
}
