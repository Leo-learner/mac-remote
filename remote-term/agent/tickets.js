// Session tickets: 12h idle timeout -> Face ID again; daily use stays silent.
import { randomBytes } from 'node:crypto';
import { JsonFile } from './config.js';

export const IDLE_LIMIT_MS = 12 * 3600_000;
export const ticketStillValid = (ticket, now) => now - ticket.lastUsedAt < IDLE_LIMIT_MS;

export class TicketStore {
  constructor({ file, now = Date.now, policy = ticketStillValid, maxTickets = 20 }) {
    this.store = new JsonFile(file, { tickets: [] });
    this.now = now; this.policy = policy; this.maxTickets = maxTickets;
  }
  async load() { const v = await this.store.load(); if (!Array.isArray(v.tickets)) v.tickets = []; return this; }
  get tickets() { return this.store.value.tickets; }

  mint({ credentialId, device = '' }) {
    const at = this.now();
    const t = { tid: randomBytes(16).toString('base64url'), key: randomBytes(32).toString('base64url'), credentialId, device: String(device).slice(0, 40), createdAt: at, lastUsedAt: at };
    this.tickets.push(t);
    while (this.tickets.length > this.maxTickets) this.tickets.shift();
    this.store.save();
    return { tid: t.tid, key: Buffer.from(t.key, 'base64url'), credentialId };
  }

  use(tid) {
    const idx = this.tickets.findIndex((t) => t.tid === tid);
    if (idx === -1) return null;
    const t = this.tickets[idx];
    const at = this.now();
    let valid = false;
    try { valid = this.policy({ ...t }, at) === true; } catch { valid = false; }
    if (!valid) { this.tickets.splice(idx, 1); this.store.save(); return null; }
    t.lastUsedAt = at;
    this.store.save();
    return { tid: t.tid, key: Buffer.from(t.key, 'base64url'), credentialId: t.credentialId, device: t.device };
  }

  touch(tid) {
    const t = this.tickets.find((i) => i.tid === tid);
    if (!t) return false;
    t.lastUsedAt = this.now();
    this.store.save();
    return true;
  }

  revoke(tid) {
    const n = this.tickets.length;
    this.store.value.tickets = this.tickets.filter((t) => t.tid !== tid);
    if (this.tickets.length !== n) this.store.save();
  }

  revokeCredential(credentialId) {
    const n = this.tickets.length;
    this.store.value.tickets = this.tickets.filter((t) => t.credentialId !== credentialId);
    if (this.tickets.length !== n) this.store.save();
  }

  flush() { return this.store.tail; }
}
