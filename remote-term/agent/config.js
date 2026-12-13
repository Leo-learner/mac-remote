// Agent config & atomic JSON store.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const STATE_DIR = process.env.REMOTE_TERM_HOME || process.env.REMOTE_TERM_DIR || join(homedir(), 'Library', 'Application Support', 'RemoteTerm');
export const paths = {
  dir: STATE_DIR,
  config: process.env.REMOTE_TERM_CONFIG || join(STATE_DIR, 'agent.json'),
  credentials: join(STATE_DIR, 'credentials.json'),
  tickets: join(STATE_DIR, 'tickets.json'),
  push: join(STATE_DIR, 'push.json'),
  zsh: join(STATE_DIR, 'zsh'),
};

export async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

export async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

export class JsonFile {
  constructor(file, fallback) { this.file = file; this.fallback = fallback; this.value = null; this.tail = Promise.resolve(); }
  async load() { this.value = await readJson(this.file, structuredClone(this.fallback)); return this.value; }
  save() {
    const snap = structuredClone(this.value);
    this.tail = this.tail.then(() => writeJson(this.file, snap)).catch(() => {});
    return this.tail;
  }
}

export function checkConfig(raw) {
  if (!raw || typeof raw.relayUrl !== 'string' || typeof raw.deviceToken !== 'string' || raw.deviceToken.length < 16) {
    throw new Error('config needs relayUrl and deviceToken (run node agent/setup.js)');
  }
  const relay = new URL(raw.relayUrl);
  if (relay.protocol !== 'wss:' && relay.protocol !== 'ws:') throw new Error('relayUrl must be ws:// or wss://');
  const originUrl = new URL(raw.origin || `${relay.protocol === 'wss:' ? 'https:' : 'http:'}//${relay.host}`);
  if (originUrl.protocol !== 'https:' && originUrl.hostname !== 'localhost') {
    throw new Error('origin must be https:// (http:// is allowed for localhost only)');
  }
  return {
    relayUrl: raw.relayUrl,
    deviceToken: raw.deviceToken,
    origin: originUrl.origin,
    rpId: originUrl.hostname,
    pushProxy: typeof raw.pushProxy === 'string' && raw.pushProxy ? raw.pushProxy : undefined,
  };
}

export async function loadConfig() {
  try { return checkConfig(JSON.parse(await readFile(paths.config, 'utf8'))); }
  catch (e) {
    if (e.code === 'ENOENT') throw new Error(`missing ${paths.config} (run node agent/setup.js <relay-url>)`);
    throw e;
  }
}
