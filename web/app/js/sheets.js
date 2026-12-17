// UI helpers, unified bottom sheets, action picker, session switcher, settings, compose bar, and Web Push.
import { fromB64u, toB64u } from '/shared/bytes.js';

export const $ = (s, r = document) => r.querySelector(s);
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

let openedSheet = null, toastTimer = null, sheetCancel = null;
export const sheetIsOpen = (s) => openedSheet === s;
export function openSheet(s, onCancel = null) {
  if (openedSheet === s) return;
  closeSheet();
  openedSheet = s; sheetCancel = onCancel; s.hidden = false; document.documentElement.dataset.sheet = s.id;
  requestAnimationFrame(() => s.classList.add('open'));
}
export function closeSheet() {
  if (!openedSheet) return;
  const s = openedSheet, cancel = sheetCancel; openedSheet = null; sheetCancel = null;
  s.classList.remove('open'); delete document.documentElement.dataset.sheet;
  setTimeout(() => { if (openedSheet !== s) s.hidden = true; }, 220);
  cancel?.();
}
export function actionSheet({ title, message = '', options }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; sheetCancel = null; closeSheet(); resolve(v); };
    $('#action-title').textContent = title;
    const msg = $('#action-message'); msg.textContent = message; msg.hidden = !message;
    $('#action-options').replaceChildren(...options.map((o) => h('button', {
      type: 'button', class: `action-option${o.danger ? ' danger' : ''}${o.checked ? ' checked' : ''}`,
      onclick: () => finish(o.value),
    }, h('span', {}, o.label), o.detail ? h('small', {}, o.detail) : null)));
    openSheet($('#action-sheet'), () => { if (!done) { done = true; resolve(null); } });
  });
}
export function toast(text, tone = 'info', ms = 2400) {
  const el = $('#toast'); el.textContent = text; el.dataset.tone = tone; el.hidden = false; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.classList.remove('show'); setTimeout(() => { el.hidden = true; }, 200); }, ms);
}
export function confirmDialog({ title, message, confirm = '确定', cancel = '取消', destructive = false }) {
  const d = $('#confirm'), ok = $('[data-choice="ok"]', d), no = $('[data-choice="cancel"]', d);
  $('.dialog-title', d).textContent = title; $('.dialog-message', d).textContent = message;
  ok.textContent = confirm; ok.classList.toggle('destructive', destructive); no.textContent = cancel; d.hidden = false;
  return new Promise((resolve) => { const done = (v) => { d.hidden = true; ok.onclick = no.onclick = null; resolve(v); }; ok.onclick = () => done(true); no.onclick = () => done(false); });
}

const SHELLS = /^-?(zsh|bash|fish|sh|login)$/;
const base = (p) => (p ? String(p).split('/').filter(Boolean).at(-1) || '/' : '');
const shortPath = (p, u) => { const hd = u ? `/Users/${u}` : null; return hd && (p === hd || p?.startsWith(`${hd}/`)) ? `~${p.slice(hd.length)}` : p || ''; };
export function sessionLabel(s) {
  if (!s) return '';
  if (s.name) return s.name;
  const folder = base(s.cwd) || '~', proc = s.process && !SHELLS.test(s.process) ? s.process : null;
  return proc ? `${proc} · ${folder}` : folder;
}
export function relativeTime(ts, now = Date.now()) {
  const s = Math.round((now - ts) / 1000);
  if (s < 45) return '刚刚';
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86_400) return `${Math.round(s / 3600)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

const HISTORY_KEY = 'harbor.history', SECRET_LIKE = /(pass(word)?|passwd|secret|token|api[_-]?key|authorization)\s*[=:]/i;
export class Compose extends EventTarget {
  constructor({ form, input }) {
    super(); this.form = form; this.input = input;
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.shiftKey && !e.altKey) { e.preventDefault(); this.submit(); } });
    input.addEventListener('input', () => this.autosize());
    form.addEventListener('submit', (e) => { e.preventDefault(); this.submit(); });
  }
  get active() { return !this.form.hidden; }
  open() { this.form.hidden = false; this.input.focus(); }
  close() { this.form.hidden = true; }
  submit() { this.dispatchEvent(new CustomEvent('send', { detail: { text: this.input.value } })); }
  sent(text) {
    this.input.value = ''; this.autosize();
    if (!text.trim() || SECRET_LIKE.test(text)) return;
    try { const prev = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]'); localStorage.setItem(HISTORY_KEY, JSON.stringify([text, ...(Array.isArray(prev) ? prev.filter((x) => typeof x === 'string' && x !== text) : [])].slice(0, 50))); } catch {}
  }
  insert(text) { const { selectionStart: a, selectionEnd: b, value: v } = this.input; this.input.value = v.slice(0, a) + text + v.slice(b); this.input.selectionStart = this.input.selectionEnd = a + text.length; this.autosize(); }
  autosize() { this.input.style.height = 'auto'; this.input.style.height = `${Math.min(this.input.scrollHeight, 132)}px`; }
}

export const pushState = () => {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  return { supported, standalone: window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true, permission: supported ? Notification.permission : 'unsupported' };
};
export const registerWorker = () => ('serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => null) : Promise.resolve(null));
export const currentSubscription = async () => ('serviceWorker' in navigator ? (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription() ?? null : null);
export async function enablePush(conn) {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw Object.assign(new Error(perm), { code: perm });
  const reg = await navigator.serviceWorker.ready, { key } = await conn.request({ t: 'push-key' });
  let sub = await reg.pushManager.getSubscription();
  if (sub?.options?.applicationServerKey && toB64u(sub.options.applicationServerKey) !== key) { await sub.unsubscribe(); sub = null; }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64u(key) });
  return conn.request({ t: 'push-subscribe', subscription: sub.toJSON() });
}
export async function disablePush(conn) { const sub = await currentSubscription(); if (sub) { await conn.request({ t: 'push-unsubscribe', endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); } }

export function renderSessions(list, { sessions, currentId, user, onOpen, onClose, onRename }) {
  const sorted = [...sessions].sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId) || Math.max(b.lastInputAt, b.lastOutputAt) - Math.max(a.lastInputAt, a.lastOutputAt));
  list.replaceChildren(...sorted.map((s) => {
    let t = null, long = false;
    const status = s.exit ? 'exited' : s.command ? 'running' : 'idle';
    const text = s.exit ? (s.exit.signal ? `已结束（${s.exit.signal}）` : `已结束（${s.exit.code}）`) : s.command ? `运行中：${s.command.text || s.process || '…'}` : '空闲';
    return h('li', { class: `session${s.id === currentId ? ' current' : ''}`, dataset: { status } },
      h('button', { class: 'session-main', type: 'button', onclick: () => { if (long) { long = false; return; } onOpen(s.id); }, onpointerdown: () => { long = false; t = setTimeout(() => { long = true; onRename(s); }, 600); }, onpointerup: () => clearTimeout(t), onpointercancel: () => clearTimeout(t), oncontextmenu: (e) => e.preventDefault() },
        h('span', { class: 'session-top' }, h('span', { class: 'session-name' }, sessionLabel(s)), h('span', { class: 'session-time' }, relativeTime(s.lastOutputAt))),
        h('span', { class: 'session-cwd' }, shortPath(s.cwd, user)), h('code', { class: 'session-preview' }, s.preview || ' '), h('span', { class: 'session-status' }, text)),
      h('button', { class: 'session-close', type: 'button', 'aria-label': '关闭会话', onclick: () => onClose(s) }, '×'));
  }));
}

const section = (title, ...rows) => h('section', { class: 'settings-section' }, h('h3', {}, title), h('div', { class: 'settings-group' }, ...rows));
const row = (label, ...ctrls) => h('div', { class: 'settings-row' }, h('span', { class: 'settings-label' }, label), h('span', { class: 'settings-control' }, ...ctrls));
const toggle = (checked, fn) => h('input', { type: 'checkbox', class: 'switch', checked, onchange: (e) => fn(e.target.checked) });

export async function renderSettings(container, ctx) {
  const { connection, view, orbit } = ctx, push = pushState();
  const [sub, devices, pushPrefs] = await Promise.all([currentSubscription().catch(() => null), connection.request({ t: 'devices' }).catch(() => null), connection.request({ t: 'push-prefs' }).catch(() => null)]);
  const fontVal = h('span', { class: 'value' }, `${view.fontSize} pt`);
  const setFont = (d) => { view.fontSize += d; ctx.prefs.fontSize = view.fontSize; ctx.savePrefs(); ctx.refit(); fontVal.textContent = `${view.fontSize} pt`; };
  const appearance = section('外观', row('终端字号', h('button', { type: 'button', class: 'stepper', 'aria-label': '缩小', onclick: () => setFont(-1) }, '−'), fontVal, h('button', { type: 'button', class: 'stepper', 'aria-label': '放大', onclick: () => setFont(1) }, '+')));

  let notifications;
  if (!push.supported || !push.standalone) notifications = section('通知', h('p', { class: 'settings-note' }, push.standalone ? '这个浏览器不支持推送通知。' : '添加到主屏幕并从主屏幕打开后，才能开启通知：Safari 分享按钮 → 添加到主屏幕。'));
  else if (push.permission === 'denied') notifications = section('通知', h('p', { class: 'settings-note' }, '通知已被拒绝。到 iPhone 的「设置 → 通知」里找到这个 App 再打开。'));
  else if (!sub) notifications = section('通知', row('推送通知', h('button', { type: 'button', class: 'pill', onclick: async () => { try { await enablePush(connection); toast('通知已开启'); } catch (e) { toast(e.code === 'denied' ? '通知被拒绝了' : '没能开启通知', 'error'); } ctx.rerender(); } }, '开启')));
  else {
    const p = pushPrefs?.prefs ?? {}, upd = (patch) => connection.request({ t: 'push-prefs', prefs: patch }).catch(() => toast('没能保存', 'error'));
    notifications = section('通知',
      row(`命令跑完（≥${p.minSeconds ?? 30} 秒）`, toggle(p.commands !== false, (on) => upd({ commands: on }))),
      row('终端响铃', toggle(p.bells !== false, (on) => upd({ bells: on }))),
      row('程序通知（如 Claude Code）', toggle(p.programs !== false, (on) => upd({ programs: on }))),
      row('测试', h('button', { type: 'button', class: 'pill', onclick: async () => toast((await connection.request({ t: 'push-test' }).catch(() => null))?.sent ? '已发送，稍等几秒' : '发送失败') }, '发送测试通知')),
      row('关闭通知', h('button', { type: 'button', class: 'pill secondary', onclick: async () => { await disablePush(connection); ctx.rerender(); } }, '关闭')));
  }

  const pairing = h('div', { class: 'pairing', hidden: true });
  const deviceRows = (devices?.items ?? []).map((dev) => row(
    h('span', {}, dev.name, dev.id === devices.current ? h('span', { class: 'badge' }, '本机') : null, h('small', {}, `配对于 ${relativeTime(dev.createdAt)} · 最近使用 ${relativeTime(dev.lastUsedAt)}`)),
    h('button', { type: 'button', class: 'pill secondary', onclick: async () => {
      if (!(await ctx.confirm({ title: `移除「${dev.name}」？`, message: dev.id === devices.current ? '移除后这台设备需要重新扫码配对才能再用。' : '移除后那台设备就无法再登录。', confirm: '移除', destructive: true }))) return;
      connection.send({ t: 'device-remove', id: dev.id }); setTimeout(ctx.rerender, 300);
    } }, '移除')));

  const devicesSec = section('设备', ...deviceRows, row('添加设备', h('button', { type: 'button', class: 'pill', onclick: async () => {
    try {
      const { url, expiresAt } = await connection.request({ t: 'pair-open' }); pairing.hidden = false;
      pairing.replaceChildren(
        h('p', {}, `在另一台设备上打开（${new Date(expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 前有效，限用一次）：`),
        h('code', { class: 'pair-link' }, url),
        h('button', { type: 'button', class: 'pill', onclick: () => navigator.clipboard.writeText(url).then(() => toast('已复制链接'), () => toast('复制失败', 'error')) }, '复制链接'));
    } catch { toast('电脑终端未响应', 'error'); }
  } }, '生成配对链接')), pairing);

  const agent = connection.agent ?? {};
  container.replaceChildren(appearance, notifications, devicesSec,
    section('安全', row('立即锁定', h('button', { type: 'button', class: 'pill secondary', onclick: ctx.onLock }, '锁定')), row('退出登录', h('button', { type: 'button', class: 'pill destructive', onclick: ctx.onLogout }, '退出'))),
    section('关于', row('电脑', h('span', { class: 'value' }, agent.host ?? orbit?.hostName ?? '—')),
      row('控制服务', h('span', { class: 'value' }, orbit?.online ? '在线' : '未连接')),
      row('终端延迟', h('span', { class: 'value' }, connection.rtt === null ? '—' : `${connection.rtt} ms`)),
      row('版本', h('span', { class: 'value' }, agent.version ?? '—'))));
}
