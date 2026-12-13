// Byte helpers shared by browser, relay, and agent.
export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export function bytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === 'string') return encoder.encode(input);
  if (Array.isArray(input)) return Uint8Array.from(input);
  throw new TypeError('expected bytes');
}

export function concat(...parts) {
  const list = parts.map(bytes);
  const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of list) { out.set(p, off); off += p.length; }
  return out;
}

export function toB64u(input) {
  const d = bytes(input);
  let bin = '';
  for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode(...d.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64u(text, expectedLength) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new TypeError('invalid base64url');
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  if (expectedLength !== undefined && out.length !== expectedLength) throw new TypeError(`expected ${expectedLength} bytes, got ${out.length}`);
  return out;
}

export const randomBytes = (length) => globalThis.crypto.getRandomValues(new Uint8Array(length));
