// Software P-256 passkey for WebAuthn tests.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (d) => createHash('sha256').update(d).digest();
const FLAG = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 };

function head(major, v) {
  if (v < 24) return Buffer.from([(major << 5) | v]);
  if (v < 256) return Buffer.from([(major << 5) | 24, v]);
  const b = Buffer.alloc(v < 65536 ? 3 : 5); b[0] = (major << 5) | (v < 65536 ? 25 : 26);
  v < 65536 ? b.writeUInt16BE(v, 1) : b.writeUInt32BE(v, 1); return b;
}

export function cbor(v) {
  if (Number.isInteger(v)) return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (typeof v === 'string') { const t = Buffer.from(v, 'utf8'); return Buffer.concat([head(3, t.length), t]); }
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, val]) => [cbor(k), cbor(val)])]);
  throw new TypeError(`cbor: ${typeof v}`);
}

export class SoftPasskey {
  constructor({ rpId, origin }) {
    this.rpId = rpId; this.origin = origin;
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey; this.jwk = publicKey.export({ format: 'jwk' });
    this.credentialId = randomBytes(20); this.userHandle = null; this.flags = FLAG.UP | FLAG.UV | FLAG.BE | FLAG.BS;
  }
  get id() { return b64u(this.credentialId); }
  coseKey() { return cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(this.jwk.x, 'base64url')], [-3, Buffer.from(this.jwk.y, 'base64url')]])); }
  authData({ attested, flags = this.flags, rpId = this.rpId }) {
    const parts = [sha256(rpId), Buffer.from([attested ? flags | FLAG.AT : flags]), Buffer.alloc(4)];
    if (attested) { const l = Buffer.alloc(2); l.writeUInt16BE(this.credentialId.length); parts.push(Buffer.alloc(16), l, this.credentialId, this.coseKey()); }
    return Buffer.concat(parts);
  }
  clientData(type, challenge, origin = this.origin) { return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })); }
  create(options, { origin, flags } = {}) {
    this.userHandle = options.user?.id ?? null;
    const clientDataJSON = this.clientData('webauthn.create', options.challenge, origin);
    const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData({ attested: true, flags, rpId: options.rp?.id ?? this.rpId })]]));
    return { id: this.id, rawId: this.id, type: 'public-key', response: { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(attestationObject), transports: ['internal', 'hybrid'] }, clientExtensionResults: {}, authenticatorAttachment: 'platform' };
  }
  get(options, { origin, flags, signWith } = {}) {
    const clientDataJSON = this.clientData('webauthn.get', options.challenge, origin);
    const authenticatorData = this.authData({ attested: false, flags, rpId: options.rpId ?? this.rpId });
    const signature = sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), signWith ?? this.privateKey);
    return { id: this.id, rawId: this.id, type: 'public-key', response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authenticatorData), signature: b64u(signature), userHandle: this.userHandle ?? undefined }, clientExtensionResults: {}, authenticatorAttachment: 'platform' };
  }
}
