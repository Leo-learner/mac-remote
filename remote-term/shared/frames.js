// Wire framing for phone <-> relay <-> agent WebSockets.
import { bytes, concat, decoder, encoder } from './bytes.js';

export const OUTER = { HANDSHAKE: 0, SEALED: 1 };
export const OP = { CONTROL: 1, OUTPUT: 2, INPUT: 3, SNAPSHOT: 4 };
export const LIMITS = { phoneFrame: 256 * 1024, inputChunk: 32 * 1024, controlJson: 64 * 1024 };

export const outer = (type, payload) => concat([type], payload);
export const handshakeFrame = (msg) => outer(OUTER.HANDSHAKE, encoder.encode(JSON.stringify(msg)));
export const controlFrame = (msg) => concat([OP.CONTROL], encoder.encode(JSON.stringify(msg)));

export function parseOuter(frame) {
  const d = bytes(frame);
  if (d.length < 1) return null;
  if (d[0] === OUTER.HANDSHAKE) {
    try { return { type: OUTER.HANDSHAKE, message: JSON.parse(decoder.decode(d.subarray(1))) }; } catch { return null; }
  }
  return d[0] === OUTER.SEALED ? { type: OUTER.SEALED, payload: d.subarray(1) } : null;
}

export function dataFrame(op, channel, payload) {
  const p = typeof payload === 'string' ? encoder.encode(payload) : bytes(payload);
  const out = new Uint8Array(5 + p.length);
  out[0] = op;
  new DataView(out.buffer).setUint32(1, channel >>> 0);
  out.set(p, 5);
  return out;
}

export function parseInner(frame) {
  const d = bytes(frame);
  if (d.length < 1) return null;
  const op = d[0];
  if (op === OP.CONTROL) {
    if (d.length - 1 > LIMITS.controlJson) return null;
    try {
      const message = JSON.parse(decoder.decode(d.subarray(1)));
      return message && typeof message === 'object' && typeof message.t === 'string' ? { op, message } : null;
    } catch { return null; }
  }
  if ((op === OP.OUTPUT || op === OP.INPUT || op === OP.SNAPSHOT) && d.length >= 5) {
    return { op, channel: new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(1), data: d.subarray(5) };
  }
  return null;
}

export function linkFrame(linkId, payload) {
  const p = bytes(payload);
  const out = new Uint8Array(4 + p.length);
  new DataView(out.buffer).setUint32(0, linkId >>> 0);
  out.set(p, 4);
  return out;
}

export function parseLinkFrame(frame) {
  const d = bytes(frame);
  return d.length >= 5 ? { linkId: new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(0), payload: d.subarray(4) } : null;
}
