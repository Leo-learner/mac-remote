// Unified Harbor + Orbit coordinator: persistent TerminalView + lazy Orbit control center + shared 12h lock.
import { encoder } from '/shared/bytes.js';
import { OP } from '/shared/frames.js';
import { describeError, login } from '/lib/auth.js';
import { clearTicket } from '/lib/tickets.js';
import { Connection } from './connection.js';
import { dangerReason } from './danger.js';
import { cursorKey, withModifiers } from './keys.js';
import { createOrbitController } from './orbit.js';
import { $, Compose, closeSheet, confirmDialog, currentSubscription, enablePush, openSheet, pushState, registerWorker, renderSessions, renderSettings, sessionLabel, sheetIsOpen, toast } from './sheets.js';
import { KeyBar, TerminalView } from './terminal.js';

const PREFS_KEY = 'harbor.prefs', LAST_KEY = 'harbor.session', VIEW_KEY = 'harbor.view';
const prefs = { fontSize: 13, compose: false, ...(() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') ?? {}; } catch { return {}; } })() };
const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch {} };

const app = $('#app'), stage = $('#stage'), host = $('#term-host');
const connection = new Connection();
const view = new TerminalView(host, { fontSize: prefs.fontSize, renderer: new URLSearchParams(location.search).get('renderer') === 'webgl' ? 'webgl' : 'dom' });
const keybar = new KeyBar($('#key-bar'), { modes: () => view.modes }), compose = new Compose({ form: $('#compose'), input: $('#compose-input') });

const sessionFromHash = () => { const m = /[#&]s=([\w-]+)/.exec(location.hash); if (m) history.replaceState(null, '', location.pathname); return m?.[1] ?? null; };
const wantedFromPush = sessionFromHash();
const state = {
  sessions: [], current: null, nextChannel: 1, lastSize: null, creating: false, pasting: false,
  wanted: wantedFromPush, mode: wantedFromPush ? 'term' : (localStorage.getItem(VIEW_KEY) === 'control' ? 'control' : 'term'),
  relayLocked: false,
};
const currentSession = () => state.sessions.find((s) => s.id === state.current?.id) ?? null;
const newest = (list) => [...list].sort((a, b) => Math.max(b.lastInputAt, b.lastOutputAt) - Math.max(a.lastInputAt, a.lastOutputAt))[0] ?? null;
let fullStageH = 0, panFrame = 0, fitFrame = 0, resizeTimer = 0, hudTimer = 0;

function showLock(reason) {
  state.relayLocked = true;
  orbit.onLocked();
  $('#lock-message').textContent = reason === 'signed-out' ? '登录已过期' : reason === 'locked' ? '已锁定，请用面容 ID 解锁' : '';
  $('#lock').hidden = false;
}

const orbit = createOrbitController({ onLocked: (r) => showLock(r) });

// ---- view switcher (Terminal stays alive in memory while Control is visible) ----
function setMode(mode) {
  state.mode = mode === 'control' ? 'control' : 'term';
  try { localStorage.setItem(VIEW_KEY, state.mode); } catch {}
  document.documentElement.dataset.view = state.mode;
  for (const b of document.querySelectorAll('#view-switch [data-view]')) b.setAttribute('aria-selected', String(b.dataset.view === state.mode));
  $('#orbit-view').hidden = state.mode !== 'control';
  $('#orbit-station').hidden = state.mode !== 'control';
  if (state.mode === 'control') {
    view.blur(); compose.input.blur();
    orbit.setActive(!state.relayLocked);
  } else {
    orbit.setActive(false);
    layout();
  }
}

document.addEventListener('click', (e) => {
  const sw = e.target.closest('[data-view]');
  if (sw) setMode(sw.dataset.view);
});

// ---- layout ----
function layout() {
  const vp = window.visualViewport, h = vp ? vp.height : window.innerHeight, up = window.innerHeight - h > 120;
  app.style.height = `${Math.round(h)}px`; app.style.transform = vp?.offsetTop ? `translateY(${Math.round(vp.offsetTop)}px)` : '';
  document.documentElement.dataset.keyboard = up ? 'up' : 'down';
  if (state.mode !== 'term') return;
  requestAnimationFrame(() => { if (!up || !fullStageH) fullStageH = stage.clientHeight; host.style.height = `${Math.max(stage.clientHeight, fullStageH) - 4}px`; scheduleFit(); panToCursor(); });
}
function panToCursor() {
  if (state.mode !== 'term') return;
  cancelAnimationFrame(panFrame);
  panFrame = requestAnimationFrame(() => {
    const visible = stage.clientHeight - 4, hidden = host.clientHeight - visible;
    const offset = hidden > 0 && view.atBottom ? Math.min(hidden, Math.max(0, (view.cursorRow + 1) * view.cellHeight + 8 - visible)) : 0;
    host.style.transform = offset ? `translateY(${-Math.round(offset)}px)` : '';
  });
}
function scheduleFit() {
  if (state.mode !== 'term') return;
  cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(() => {
    const size = view.fit();
    if (!size || !state.current || (size.cols === state.lastSize?.cols && size.rows === state.lastSize?.rows)) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { state.lastSize = size; connection.send({ t: 'resize', ch: state.current.ch, cols: size.cols, rows: size.rows }); }, 120);
  });
}
view.addEventListener('cursor', panToCursor);
window.visualViewport?.addEventListener('resize', layout); window.visualViewport?.addEventListener('scroll', layout);
window.addEventListener('resize', layout); new ResizeObserver(scheduleFit).observe(host);

// ---- sessions ----
function attach(id) {
  if (state.current) { clearTimeout(state.current.ackTimer); if (state.current.id !== id) view.reset(); connection.send({ t: 'detach', ch: state.current.ch }); }
  const size = view.fit() ?? view.size;
  state.lastSize = size; state.current = { id, ch: state.nextChannel++, parsed: 0, acked: 0, ackTimer: null };
  try { localStorage.setItem(LAST_KEY, id); } catch {}
  connection.send({ t: 'attach', ch: state.current.ch, id, cols: size.cols, rows: size.rows, lines: 2000 });
  syncFocus(); render();
}
async function createSession(cwd) {
  if (state.creating || connection.state !== 'ready') return;
  state.creating = true; render();
  try { const size = view.fit() ?? view.size; attach((await connection.request({ t: 'create', cols: size.cols, rows: size.rows, cwd })).id); }
  catch (e) { toast(e.code === 'too-many-sessions' ? '会话太多了，先关掉几个' : '没能新建会话', 'error'); }
  finally { state.creating = false; render(); }
}
async function closeSession(s) {
  if (s.command && !s.exit && !(await confirmDialog({ title: '关闭这个会话？', message: `「${s.command.text || '一个命令'}」还在运行，关闭会结束它。`, confirm: '关闭', destructive: true }))) return;
  connection.send({ t: 'close', id: s.id });
}
function render() {
  const s = currentSession();
  $('#title-text').textContent = s ? sessionLabel(s) : connection.state === 'ready' ? '会话' : '连接中…';
  const exited = $('#exited'); exited.hidden = !s?.exit;
  if (s?.exit) exited.querySelector('.exited-text').textContent = s.exit.signal ? `会话已结束（${s.exit.signal}）` : `会话已结束（退出码 ${s.exit.code}）`;
  $('#empty').hidden = !(connection.state === 'ready' && !state.sessions.length && !state.creating);
  if (sheetIsOpen($('#switcher'))) renderSwitcher();
}
const renderSwitcher = () => renderSessions($('#session-list'), {
  sessions: state.sessions, currentId: state.current?.id, user: connection.agent?.user,
  onOpen: (id) => { closeSheet(); if (id !== state.current?.id) attach(id); }, onClose: closeSession,
  onRename: (s) => { const n = prompt('会话名称（留空恢复默认）', s.name ?? ''); if (n !== null) connection.send({ t: 'rename', id: s.id, name: n }); },
});
const banner = (t) => { const e = $('#banner'); e.hidden = !t; e.textContent = t ?? ''; };
const syncFocus = (visible = document.visibilityState === 'visible') => { if (connection.state === 'ready') connection.send({ t: 'focus', id: state.current?.id ?? null, visible: visible && state.mode === 'term' }); };

// ---- connection ----
connection.addEventListener('state', ({ detail }) => {
  const now = detail.state; app.dataset.state = now; $('#conn').dataset.state = now;
  if (now === 'ready') {
    state.relayLocked = false; $('#lock').hidden = true; $('#offline').hidden = true; banner(null);
    state.sessions = detail.message.sessions ?? [];
    const wanted = state.wanted ?? state.current?.id ?? localStorage.getItem(LAST_KEY); state.wanted = null;
    const target = state.sessions.find((s) => s.id === wanted) ?? newest(state.sessions);
    state.current = null;
    if (target) attach(target.id); else createSession();
    const p = pushState();
    if (p.supported && p.permission === 'granted') currentSubscription().then((s) => s && enablePush(connection)).catch(() => {});
  } else if (now === 'waiting') { banner(null); $('#offline').hidden = false; }
  else if (now === 'locked') {
    banner(null);
    if (detail.reason === 'logged-out') return location.replace('/');
    if (detail.reason === 'no-ticket' && !state.relayLocked && state.mode === 'control') { $('#offline').hidden = false; }
    else showLock(detail.reason);
  } else if (['connecting', 'retrying', 'handshaking'].includes(now)) banner(state.current ? '正在重新连接…' : '正在连接…');
  render();
});

connection.addEventListener('control', ({ detail: m }) => {
  if (m.t === 'sessions') {
    state.sessions = Array.isArray(m.items) ? m.items : [];
    if (state.current && !currentSession() && connection.state === 'ready') {
      const next = newest(state.sessions);
      if (next) attach(next.id); else { clearTimeout(state.current.ackTimer); state.current = null; view.reset(); }
    }
    render();
  } else if (m.t === 'screen' && m.ch === state.current?.ch) { if (m.cols !== view.size.cols || m.rows !== view.size.rows) { state.lastSize = null; scheduleFit(); } }
  else if (m.t === 'error' && !m.ref) toast(`电脑报错：${m.code}`, 'error');
});

const sendAck = (cur) => { clearTimeout(cur.ackTimer); if (state.current === cur && cur.parsed !== cur.acked) { cur.acked = cur.parsed; connection.send({ t: 'ack', ch: cur.ch, n: cur.parsed }); } };
connection.addEventListener('data', ({ detail }) => {
  const cur = state.current; if (!cur || detail.channel !== cur.ch) return;
  const parsed = () => {
    cur.parsed += detail.data.length; if (state.current !== cur) return;
    if (cur.parsed - cur.acked >= 32 * 1024) sendAck(cur); else { clearTimeout(cur.ackTimer); cur.ackTimer = setTimeout(() => sendAck(cur), 100); }
  };
  if (detail.op === OP.SNAPSHOT) view.writeSnapshot(detail.data, parsed);
  else if (detail.op === OP.OUTPUT) view.writeOutput(detail.data, parsed);
});
connection.addEventListener('rtt', ({ detail }) => { $('#rtt').textContent = `${detail.rtt}ms`; });
connection.addEventListener('visibility', ({ detail }) => syncFocus(detail.visible));

// ---- input, gestures, compose & unified actions ----
function sendText(text) {
  const cur = state.current;
  if (!cur || connection.state !== 'ready' || currentSession()?.exit || !connection.input(cur.ch, encoder.encode(text))) return false;
  if (!view.atBottom) view.scrollToBottom();
  return true;
}
view.addEventListener('input', ({ detail }) => sendText(state.pasting ? detail : withModifiers(detail, keybar.consume())));
keybar.addEventListener('key', ({ detail }) => sendText(detail.data));
keybar.addEventListener('action', async ({ detail }) => {
  if (detail.action !== 'paste') return;
  let text; try { text = await navigator.clipboard.readText(); } catch { return toast('没能读取剪贴板', 'error'); }
  if (!text) return;
  if (compose.active) return compose.insert(text);
  state.pasting = true; view.paste(text); state.pasting = false;
});
view.addEventListener('alt-scroll', ({ detail }) => sendText(cursorKey(detail.lines > 0 ? 'A' : 'B', { applicationCursor: view.modes.applicationCursorKeysMode }).repeat(Math.min(Math.abs(detail.lines), 6))));
view.addEventListener('bell', () => { app.classList.remove('bell'); void app.offsetWidth; app.classList.add('bell'); });
view.addEventListener('scroll', ({ detail }) => { $('#to-bottom').hidden = detail.atBottom; });
$('#to-bottom').addEventListener('click', () => view.scrollToBottom());

const openSelect = () => { view.blur(); compose.input.blur(); const pre = $('#select-text'); pre.textContent = view.text(); openSheet($('#select-sheet')); requestAnimationFrame(() => { pre.scrollTop = pre.scrollHeight; }); };
view.attachGestures({
  onTap: () => (compose.active ? compose.input.focus() : view.focus()), onLongPress: openSelect,
  onZoom: (size) => { if (size !== view.fontSize) { view.fontSize = size; scheduleFit(); } const h = $('#hud'); h.hidden = false; requestAnimationFrame(() => { h.textContent = `${view.fontSize} pt · ${view.size.cols}×${view.size.rows}`; }); },
  onZoomEnd: () => { prefs.fontSize = view.fontSize; savePrefs(); clearTimeout(hudTimer); hudTimer = setTimeout(() => { $('#hud').hidden = true; }, 600); },
});

function setComposeMode(active) {
  const up = document.documentElement.dataset.keyboard === 'up';
  if (active) compose.open(); else { compose.close(); if (up && state.mode === 'term') view.focus(); }
  $('#mode-button').dataset.mode = active ? 'compose' : 'direct'; $('#mode-button').textContent = active ? '撰写' : '直接';
  prefs.compose = active; savePrefs();
}
$('#mode-button').addEventListener('pointerdown', (e) => e.preventDefault());
$('#mode-button').addEventListener('click', () => setComposeMode(!compose.active));
compose.addEventListener('send', async ({ detail: { text } }) => {
  if (!state.current) return;
  if (text && /\S/.test(text)) { const reason = dangerReason(text); if (reason && !(await confirmDialog({ title: '确认发送？', message: reason, confirm: '仍然发送', destructive: true }))) return; }
  const lines = text.replace(/\r?\n/g, '\r'), body = text.includes('\n') && view.modes.bracketedPasteMode ? `\x1b[200~${lines}\x1b[201~` : lines;
  if (sendText(`${body}\r`)) compose.sent(text); else toast('还没连上，稍后再发', 'error');
});

$('#keyboard-button').addEventListener('pointerdown', (e) => e.preventDefault());
$('#keyboard-button').addEventListener('click', () => {
  if (document.documentElement.dataset.keyboard === 'up') { compose.input.blur(); view.blur(); }
  else if (compose.active) compose.input.focus(); else view.focus();
});

const copy = (t) => navigator.clipboard.writeText(t).then(() => toast('已复制'), () => toast('复制失败', 'error'));
const lockNow = async () => {
  closeSheet();
  connection.send({ t: 'lock' });
  await Promise.allSettled([clearTicket(), fetch('/api/lock', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })]);
  showLock('locked');
};
const logout = async () => {
  closeSheet();
  if (!(await confirmDialog({ title: '退出登录？', message: '下次打开需要重新用面容 ID 登录。终端会话会留在电脑上。', confirm: '退出', destructive: true }))) return;
  await clearTicket();
  try { await fetch('/api/logout', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' }); } finally { location.replace('/'); }
};
const openSettings = () => { openSheet($('#settings')); const ctx = { connection, view, orbit, prefs, savePrefs, refit: scheduleFit, confirm: confirmDialog, onLock: lockNow, onLogout: logout, rerender: () => renderSettings($('#settings-body'), ctx) }; ctx.rerender(); };

$('#title-button').addEventListener('click', () => { renderSwitcher(); openSheet($('#switcher')); });
$('#menu-button').addEventListener('click', () => openSheet($('#menu')));
$('#backdrop').addEventListener('click', closeSheet);

const actions = {
  'new-session': () => { closeSheet(); createSession(currentSession()?.cwd); }, 'select-text': openSelect, settings: openSettings, lock: lockNow, 'close-sheet': closeSheet,
  'orbit-refresh': () => { closeSheet(); orbit.refresh().then((ok) => ok && toast('已刷新')); },
  'copy-all': () => copy(view.text()), 'copy-last': () => { const t = view.lastOutputText(); if (t === null) toast('没找到上一条命令的输出'); else copy(t); },
  restart: async () => { const s = currentSession(); if (s) { await createSession(s.cwd); connection.send({ t: 'close', id: s.id }); } },
  'close-current': () => { const s = currentSession(); if (s) connection.send({ t: 'close', id: s.id }); }, retry: () => connection.restart(),
};
document.addEventListener('click', (e) => { const t = e.target.closest('[data-action]'); if (t && Object.hasOwn(actions, t.dataset.action)) actions[t.dataset.action](); });

$('#unlock-button').addEventListener('click', async (e) => {
  const b = e.currentTarget; b.disabled = true; $('#lock-message').textContent = '';
  try {
    const r = await login();
    state.relayLocked = false;
    $('#lock').hidden = true;
    orbit.onUnlocked();
    if (r.ticket) connection.restart();
    else { $('#offline').hidden = false; toast('已解锁（终端服务当前离线）'); }
  } catch (err) { $('#lock-message').textContent = describeError(err); }
  finally { b.disabled = false; }
});

navigator.serviceWorker?.addEventListener('message', (e) => {
  const id = e.data?.type === 'open-session' ? e.data.sessionId : null;
  if (id) { setMode('term'); if (state.sessions.some((s) => s.id === id)) attach(id); else state.wanted = id; }
});
window.addEventListener('hashchange', () => { const id = sessionFromHash(); if (id) { setMode('term'); if (state.sessions.some((s) => s.id === id)) attach(id); else state.wanted = id; } });

if (location.hostname === 'localhost') window.harbor = { connection, view, keybar, compose, orbit, state, setMode };
if (prefs.compose) setComposeMode(true);
registerWorker();

// Check relay lock status on startup so locked sessions prompt Face ID right away even in Control view.
fetch('/api/status', { credentials: 'same-origin', cache: 'no-store' })
  .then((r) => (r.status === 401 ? (location.replace('/'), null) : r.json()))
  .then((st) => {
    if (!st) return;
    if (!st.unlocked) showLock('locked');
    setMode(state.mode);
    connection.start();
  })
  .catch(() => { setMode(state.mode); connection.start(); });
