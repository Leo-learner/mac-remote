// Terminal sessions: PTY + headless xterm parser with 3ms output coalescing and flow control.
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const encoder = new TextEncoder();
const INTEGRATION_SRC = fileURLToPath(new URL('./shell/zsh', import.meta.url));
const INTEGRATION_FILES = ['.zshenv', '.zprofile', '.zshrc', 'remote-term.zsh'];
const isAscii = (p) => /^[\x20-\x7e]+$/.test(p);

export const LIMITS = {
  sessions: 12, scrollback: 5000, snapshotLines: 1000, cols: [10, 500], rows: [4, 200],
  flowHigh: 512 * 1024, flowLow: 64 * 1024, parseHigh: 4 * 1024 * 1024, parseLow: 512 * 1024,
};

let terminalModules = null;
const loadTerminalModules = () => (terminalModules ??= Promise.all([
  import('@xterm/headless'), import('@xterm/addon-serialize'), import('@xterm/addon-unicode11'), import('node-pty'),
]).then(([h, s, u, p]) => ({
  Terminal: h.default.Terminal, SerializeAddon: s.SerializeAddon, Unicode11Addon: u.Unicode11Addon, spawn: p.default.spawn,
})));

export function installIntegration(target) {
  if (!isAscii(target)) throw new Error('the zsh integration directory must be an ASCII path');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const name of INTEGRATION_FILES) {
    const src = readFileSync(join(INTEGRATION_SRC, name)), dst = join(target, name);
    let cur = null; try { cur = readFileSync(dst); } catch {}
    if (!cur?.equals(src)) writeFileSync(dst, src, { mode: 0o600 });
  }
  return target;
}

export class SessionError extends Error {
  constructor(code, message = code) { super(message); this.code = code; }
}

const clamp = (v, [lo, hi], fb) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fb; };
const clip = (t, n) => String(t ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, n);
const decodePct = (t) => { try { return decodeURIComponent(t); } catch { return null; } };
const cwdFromOsc7 = (d) => { const m = /^file:\/\/[^/]*(\/.*)$/.exec(d); const p = m && decodePct(m[1]); return p && isAbsolute(p) ? p : null; };
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

export class Subscription {
  constructor(session, sink, { lines = LIMITS.snapshotLines } = {}) {
    Object.assign(this, { session, sink, lines: clamp(lines, [0, LIMITS.scrollback], LIMITS.snapshotLines), state: 'idle', sent: 0, acked: 0, queue: [], queued: 0, overflow: false });
  }
  sync() {
    if (this.state === 'closed') return;
    this.session.flushOut();
    this.state = 'syncing'; this.queue = []; this.queued = 0; this.overflow = false;
    this.session.term.write('', () => {
      if (this.state !== 'syncing') return;
      if (this.overflow) return this.sync();
      const screen = encoder.encode(this.session.serializer.serialize({ scrollback: this.lines }));
      this.sent += screen.length;
      this.sink.snapshot(screen, { cols: this.session.cols, rows: this.session.rows });
      const queued = this.queue; this.queue = []; this.queued = 0; this.state = 'live';
      for (const chunk of queued) this.push(chunk);
    });
  }
  push(chunk) {
    if (this.state === 'live') {
      if (this.sent - this.acked + chunk.length > LIMITS.flowHigh) { this.state = 'stalled'; return; }
      this.sent += chunk.length; this.sink.output(chunk);
    } else if (this.state === 'syncing' && !this.overflow) {
      this.queue.push(chunk); this.queued += chunk.length;
      if (this.queued > LIMITS.flowHigh) { this.overflow = true; this.queue = []; this.queued = 0; }
    }
  }
  ack(count) {
    if (!Number.isSafeInteger(count) || count < this.acked || count > this.sent) return;
    this.acked = count;
    if (this.state === 'stalled' && this.sent - this.acked <= LIMITS.flowLow) this.sync();
  }
  close() { this.state = 'closed'; this.queue = []; this.session.subscriptions.delete(this); }
}

export class Session extends EventEmitter {
  constructor({ id, shell, args, cwd, env, cols, rows, scrollback, modules, spawn = modules.spawn }) {
    super();
    const now = Date.now();
    Object.assign(this, {
      id, name: '', title: '', cwd, cols, rows, createdAt: now, lastOutputAt: now, lastInputAt: 0,
      command: null, lastCommand: null, pendingCommand: null, exit: null, subscriptions: new Set(),
      promptMarker: null, parsePending: 0, parsePaused: false, changeTimer: null, activityTimer: null,
      killTimer: null, outTimer: null, outBuf: '', disposed: false,
    });
    this.term = new modules.Terminal({ cols, rows, scrollback, allowProposedApi: true });
    this.term.loadAddon(new modules.Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.serializer = new modules.SerializeAddon();
    this.term.loadAddon(this.serializer);
    this.watchTerminal();
    try { this.pty = spawn(shell, args, { name: 'xterm-256color', cols, rows, cwd, env, encoding: 'utf8' }); }
    catch (e) { this.term.dispose(); throw new SessionError('spawn-failed', e.message); }
    this.pid = this.pty.pid;
    this.pty.onData((d) => this.output(d));
    this.pty.onExit(({ exitCode, signal }) => this.exited(exitCode, signal));
  }

  watchTerminal() {
    const { term } = this;
    term.onTitleChange((t) => { this.title = clip(t, 120); this.changed(); });
    term.onBell(() => this.emit('bell'));
    term.parser.registerOscHandler(7, (d) => { const c = cwdFromOsc7(d); if (c && c !== this.cwd) { this.cwd = c; this.changed(); } return true; });
    term.parser.registerOscHandler(133, (d) => { this.mark(d); return true; });
    term.parser.registerOscHandler(6973, (d) => { if (d.startsWith('cmd;')) this.pendingCommand = clip(decodePct(d.slice(4)) ?? '', 200); return true; });
    term.parser.registerOscHandler(9, (d) => { if (!/^\d+;/.test(d)) this.emit('notify', { title: '', body: clip(d, 300) }); return true; });
    term.parser.registerOscHandler(777, (d) => { const [k, t = '', ...b] = d.split(';'); if (k === 'notify') this.emit('notify', { title: clip(t, 120), body: clip(b.join(';'), 300) }); return true; });
  }

  mark(data) {
    const [kind, val] = data.split(';');
    if (kind === 'A' && this.term.buffer.active.type === 'normal') { this.promptMarker?.dispose(); this.promptMarker = this.term.registerMarker(0) ?? null; }
    else if (kind === 'C') { this.command = { text: this.pendingCommand ?? '', startedAt: Date.now() }; this.pendingCommand = null; this.changed(); this.emit('command-start', this.command); }
    else if (kind === 'D' && this.command) {
      const code = Number.parseInt(val, 10);
      this.lastCommand = { ...this.command, exitCode: Number.isFinite(code) ? code : null, durationMs: Date.now() - this.command.startedAt };
      this.command = null; this.changed(); this.emit('command-end', this.lastCommand);
    }
  }

  flushOut() {
    if (this.outTimer) { clearTimeout(this.outTimer); this.outTimer = null; }
    if (!this.outBuf || !this.subscriptions.size) { this.outBuf = ''; return; }
    const chunk = encoder.encode(this.outBuf); this.outBuf = '';
    for (const sub of this.subscriptions) sub.push(chunk);
  }

  output(data) {
    if (this.disposed) return;
    this.lastOutputAt = Date.now(); this.parsePending += data.length;
    this.term.write(data, () => {
      this.parsePending -= data.length;
      if (this.parsePaused && this.parsePending < LIMITS.parseLow) { this.parsePaused = false; this.pty.resume(); }
    });
    if (!this.parsePaused && this.parsePending > LIMITS.parseHigh) { this.parsePaused = true; this.pty.pause(); }
    if (this.subscriptions.size) {
      this.outBuf += data;
      if (this.outBuf.length >= 16_384) this.flushOut();
      else if (!this.outTimer) (this.outTimer = setTimeout(() => this.flushOut(), 3)).unref?.();
    }
    if (!this.activityTimer) (this.activityTimer = setTimeout(() => { this.activityTimer = null; this.changed(); }, 1000)).unref?.();
  }

  exited(code, signal) {
    this.flushOut(); this.exit = { code, signal: signal || null, at: Date.now() }; this.command = null;
    if (!this.disposed) this.term.write('', () => { this.changed(); this.emit('exit', this.exit); });
  }
  changed() { if (!this.changeTimer) (this.changeTimer = setTimeout(() => { this.changeTimer = null; this.emit('changed'); }, 250)).unref?.(); }
  attach(sink, options) { const s = new Subscription(this, sink, options); this.subscriptions.add(s); s.sync(); return s; }
  write(input) { if (this.exit) return false; this.lastInputAt = Date.now(); this.pty.write(input); return true; }
  resize(cols, rows) {
    const nc = clamp(cols, LIMITS.cols, this.cols), nr = clamp(rows, LIMITS.rows, this.rows);
    if (nc === this.cols && nr === this.rows) return false;
    this.cols = nc; this.rows = nr;
    if (!this.exit) { try { this.pty.resize(nc, nr); } catch {} }
    this.term.resize(nc, nr); this.emit('resize', { cols: nc, rows: nr }); this.changed();
    return true;
  }
  rename(name) { this.name = clip(name, 60).trim(); this.changed(); }
  kill() {
    if (this.exit) return;
    try { this.pty.kill('SIGHUP'); } catch {}
    clearTimeout(this.killTimer);
    (this.killTimer = setTimeout(() => { if (!this.exit) try { process.kill(this.pid, 'SIGKILL'); } catch {} }, 3000)).unref?.();
  }
  foreground() { if (this.exit) return null; try { return this.pty.process || null; } catch { return null; } }
  preview() {
    const buf = this.term.buffer.active, pLine = buf.type === 'normal' && !this.command ? this.promptMarker?.line : undefined;
    for (let y = Number.isInteger(pLine) && pLine >= 0 ? pLine - 1 : buf.baseY + buf.cursorY, seen = 0; y >= 0 && seen < 200; y -= 1, seen += 1) {
      const text = buf.getLine(y)?.translateToString(true).trim();
      if (text) return text.slice(0, 200);
    }
    return '';
  }
  summary() {
    return {
      id: this.id, name: this.name, title: this.title, cwd: this.cwd, process: this.foreground(), cols: this.cols, rows: this.rows,
      createdAt: this.createdAt, lastOutputAt: this.lastOutputAt, lastInputAt: this.lastInputAt, command: this.command, lastCommand: this.lastCommand, exit: this.exit, preview: this.preview(),
    };
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; clearTimeout(this.outTimer); this.outBuf = '';
    for (const s of [...this.subscriptions]) s.close();
    clearTimeout(this.changeTimer); clearTimeout(this.activityTimer); clearTimeout(this.killTimer);
    this.promptMarker?.dispose(); this.term.dispose();
  }
}

export class SessionManager extends EventEmitter {
  constructor({ shell = userInfo().shell || '/bin/zsh', env = process.env, integrationDir = join(tmpdir(), 'remote-term', 'zsh'),
    maxSessions = LIMITS.sessions, scrollback = LIMITS.scrollback, spawn, log = () => {} } = {}) {
    super();
    Object.assign(this, { shell, baseEnv: env, home: env.HOME || homedir(), integrationDir, log, integrationProblem: null, maxSessions, scrollback, spawn, sessions: new Map(), changeTimer: null, disposed: false });
  }
  envFor() {
    const env = {};
    for (const [k, v] of Object.entries(this.baseEnv)) if (!/^(REMOTE_TERM_|MAC_REMOTE_|npm_|RT_)/.test(k) && !['NODE_OPTIONS', 'INIT_CWD', 'ZDOTDIR'].includes(k)) env[k] = v;
    const user = userInfo().username, userZ = this.baseEnv.ZDOTDIR || this.home;
    Object.assign(env, { TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'remote-term', TERM_PROGRAM_VERSION: '0.2.0', LANG: this.baseEnv.LANG || 'en_US.UTF-8', SHELL: this.shell, HOME: this.home, USER: this.baseEnv.USER || user, LOGNAME: this.baseEnv.LOGNAME || user });
    let problem = null;
    if (this.integrationDir && basename(this.shell) === 'zsh') {
      if (!isAscii(userZ)) problem = `ZDOTDIR or HOME is not an ASCII path: ${userZ}`;
      else { try { env.ZDOTDIR = installIntegration(this.integrationDir); env.RT_USER_ZDOTDIR = userZ; } catch (e) { delete env.ZDOTDIR; problem = e.message; } }
    }
    if (problem && problem !== this.integrationProblem) this.log('integration-disabled', { reason: problem });
    this.integrationProblem = problem;
    if (!env.ZDOTDIR && this.baseEnv.ZDOTDIR) env.ZDOTDIR = this.baseEnv.ZDOTDIR;
    return env;
  }
  async create({ cols = 80, rows = 24, cwd } = {}) {
    const modules = await loadTerminalModules();
    if (this.disposed) throw new SessionError('stopping');
    if (this.sessions.size >= this.maxSessions) throw new SessionError('too-many-sessions');
    let id; do id = randomBytes(6).toString('base64url'); while (this.sessions.has(id));
    const session = new Session({
      id, shell: this.shell, args: ['-l'], cwd: (typeof cwd === 'string' && isAbsolute(cwd) && isDir(cwd)) ? cwd : this.home,
      env: this.envFor(), cols: clamp(cols, LIMITS.cols, 80), rows: clamp(rows, LIMITS.rows, 24), scrollback: this.scrollback, modules, spawn: this.spawn,
    });
    this.sessions.set(id, session); session.on('changed', () => this.changed());
    for (const ev of ['bell', 'notify', 'command-start', 'command-end', 'exit', 'resize']) session.on(ev, (d) => this.emit(ev, session, d));
    this.changed();
    return session;
  }
  get(id) { return this.sessions.get(id) ?? null; }
  list() { return [...this.sessions.values()].map((s) => s.summary()); }
  remove(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    if (s.exit) s.dispose(); else { s.once('exit', () => s.dispose()); s.kill(); }
    this.emit('removed', s); this.changed();
    return true;
  }
  changed() { if (!this.changeTimer) (this.changeTimer = setTimeout(() => { this.changeTimer = null; this.emit('list', this.list()); }, 200)).unref?.(); }
  dispose() { this.disposed = true; clearTimeout(this.changeTimer); for (const s of this.sessions.values()) { s.kill(); s.dispose(); } this.sessions.clear(); }
}
