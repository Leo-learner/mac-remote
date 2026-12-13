// Orbit phone UI: SSE real-time state updates + allow-listed actions via relay.
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
const FAV_KEY = 'orbit.favorites';
const DEFAULT_FAVS = ['com.apple.Safari', 'com.google.Chrome', 'ru.keepcoder.Telegram', 'org.telegram.desktop', 'com.apple.finder', 'com.apple.Notes', 'com.apple.Terminal', 'com.apple.calculator', 'com.apple.iCal', 'com.apple.Music', 'com.apple.MobileSMS', 'com.apple.mail', 'com.apple.Photos', 'com.apple.Preview', 'com.apple.TextEdit', 'com.apple.systempreferences'];
const ERRORS = {
  'agent-offline': 'Mac 当前不在线', 'agent-timeout': 'Mac 没有及时响应', 'bad-params': '参数不合法',
  'no-such-app': '找不到这个应用', 'no-such-device': '找不到这个输出设备', 'clash-not-installed': '这台 Mac 上没有 Clash Verge',
  'clash-not-running': 'Clash Verge 没在运行，现在开系统代理会让 Mac 上不了网', 'clash-pac-mode': 'Clash Verge 用的是 PAC 模式，暂不支持远程切换',
  'no-network-service': '找不到 Mac 当前使用的网络', 'openclaw-not-installed': '这台 Mac 上没有 OpenClaw',
  'openclaw-unsandboxed': 'OpenClaw 的出网沙箱不见了（可能重装过服务），开起来会绕过代理直连，所以不启动',
  'openclaw-egress-down': 'OpenClaw 的专用出口没能启动，OpenClaw 就先不开', 'openclaw-busy': 'OpenClaw 还在关闭，过几秒再开',
  'no-such-display': '找不到这个显示器', 'no-ddc-display': '没有找到能用 DDC 控制的外接显示器',
  'ddc-write-failed': '显示器没有接受这条指令', 'accessibility-not-granted': '需要先在 Mac 上授予「辅助功能」权限',
  'nightshift-unavailable': '这台 Mac 上夜览不可用', 'slow-down': '操作太频繁了，稍等一下', timeout: 'Mac 上的命令超时了', unauthenticated: '登录已过期',
};
const TRANSPORT = { builtin: '内建', bluetooth: '蓝牙', display: '显示器', usb: 'USB', airplay: 'AirPlay', virtual: '虚拟', other: '' };
const icon = (id) => document.getElementById(id).content.firstElementChild.cloneNode(true);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };

const view = { state: null, online: false, lastSeen: 0, stateAt: 0, installed: null };
const pendingToggles = new Set(), screenFaders = new Map(), rows = new Map();
let favoritesLoaded = false, displayAsleep = false, sse = null, retryTimer = 0, toastTimer = 0, searchTimer = 0;

class ApiError extends Error {
  constructor(status, body = {}) { super(body.message || body.error || `HTTP ${status}`); this.status = status; this.code = body.error; this.body = body; }
}

async function request(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, { method, credentials: 'same-origin', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401) { location.replace('/'); throw new ApiError(401, { error: 'unauthenticated' }); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new ApiError(res.status, data);
  return data;
}

const describe = (e) => e.code === 'denied' ? (e.body?.message || '这个操作被 Mac 拒绝了')
  : ERRORS[e.code] || (e.code === 'command-failed' && e.body?.message ? `执行失败：${e.body.message}` : e instanceof ApiError ? '出错了，请重试' : '网络不通，请稍后再试');

async function act(action, params = {}, { confirmed = false } = {}) {
  let data;
  try { data = await request('/api/action', { method: 'POST', body: { action, params, confirmed } }); }
  catch (e) { toast(describe(e), 'error'); throw e; }
  if (data.result?.needsConfirm) {
    const yes = await sheet({ title: '请确认', message: data.result.reason || '确定要这样做吗？', options: [{ label: '继续', value: true, danger: true }] });
    return yes ? act(action, params, { confirmed: true }) : null;
  }
  if (data.state) { view.state = data.state; view.stateAt = Date.now(); render(); }
  return data.result ?? {};
}

function applyPayload(d) { view.online = d.online; view.lastSeen = d.lastSeen; view.stateAt = d.stateAt; if (d.state) view.state = d.state; render(); }
async function fetchOnce() { try { applyPayload(await request('/api/state')); } catch (e) { if (e.status !== 401) { view.online = false; render(); } } }
function stopStream() { clearTimeout(retryTimer); if (sse) { sse.close(); sse = null; } }
function startStream() {
  stopStream();
  if (document.visibilityState !== 'visible') return;
  if (typeof EventSource === 'undefined') { fetchOnce(); retryTimer = setTimeout(startStream, 2500); return; }
  const es = new EventSource('/api/events'); sse = es;
  es.onmessage = (ev) => { try { applyPayload(JSON.parse(ev.data)); } catch {} };
  es.onerror = () => { es.close(); if (sse === es) sse = null; fetchOnce().then(() => { if (document.visibilityState === 'visible') retryTimer = setTimeout(startStream, 2500); }); };
}
document.addEventListener('visibilitychange', () => (document.visibilityState === 'visible' ? startStream() : stopStream()));
window.addEventListener('pageshow', (e) => { if (e.persisted) startStream(); });

const ago = (ts) => { const s = Math.max(0, Math.round((Date.now() - ts) / 1000)); if (s < 5) return '刚刚'; if (s < 60) return `${s} 秒前`; const m = Math.round(s / 60); return m < 60 ? `${m} 分钟前` : `${Math.round(m / 60)} 小时前`; };

function renderLink() {
  $('#beacon').dataset.link = view.online ? 'online' : view.state || view.lastSeen ? 'offline' : 'unknown';
  $('#link-text').textContent = view.online ? (view.stateAt ? `在线 · ${ago(view.stateAt)}同步` : '在线') : (view.lastSeen ? `离线 · 最后在线 ${ago(view.lastSeen)}` : '离线 · 等待 Mac 连接');
  const b = $('#offline-banner'); b.hidden = view.online || document.body.classList.contains('is-loading'); b.textContent = 'Mac 暂时不在线，恢复连接后会自动刷新';
}
setInterval(renderLink, 1000);

const TOGGLES = {
  wifi: { on: (s) => Boolean(s.network?.wifi?.on), avail: (s) => Boolean(s.network?.wifi), sub: (s) => (!s.network?.wifi ? '不可用' : !s.network.wifi.on ? '已关闭' : s.network.wifi.isUplink ? '已连接' : '已开启'), run: (on) => act('wifi.set', { on }), opt: false },
  bluetooth: { on: (s) => Boolean(s.network?.bluetooth?.on), avail: (s) => Boolean(s.capabilities?.bluetooth), sub: (s) => (!s.capabilities?.bluetooth ? '需要授权' : s.network.bluetooth.on ? '已开启' : '已关闭'), run: (on) => act('bluetooth.set', { on }) },
  proxy: { on: (s) => Boolean(s.network?.proxy?.on), avail: (s) => Boolean(s.capabilities?.systemProxy) && !s.network?.proxy?.pac, sub: (s) => { const p = s.network?.proxy; return !p ? '没有找到 Clash Verge' : p.pac ? 'PAC 模式，暂不支持' : p.on ? '已开启 · Clash Verge' : p.elsewhere ? '指向其他代理' : '已关闭'; }, run: (on) => act('proxy.set', { on }) },
  openclaw: { on: (s) => Boolean(s.services?.openclaw?.on), avail: (s) => Boolean(s.capabilities?.openclaw), sub: (s) => { const c = s.services?.openclaw; return !c ? '未安装' : !c.sandboxed ? '沙箱缺失' : !c.on ? '已关闭' : !c.egress ? '出口未运行' : c.ready ? '运行中' : '正在启动…'; }, run: (on) => act('openclaw.set', { on }) },
  dark: { on: (s) => Boolean(s.display?.dark), avail: () => true, run: (on) => act('display.dark.set', { on }) },
  nightShift: { on: (s) => Boolean(s.display?.nightShift?.enabled), avail: (s) => Boolean(s.capabilities?.nightShift), run: (on) => act('display.nightShift.set', { on }) },
  stageManager: { on: (s) => Boolean(s.display?.stageManager), avail: (s) => Boolean(s.capabilities?.stageManager), run: (on) => act('display.stageManager.set', { on }) },
  mute: { on: (s) => Boolean(s.sound?.muted), avail: (s) => s.sound?.volume != null, run: (on) => act('sound.mute.set', { on }) },
};

function render() {
  document.body.classList.remove('is-loading'); document.body.dataset.link = view.online ? 'online' : 'offline'; renderLink();
  const s = view.state; if (!s) return;
  $('#host-name').textContent = s.host?.name || 'Mac';
  const batt = $('#battery'); batt.hidden = !s.battery; if (s.battery) batt.textContent = `${s.battery.percent}%${s.battery.onAC ? ' ⚡︎' : ''}`;
  for (const btn of $$('[data-toggle]')) {
    const k = btn.dataset.toggle, sp = TOGGLES[k];
    if (!pendingToggles.has(k)) btn.setAttribute('aria-pressed', String(sp.on(s)));
    btn.disabled = !sp.avail(s);
    const sub = $('[data-sub]', btn); if (sub && sp.sub) sub.textContent = sp.sub(s);
  }
  const mediaOk = Boolean(s.capabilities?.mediaKeys);
  for (const b of $$('[data-media]')) b.disabled = !mediaOk;
  $('#media-note').textContent = mediaOk ? '控制 Mac 上正在播放的内容' : '需要在 Mac 上授予「辅助功能」权限';
  renderBrightness(s);
  const { volume = null, muted = false, outputs = [] } = s.sound ?? {};
  volumeFader.disable(volume == null); volumeFader.set(volume ?? 0); volumeFader.root.classList.toggle('is-muted', Boolean(muted));
  $('#output-name').textContent = outputs.find((o) => o.current)?.name ?? '输出设备';
  $('#output-button').disabled = outputs.length < 2;
  const note = $('#volume-note'); note.hidden = volume != null; note.textContent = '当前输出设备不支持调节音量';
  renderRunning(s.apps ?? []);
  if (view.online && !favoritesLoaded) renderFavorites();
}

document.addEventListener('click', async (ev) => {
  const media = ev.target.closest('[data-media]');
  if (media && !media.disabled) return act('media.key', { key: media.dataset.media }).catch(() => {});
  const btn = ev.target.closest('[data-toggle]');
  if (!btn || btn.disabled || pendingToggles.has(btn.dataset.toggle)) return;
  const k = btn.dataset.toggle, sp = TOGGLES[k], was = btn.getAttribute('aria-pressed') === 'true';
  pendingToggles.add(k); btn.classList.add('busy'); if (sp.opt !== false) btn.setAttribute('aria-pressed', String(!was));
  try { if (await sp.run(!was) === null) btn.setAttribute('aria-pressed', String(was)); }
  catch { btn.setAttribute('aria-pressed', String(was)); }
  finally { pendingToggles.delete(k); btn.classList.remove('busy'); if (view.state) render(); }
});

function fader(root, send) {
  const input = $('input', root), readout = $('.fader-value', root);
  let holdUntil = 0, inflight = 0, queued = null, timer = 0;
  const paint = (v) => { input.value = String(v); input.style.setProperty('--fill', `${v}%`); readout.textContent = `${v}%`; root.classList.toggle('lit', v >= 10); root.classList.toggle('full', v >= 86); };
  const hold = () => { holdUntil = Date.now() + 1500; };
  const flush = () => { clearTimeout(timer); timer = 0; if (queued === null) return; const v = queued; queued = null; inflight += 1; send(v).catch(() => {}).finally(() => { inflight -= 1; hold(); }); };
  input.addEventListener('pointerdown', hold);
  input.addEventListener('input', () => { hold(); const v = Number(input.value); paint(v); queued = v; if (!timer) timer = setTimeout(flush, 180); });
  input.addEventListener('change', flush);
  return { root, set: (v) => { if (!inflight && Date.now() >= holdUntil && v != null) paint(v); }, disable: (d) => { input.disabled = d; root.classList.toggle('is-disabled', d); } };
}
const volumeFader = fader($('#volume-fader'), (value) => act('sound.volume.set', { value }));

$('#output-button').addEventListener('click', async () => {
  const pick = await sheet({ title: '声音输出', options: (view.state?.sound?.outputs ?? []).map((o) => ({ label: o.name, detail: TRANSPORT[o.transport] ?? '', value: o, checked: o.current })) });
  if (pick && !pick.current) act('sound.output.set', { id: pick.id }).then((r) => r && toast(`已切换到「${pick.name}」`)).catch(() => {});
});

$('#display-off')?.addEventListener('click', async (ev) => {
  const b = ev.currentTarget; b.disabled = true;
  try {
    if (await act('display.awake.set', { on: displayAsleep })) {
      displayAsleep = !displayAsleep; toast(displayAsleep ? '显示器已进入待机' : '已唤醒显示器');
      $('#display-off-name').textContent = displayAsleep ? '唤醒显示器' : '关闭显示器';
      $('#brightness-note').textContent = displayAsleep ? '显示器已待机。动鼠标不会点亮它；在 Mac 上敲一下键盘或点一下鼠标就会亮，也可以点上面的按钮。' : '';
    }
  } catch {} finally { b.disabled = false; }
});

function renderBrightness(state) {
  const screens = state.display?.screens ?? [], stack = $('#brightness-faders');
  $('#brightness-tile').hidden = screens.length === 0;
  for (const s of screens) {
    let e = screenFaders.get(s.id);
    if (!e) { const block = $('#screen-fader').content.firstElementChild.cloneNode(true); e = fader($('.fader', block), (value) => act('display.brightness.set', { display: s.id, value })); e.block = block; screenFaders.set(s.id, e); stack.append(block); }
    $('.fader-caption', e.block).textContent = screens.length > 1 ? s.name : ''; e.set(s.brightness);
  }
  for (const [id, e] of screenFaders) if (!screens.some((s) => s.id === id)) { e.block.remove(); screenFaders.delete(id); }
}

function appIcon(bid, sz) {
  const img = new Image(sz, sz); img.className = 'app-icon'; img.alt = ''; img.decoding = 'async'; img.loading = 'lazy';
  if (bid) img.src = `/api/icon/${encodeURIComponent(bid)}`; else img.classList.add('missing');
  img.addEventListener('error', () => img.classList.add('missing'), { once: true });
  return img;
}

function runningRow(init) {
  let app = init;
  const li = el('li', 'app-row'), main = el('button', 'app-main'), name = el('span', 'app-name'), meta = el('span', 'app-meta'), text = el('span', 'app-text'), more = el('button', 'app-more');
  main.type = more.type = 'button'; more.setAttribute('aria-label', '更多操作'); more.append(icon('icon-more'));
  text.append(name, meta); main.append(appIcon(app.bundleId, 40), text); li.append(main, more);
  main.addEventListener('click', () => act('apps.activate', { bundleId: app.bundleId }).then((r) => r && toast(`已切到「${app.name}」`)).catch(() => {}));
  more.addEventListener('click', async () => {
    const choice = await sheet({ title: app.name, options: [{ label: '切到前台', value: 'activate' }, { label: '隐藏', value: 'hide' }, { label: '退出', value: 'quit' }, { label: '强制退出', value: 'forceQuit', danger: true }] });
    try {
      if (choice === 'activate') await act('apps.activate', { bundleId: app.bundleId });
      if (choice === 'hide') await act('apps.hide', { pid: app.pid });
      if (choice === 'quit') {
        const r = await act('apps.quit', { pid: app.pid });
        if (r && !r.stillRunning) toast(`已退出「${app.name}」`);
        else if (r && await sheet({ title: `「${app.name}」还没有退出`, message: '它可能正在等你保存文件。', options: [{ label: '强制退出…', value: true, danger: true }] })) {
          const fr = await act('apps.forceQuit', { pid: app.pid }); if (fr) toast(fr.stillRunning ? `「${app.name}」仍在运行` : `已强制退出「${app.name}」`);
        }
      }
      if (choice === 'forceQuit') { const fr = await act('apps.forceQuit', { pid: app.pid }); if (fr) toast(fr.stillRunning ? `「${app.name}」仍在运行` : `已强制退出「${app.name}」`); }
    } catch {}
  });
  return { el: li, update(n) { app = n; name.textContent = n.name; meta.textContent = n.active ? '前台' : n.hidden ? '已隐藏' : ''; main.disabled = !n.bundleId; li.classList.toggle('is-active', n.active); } };
}

function renderRunning(apps) {
  const list = $('#running'), sorted = [...apps].sort((a, b) => Number(b.active) - Number(a.active) || collator.compare(a.name, b.name));
  for (const a of sorted) { if (!rows.has(a.pid)) rows.set(a.pid, runningRow(a)); rows.get(a.pid).update(a); }
  for (const [pid, r] of rows) if (!sorted.some((a) => a.pid === pid)) { r.el.remove(); rows.delete(pid); }
  const order = sorted.map((a) => rows.get(a.pid).el);
  if (order.length !== list.children.length || order.some((n, i) => list.children[i] !== n)) list.replaceChildren(...order);
  $('#running-count').textContent = `${apps.length} 个`;
}

const loadInstalled = async () => (view.installed ??= (await request('/api/installed')).apps);
const favs = () => { try { const s = JSON.parse(localStorage.getItem(FAV_KEY)); if (Array.isArray(s)) return s; } catch {} return DEFAULT_FAVS; };
const saveFavs = (l) => { try { localStorage.setItem(FAV_KEY, JSON.stringify(l)); } catch {} };
const openApp = async (a) => { if (await act('apps.open', { bundleId: a.bundleId }).catch(() => null)) toast(`已打开「${a.name}」`); };

async function renderFavorites() {
  let apps; try { apps = await loadInstalled(); } catch { return; }
  favoritesLoaded = true;
  const byId = new Map(apps.map((a) => [a.bundleId, a]));
  $('#favorites').replaceChildren(...favs().map((id) => byId.get(id)).filter(Boolean).slice(0, 12).map((a) => {
    const b = el('button', 'fav'); b.type = 'button'; b.append(appIcon(a.bundleId, 54), el('span', '', a.name));
    b.addEventListener('click', () => openApp(a)); return b;
  }));
}

$('#search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 120); });
async function runSearch() {
  const input = $('#search'), q = input.value.trim().toLowerCase(), results = $('#results');
  $('#favorites').hidden = Boolean(q);
  if (!q) return results.replaceChildren();
  let apps; try { apps = await loadInstalled(); } catch (e) { return results.replaceChildren(el('li', 'empty', describe(e))); }
  if (input.value.trim().toLowerCase() !== q) return;
  const hits = apps.filter((a) => a.name.toLowerCase().includes(q) || a.bundleId.toLowerCase().includes(q)).sort((a, b) => collator.compare(a.name, b.name)).slice(0, 30);
  results.replaceChildren(...(hits.length ? hits.map((a) => {
    const li = el('li', 'app-row'), main = el('button', 'app-main'), text = el('span', 'app-text'), star = el('button', 'app-star');
    main.type = star.type = 'button'; text.append(el('span', 'app-name', a.name), el('span', 'app-meta', a.bundleId));
    main.append(appIcon(a.bundleId, 40), text); main.addEventListener('click', () => openApp(a)); star.append(icon('icon-star'));
    const paint = () => { const p = favs().includes(a.bundleId); star.setAttribute('aria-pressed', String(p)); star.setAttribute('aria-label', p ? '从常用中移除' : '加入常用'); };
    paint();
    star.addEventListener('click', () => { const l = favs(); saveFavs(l.includes(a.bundleId) ? l.filter((x) => x !== a.bundleId) : [...l, a.bundleId]); paint(); renderFavorites(); });
    li.append(main, star); return li;
  }) : [el('li', 'empty', `没有找到「${input.value.trim()}」`)]));
}

function sheet({ title, message = '', options }) {
  const d = $('#sheet');
  $('#sheet-title').textContent = title; $('#sheet-message').textContent = message;
  $('#sheet-options').replaceChildren(...options.map((o, i) => {
    const b = el('button', `sheet-option${o.danger ? ' danger' : ''}${o.checked ? ' checked' : ''}`);
    b.value = String(i); b.append(el('span', '', o.label)); if (o.detail) b.append(el('small', '', o.detail)); return b;
  }));
  d.returnValue = 'cancel';
  return new Promise((resolve) => {
    d.addEventListener('close', () => { const i = Number(d.returnValue); resolve(Number.isInteger(i) && options[i] ? options[i].value : null); }, { once: true });
    d.showModal();
  });
}
$('#sheet').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close('cancel'); });

function toast(text, tone = 'info') {
  const t = $('#toast'); t.textContent = text; t.dataset.tone = tone; t.hidden = false;
  t.classList.remove('show'); void t.offsetWidth; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.classList.remove('show'); setTimeout(() => { t.hidden = true; }, 260); }, 2800);
}

$('#logout').addEventListener('click', async () => { await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {}); location.replace('/'); });
startStream();
