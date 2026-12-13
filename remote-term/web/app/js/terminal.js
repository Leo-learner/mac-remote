// xterm.js view (Catppuccin Mocha, touch scroll + momentum, pinch zoom) & soft KeyBar.
import { Unicode11Addon } from '../vendor/addon-unicode11.mjs';
import { WebglAddon } from '../vendor/addon-webgl.mjs';
import { Terminal } from '../vendor/xterm.mjs';
import { KEYS, cursorKey, withModifiers } from './keys.js';

export const MOCHA = {
  background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', cursorAccent: '#1e1e2e', selectionBackground: '#585b70', selectionForeground: '#cdd6f4',
  black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af', blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#a6adc8',
  brightBlack: '#585b70', brightRed: '#f37799', brightGreen: '#89d88b', brightYellow: '#ebd391', brightBlue: '#74a8fc', brightMagenta: '#f2aede', brightCyan: '#6bd7ca', brightWhite: '#bac2de',
};
export const FONT_SIZES = { min: 9, max: 24 };
const RIS = new Uint8Array([0x1b, 0x63]), clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

export class TerminalView extends EventTarget {
  constructor(host, { fontSize = 13, renderer = 'dom' } = {}) {
    super(); this.host = host;
    this.term = new Terminal({ fontFamily: 'Menlo, "SF Mono", ui-monospace, "PingFang SC", monospace', fontSize: clamp(fontSize, FONT_SIZES.min, FONT_SIZES.max), lineHeight: 1.1, theme: MOCHA, cursorBlink: true, scrollback: 3000, allowProposedApi: true, macOptionIsMeta: true, smoothScrollDuration: 0, rescaleOverlappingGlyphs: true });
    this.term.loadAddon(new Unicode11Addon()); this.term.unicode.activeVersion = '11'; this.term.open(host);
    if (renderer === 'webgl') this.enableWebgl();
    this.term.parser.registerOscHandler(133, (d) => {
      if (d.startsWith('C')) { this.outputStart?.dispose(); this.outputStart = this.term.registerMarker(0); }
      else if (d.startsWith('D') && this.outputStart) { this.lastOutput?.start.dispose(); this.lastOutput?.end.dispose(); this.lastOutput = { start: this.outputStart, end: this.term.registerMarker(0) }; this.outputStart = null; }
      return false;
    });
    this.term.onData((d) => this.emit('input', d)); this.term.onBinary((d) => this.emit('input', d));
    this.term.onBell(() => this.emit('bell')); this.term.onScroll(() => this.emit('scroll', { atBottom: this.atBottom }));
    this.term.onCursorMove(() => this.emit('cursor')); this.term.onWriteParsed(() => { if (!this.atBottom) this.emit('scroll', { atBottom: false, output: true }); });
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  enableWebgl() { try { const gl = new WebglAddon(); gl.onContextLoss(() => { gl.dispose(); setTimeout(() => this.enableWebgl(), 300); }); this.term.loadAddon(gl); } catch {} }
  fit() {
    const cell = this.term._core?._renderService?.dimensions?.css?.cell;
    if (!cell?.width || !cell?.height) return null;
    const cols = Math.max(20, Math.floor(this.host.clientWidth / cell.width)), rows = Math.max(5, Math.floor(this.host.clientHeight / cell.height));
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
    return { cols, rows };
  }
  get size() { return { cols: this.term.cols, rows: this.term.rows }; }
  get fontSize() { return this.term.options.fontSize; }
  set fontSize(s) { this.term.options.fontSize = clamp(Math.round(s), FONT_SIZES.min, FONT_SIZES.max); }
  get cursorRow() { const b = this.term.buffer.active; return b.baseY + b.cursorY - b.viewportY; }
  get cellHeight() { return this.term._core?._renderService?.dimensions?.css?.cell?.height || 16; }
  get modes() { return this.term.modes; }
  get atBottom() { const b = this.term.buffer.active; return b.viewportY >= b.baseY; }
  get focused() { return document.activeElement === this.term.textarea; }
  writeSnapshot(bytes, done) { const d = new Uint8Array(2 + bytes.length); d.set(RIS); d.set(bytes, 2); this.lastOutput = null; this.term.write(d, done); }
  writeOutput(b, done) { this.term.write(b, done); }
  reset() { this.term.reset(); }
  paste(t) { this.term.paste(t); }
  scrollToBottom() { this.term.scrollToBottom(); }
  focus() { this.term.focus(); }
  blur() { this.term.blur(); }
  lines(from, to) {
    const buf = this.term.buffer.active, out = [];
    for (let y = Math.max(0, from); y < Math.min(to, buf.length); y += 1) {
      const l = buf.getLine(y); if (!l) continue;
      const t = l.translateToString(true);
      if (l.isWrapped && out.length) out[out.length - 1] += t; else out.push(t);
    }
    return out.join('\n').replace(/\s+$/, '');
  }
  text(max = 3000) { const { length } = this.term.buffer.active; return this.lines(length - max, length); }
  lastOutputText() { const { start, end } = this.lastOutput ?? {}; return start && end && start.line >= 0 && end.line >= 0 ? this.lines(start.line, end.line) : null; }

  attachGestures({ onTap, onLongPress, onZoom, onZoomEnd }) {
    const el = this.host; let touch = null, pinch = null, momentum = 0;
    const stop = (e) => { e.stopPropagation(); if (e.cancelable) e.preventDefault(); };
    el.addEventListener('touchstart', (e) => {
      stop(e); cancelAnimationFrame(momentum);
      if (e.touches.length === 2) { clearTimeout(touch?.longTimer); touch = null; pinch = { spread: spread(e.touches), size: this.fontSize }; return; }
      if (e.touches.length !== 1 || pinch) return;
      const p = e.touches[0];
      touch = { x: p.clientX, y: p.clientY, lastY: p.clientY, moved: false, long: false, acc: 0, samples: [{ y: p.clientY, t: performance.now() }] };
      touch.longTimer = setTimeout(() => { if (touch && !touch.moved) { touch.long = true; onLongPress?.(); } }, 550);
    }, { passive: false, capture: true });
    el.addEventListener('touchmove', (e) => {
      stop(e);
      if (pinch && e.touches.length === 2) return onZoom?.(clamp(Math.round(pinch.size * (spread(e.touches) / pinch.spread)), FONT_SIZES.min, FONT_SIZES.max));
      if (!touch || e.touches.length !== 1) return;
      const p = e.touches[0];
      if (!touch.moved && Math.hypot(p.clientX - touch.x, p.clientY - touch.y) > 8) { touch.moved = true; clearTimeout(touch.longTimer); }
      if (!touch.moved) return;
      const dy = p.clientY - touch.lastY; touch.lastY = p.clientY;
      touch.samples.push({ y: p.clientY, t: performance.now() }); if (touch.samples.length > 5) touch.samples.shift();
      this.scrollByPixels(dy, touch);
    }, { passive: false, capture: true });
    el.addEventListener('touchend', (e) => {
      stop(e);
      if (pinch) { if (e.touches.length < 2) { pinch = null; onZoomEnd?.(); } return; }
      if (!touch) return;
      clearTimeout(touch.longTimer); const ended = touch; touch = null;
      if (ended.long) return;
      if (!ended.moved) return onTap?.();
      if (this.term.buffer.active.type !== 'normal') return;
      const first = ended.samples[0], last = ended.samples.at(-1);
      let v = (last.y - first.y) / Math.max(1, last.t - first.t), prev = performance.now();
      if (Math.abs(v) < 0.25) return;
      const glide = (now) => { const dt = now - prev; prev = now; v *= 0.995 ** dt; this.scrollByPixels(v * dt, ended); if (Math.abs(v) > 0.03 && !(v < 0 && this.atBottom)) momentum = requestAnimationFrame(glide); };
      momentum = requestAnimationFrame(glide);
    }, { passive: false, capture: true });
    el.addEventListener('touchcancel', (e) => { e.stopPropagation(); clearTimeout(touch?.longTimer); touch = null; if (pinch) { pinch = null; onZoomEnd?.(); } }, { capture: true });
  }
  scrollByPixels(dy, s) {
    s.acc += dy; const cell = this.cellHeight, lines = Math.trunc(s.acc / cell);
    if (!lines) return;
    s.acc -= lines * cell;
    if (this.term.buffer.active.type === 'normal') this.term.scrollLines(-lines); else this.emit('alt-scroll', { lines });
  }
}

export class KeyBar extends EventTarget {
  constructor(element, { modes }) {
    super(); this.element = element; this.modes = modes; this.mods = { ctrl: 'off', alt: 'off' }; this.lastTap = { ctrl: 0, alt: 0 };
    element.replaceChildren(...KEYS.map((key) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'key'; b.dataset.key = key.id; b.textContent = key.label;
      let delay = null, interval = null, repeated = false;
      const release = () => { clearTimeout(delay); clearInterval(interval); delay = interval = null; b.classList.remove('pressed'); };
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); b.classList.add('pressed'); repeated = false; if (key.repeat) delay = setTimeout(() => { repeated = true; this.press(key); interval = setInterval(() => this.press(key), 50); }, 380); });
      b.addEventListener('pointerup', () => { const sent = repeated; release(); if (!sent) this.press(key); });
      b.addEventListener('pointercancel', release); b.addEventListener('contextmenu', (e) => e.preventDefault());
      return b;
    }));
    this.sync();
  }
  press(key) {
    navigator.vibrate?.(5);
    if (key.modifier) {
      const now = performance.now(), s = this.mods[key.modifier];
      this.mods[key.modifier] = s === 'locked' ? 'off' : now - this.lastTap[key.modifier] < 350 ? 'locked' : s === 'off' ? 'once' : 'off';
      this.lastTap[key.modifier] = now; return this.sync();
    }
    if (key.action) return this.dispatchEvent(new CustomEvent('action', { detail: { action: key.action } }));
    const mods = this.consume();
    const data = key.cursor ? cursorKey(key.cursor, { ...mods, applicationCursor: this.modes()?.applicationCursorKeysMode === true }) : withModifiers(key.send, mods);
    this.dispatchEvent(new CustomEvent('key', { detail: { data, id: key.id } }));
  }
  consume() {
    const active = { ctrl: this.mods.ctrl !== 'off', alt: this.mods.alt !== 'off' };
    let changed = false;
    for (const k of ['ctrl', 'alt']) if (this.mods[k] === 'once') { this.mods[k] = 'off'; changed = true; }
    if (changed) this.sync();
    return active;
  }
  sync() { for (const k of ['ctrl', 'alt']) this.element.querySelector(`[data-key="${k}"]`)?.setAttribute('data-state', this.mods[k]); }
}
