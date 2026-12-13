// Single-user authentication: scrypt password hash, TOTP (RFC 6238), plus shared sessions/throttle.
import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
export { SessionStore as Sessions, Throttle as LoginThrottle, failureDelayMs as loginDelayMs } from '../shared/relay-core.js';

const SCRYPT = { N: 2 ** 15, r: 8, p: 1 };
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const scryptAsync = (pw, salt, len, p) => new Promise((res, rej) =>
  scrypt(pw, salt, len, { ...p, maxmem: 128 << 20 }, (e, k) => (e ? rej(e) : res(k))));

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(String(password).normalize('NFKC'), salt, 32, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join(':');
}

export async function verifyPassword(password, stored) {
  const [scheme, N, r, p, salt, hash] = String(stored).split(':');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length,
    { N: Number(N), r: Number(r), p: Number(p) });
  return timingSafeEqual(actual, expected);
}

export function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const byte of buf) {
    val = (val << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += BASE32[(val >>> (bits - 5)) & 31]; bits -= 5; }
    val &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32[(val << (5 - bits)) & 31] : out;
}

export function base32Decode(text) {
  let bits = 0, val = 0;
  const out = [];
  for (const ch of String(text).toUpperCase().replace(/[\s=-]/g, '')) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new Error('invalid base32 character');
    val = ((val << 5) | idx) & 0xffff;
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

export function totpAt(secretBase32, counter, digits = 6) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', base32Decode(secretBase32)).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  return String((mac.readUInt32BE(off) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

export function checkTotp(secretBase32, code, { now = Date.now(), window = 1, lastCounter = -1 } = {}) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const cur = Math.floor(now / 30_000);
  const target = Buffer.from(code);
  for (let c = cur - window; c <= cur + window; c += 1) {
    if (c > lastCounter && timingSafeEqual(Buffer.from(totpAt(secretBase32, c)), target)) return c;
  }
  return null;
}
