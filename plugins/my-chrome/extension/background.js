// mintcli Chrome Bridge — MV3 service worker.
// Thin on purpose: tab management + Chrome DevTools Protocol passthrough. All page logic
// (snapshots, clicking, typing) lives on the server, so this file rarely needs updating.
const VERSION = chrome.runtime.getManifest().version;
const DEFAULT_CFG = { url: '', token: '', issuedAt: 0, enabled: true, paused: false, scope: 'all', blockedHosts: [], halted: '' };
// Browser-wide powers the agent never gets: other targets, all-profile cookies, cache wipes.
const DENY_PREFIXES = ['Browser.', 'Target.', 'Storage.', 'SystemInfo.', 'Tethering.', 'Extensions.', 'Cast.'];
const DENY_METHODS = new Set(['Network.getAllCookies', 'Network.getCookies', 'Network.setCookie', 'Network.setCookies',
  'Network.deleteCookies', 'Network.clearBrowserCookies', 'Network.clearBrowserCache']);
const ALWAYS_EVENTS = new Set(['Page.javascriptDialogOpening', 'Page.javascriptDialogClosed', 'Page.frameNavigated']);
const GROUP_TITLE = 'mintcli';

let cfg = { ...DEFAULT_CFG };
let ws = null, state = 'off', lastError = '', retryMs = 1000, retryTimer = null, pingTimer = null, lastPong = 0, connectedAt = 0;
const attached = new Set();
// Per-tab in-flight network requests, counted here so the server can ask "has the page gone quiet?"
// in one round trip instead of streaming every network event across the internet.
const net = new Map();      // tabId -> Map<requestId, startedAt>
const netLast = new Map();  // tabId -> time of the last request start/finish
const QUIET_SKIP = new Set(['EventSource', 'WebSocket', 'Media', 'Ping']);
let owned = new Set();
const subscribed = new Set();

const fail = (code, message) => Object.assign(new Error(message), { code });
const saveCfg = () => chrome.storage.local.set({ cfg });
// cfg.halted is why we stopped connecting until the user acts. Stored, because Chrome stops this worker
// when idle: a flag in memory would be forgotten and the next alarm would connect again.
function halt(reason) { cfg.halted = reason; saveCfg(); setState('error', reason); }
function unhalt() { if (cfg.halted) { cfg.halted = ''; saveCfg(); } }
const saveOwned = () => chrome.storage.session.set({ owned: [...owned] }).catch(() => {});

function parseCode(code) {
  const m = /^mcb1:([A-Za-z0-9_-]+)$/.exec(String(code || '').trim());
  if (!m) throw fail('bad_code', '连接码格式不对（应以 mcb1: 开头）');
  let o;
  try { o = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/'))))); } catch { throw fail('bad_code', '连接码无法解析'); }
  if (!/^wss?:\/\/\S+$/.test(o.u || '') || typeof o.t !== 'string' || o.t.length < 16) throw fail('bad_code', '连接码内容不完整');
  return { url: o.u, token: o.t, issuedAt: Number(o.i) || Date.now() };
}

async function init() {
  const stored = (await chrome.storage.local.get('cfg')).cfg;
  cfg = { ...DEFAULT_CFG, ...(stored || {}) };
  try { owned = new Set((await chrome.storage.session.get('owned')).owned || []); } catch {}
  // A connection code baked into the downloaded zip: adopt it when it is newer than what is stored.
  try {
    const baked = await (await fetch(chrome.runtime.getURL('default-config.json'))).json();
    if (baked && baked.code) {
      const p = parseCode(baked.code);
      if (p.issuedAt > (cfg.issuedAt || 0)) { cfg = { ...cfg, ...p, halted: '' }; await saveCfg(); }
    }
  } catch {}
  chrome.alarms.create('tick', { periodInMinutes: 0.5 });
  connect();
}
const ready = init();

function setState(s, e = '') {
  state = s; lastError = e;
  const b = s === 'online' ? (cfg.paused ? ['||', '#f59e0b'] : ['ON', '#10b981']) : s === 'connecting' ? ['…', '#f59e0b'] : s === 'error' ? ['!', '#ef4444'] : ['', '#888888'];
  chrome.action.setBadgeText({ text: b[0] });
  chrome.action.setBadgeBackgroundColor({ color: b[1] });
  chrome.runtime.sendMessage({ cmd: 'stateChanged' }).catch(() => {});
}

function send(obj) {
  if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); return true; } catch {} }
  return false;
}

function connect() {
  clearTimeout(retryTimer); retryTimer = null;
  if (!cfg.enabled || !cfg.url || !cfg.token) { setState('off'); return; }
  if (cfg.halted) { setState('error', cfg.halted); return; }
  if (ws && ws.readyState <= 1) return;
  setState('connecting');
  let sock;
  try { sock = new WebSocket(cfg.url); } catch { setState('error', '服务器地址无效'); return; }
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ type: 'hello', token: cfg.token, version: VERSION, ua: navigator.userAgent }));
  sock.onmessage = (ev) => onMessage(sock, ev.data);
  sock.onerror = () => {};
  sock.onclose = (ev) => {
    if (ws !== sock) return;
    ws = null; clearInterval(pingTimer); pingTimer = null;
    detachAll();
    // 'hello timeout' is only a slow network: keep retrying.
    if (ev.code === 4401 && ev.reason !== 'hello timeout') { halt('令牌无效：请到 mintcli 插件页复制新的连接码'); return; }
    if (ev.code === 4409) { halt(ev.reason === 'replaced' ? '另一个浏览器接管了连接；要换回这个浏览器，请点「重新连接」' : '已在 mintcli 插件页断开；要恢复请点「重新连接」'); return; }
    if (!cfg.enabled) { setState('off'); return; }
    setState('connecting', state === 'online' ? '连接断开，正在重连…' : '连不上服务器，正在重试…');
    retryTimer = setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 30000);
  };
}

function disconnect() {
  clearTimeout(retryTimer); retryTimer = null;
  const s = ws; ws = null; clearInterval(pingTimer); pingTimer = null;
  if (s) { try { s.close(1000); } catch {} }
  detachAll();
  setState('off');
}

function onMessage(sock, raw) {
  if (ws !== sock) return;
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (m.type === 'welcome') {
    retryMs = 1000; lastPong = Date.now(); connectedAt = Date.now();
    setState('online');
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (Date.now() - lastPong > 70000) { try { sock.close(4000, 'ping timeout'); } catch {} return; }
      send({ type: 'ping' });
    }, 20000);
    return;
  }
  if (m.type === 'pong') { lastPong = Date.now(); return; }
  if (m.id != null && typeof m.method === 'string') {
    lastPong = Date.now();
    dispatch(m.method, m.params || {}).then(
      (result) => send({ id: m.id, result: result === undefined ? null : result }),
      (e) => send({ id: m.id, error: { code: e.code || 'error', message: String(e.message || e) } }),
    );
  }
}

// ---- guards -------------------------------------------------------------------------
function hostBlocked(url) {
  let h;
  try { h = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return (cfg.blockedHosts || []).some((b) => h === b || h.endsWith('.' + b));
}
function checkUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw fail('bad_url', '网址无效：' + url); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:' && url !== 'about:blank') throw fail('bad_url', '只允许 http/https 网址');
  if (hostBlocked(url)) throw fail('blocked', '该网站在扩展的禁止名单里');
  return url;
}
const webPage = (t) => /^(https?:|about:blank)/.test(t.url || t.pendingUrl || 'about:blank');
async function guard(tabId) {
  let t;
  try { t = await chrome.tabs.get(tabId); } catch { throw fail('no_tab', '标签页不存在：' + tabId); }
  if (t.incognito) throw fail('forbidden', '无痕标签页不可用');
  if (!webPage(t)) throw fail('forbidden', '这是浏览器的内部页面（' + String(t.url).split('/')[0] + '//…），不能操作');
  if (cfg.scope === 'owned' && !owned.has(tabId)) throw fail('forbidden', '扩展当前只允许操作 agent 自己打开的标签页（可在扩展弹窗里改成「所有标签页」）');
  if (hostBlocked(t.url || t.pendingUrl || '')) throw fail('blocked', '该网站在扩展的禁止名单里');
  return t;
}
function visible(t) {
  return !t.incognito && webPage(t) && !(cfg.scope === 'owned' && !owned.has(t.id)) && !hostBlocked(t.url || t.pendingUrl || '');
}
function tabInfo(t, focusedWindowId) {
  return { id: t.id, windowId: t.windowId, index: t.index, active: !!t.active, focused: !!t.active && t.windowId === focusedWindowId,
    title: t.title || '', url: t.url || t.pendingUrl || '', status: t.status || '', attached: attached.has(t.id), owned: owned.has(t.id),
    pinned: !!t.pinned, discarded: !!t.discarded };
}
async function focusedWindowId() {
  try { const w = await chrome.windows.getLastFocused(); return w && w.focused ? w.id : (w ? w.id : -1); } catch { return -1; }
}

// ---- debugger -----------------------------------------------------------------------
async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    // After a service-worker restart our own session is still attached; Chrome reports it this way.
    if (!/already attached/i.test(String(e.message))) throw fail('attach_failed', '无法接管该标签页：' + e.message);
  }
  attached.add(tabId);
  try { await chrome.debugger.sendCommand({ tabId }, 'Page.enable'); } catch (e) {
    forget(tabId);
    throw fail('attach_failed', '无法接管该标签页（可能正被别的调试器占用）：' + e.message);
  }
  try { await chrome.debugger.sendCommand({ tabId }, 'Network.enable'); net.set(tabId, new Map()); } catch {}
  send({ type: 'event', event: 'attached', tabId });
}
async function sendCdp(tabId, method, params) {
  if (typeof method !== 'string' || DENY_PREFIXES.some((p) => method.startsWith(p)) || DENY_METHODS.has(method)) {
    throw fail('denied', '扩展不允许调用 ' + method + '（浏览器级 / Cookie 接口已禁用）');
  }
  if (method === 'Page.navigate') checkUrl(params && params.url);
  await ensureAttached(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params || {});
  } catch (e) {
    const msg = String(e.message || e);
    if (/not attached|detached/i.test(msg)) { forget(tabId); throw fail('detached', '标签页的调试连接已断开，请重试'); }
    let text = msg;
    try { text = JSON.parse(msg).message || msg; } catch {}
    throw fail('cdp_error', text);
  }
}
function trackNet(tabId, method, p) {
  const m = net.get(tabId);
  if (!m) return;
  if (method === 'Network.requestWillBeSent') {
    if (QUIET_SKIP.has(p.type) || /^(data|blob):/.test(p.request.url)) return;
    m.set(p.requestId, Date.now()); netLast.set(tabId, Date.now());
  } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
    if (m.delete(p.requestId)) netLast.set(tabId, Date.now());
  }
}
function forget(tabId) { net.delete(tabId); netLast.delete(tabId); return attached.delete(tabId); }
async function detach(tabId) {
  if (!forget(tabId)) return;
  try { await chrome.debugger.detach({ tabId }); } catch {}
}
function detachAll() { for (const id of [...attached]) detach(id); }

async function groupTab(tab) {
  try {
    const groups = await chrome.tabGroups.query({ title: GROUP_TITLE, windowId: tab.windowId });
    if (groups.length) { await chrome.tabs.group({ tabIds: tab.id, groupId: groups[0].id }); return; }
    const gid = await chrome.tabs.group({ tabIds: tab.id });
    await chrome.tabGroups.update(gid, { title: GROUP_TITLE, color: 'green' });
  } catch {}
}

// ---- methods the server can call -----------------------------------------------------
const METHODS = {
  async 'info'() {
    return { version: VERSION, ua: navigator.userAgent, scope: cfg.scope, paused: cfg.paused, attached: [...attached] };
  },
  async 'tabs.list'() {
    const [tabs, fw] = await Promise.all([chrome.tabs.query({}), focusedWindowId()]);
    return tabs.filter(visible).map((t) => tabInfo(t, fw));
  },
  async 'tabs.get'({ tabId }) {
    return tabInfo(await guard(tabId), await focusedWindowId());
  },
  async 'tabs.create'({ url, active }) {
    checkUrl(url || 'about:blank');
    let tab;
    try { tab = await chrome.tabs.create({ url: url || 'about:blank', active: !!active }); } catch {
      const w = await chrome.windows.create({ url: url || 'about:blank', focused: !!active });
      tab = w.tabs[0];
    }
    owned.add(tab.id); saveOwned();
    await groupTab(tab);
    return tabInfo(await chrome.tabs.get(tab.id), await focusedWindowId());
  },
  async 'tabs.activate'({ tabId, focusWindow }) {
    const t = await guard(tabId);
    const [front] = await chrome.tabs.query({ windowId: t.windowId, active: true });
    await chrome.tabs.update(tabId, { active: true });
    if (focusWindow) { try { await chrome.windows.update(t.windowId, { focused: true }); } catch {} }
    // `previous`: the tab that was in front of this window, so the caller can put it back.
    return { ...tabInfo(await chrome.tabs.get(tabId), await focusedWindowId()), previous: front && front.id !== tabId ? front.id : null };
  },
  async 'tabs.close'({ tabId }) {
    await guard(tabId);
    await detach(tabId);
    await chrome.tabs.remove(tabId);
    return { closed: tabId };
  },
  async 'cdp.send'({ tabId, method, params }) {
    await guard(tabId);
    return sendCdp(tabId, method, params);
  },
  // Several commands in one round trip (the server is far away). Stops at the first failure
  // unless keepGoing is set; every entry is { result } or { error }.
  async 'cdp.batch'({ tabId, commands, keepGoing }) {
    await guard(tabId);
    const out = [];
    for (const c of commands || []) {
      try { out.push({ result: await sendCdp(tabId, c.method, c.params) }); } catch (e) {
        out.push({ error: { code: e.code || 'error', message: String(e.message || e) } });
        if (!keepGoing) break;
      }
      if (c.delay) await new Promise((r) => setTimeout(r, Math.min(Number(c.delay) || 0, 2000)));
    }
    return out;
  },
  // Resolves once the requests that started in the last windowMs (or start while waiting) have all
  // finished and nothing has moved for quietMs — or after maxMs, whichever comes first.
  async 'net.quiet'({ tabId, windowMs = 1000, quietMs = 300, maxMs = 4000 }) {
    await guard(tabId);
    await ensureAttached(tabId);
    const m = net.get(tabId);
    if (!m) return { quiet: true, tracked: false, waited: 0 };
    const t0 = Date.now(), from = t0 - Math.min(Number(windowMs) || 0, 30000), cap = Math.min(Number(maxMs) || 0, 15000);
    for (;;) {
      const now = Date.now();
      let busy = 0;
      for (const [id, at] of m) { if (now - at > 60000) m.delete(id); else if (at >= from) busy++; }
      if (!busy && now - (netLast.get(tabId) || 0) >= quietMs) return { quiet: true, tracked: true, waited: now - t0 };
      if (now - t0 >= cap) return { quiet: false, tracked: true, waited: now - t0, busy };
      await new Promise((r) => setTimeout(r, 50));
      if (!attached.has(tabId)) return { quiet: true, tracked: false, waited: Date.now() - t0 };
    }
  },
  async 'cdp.detach'({ tabId }) { await detach(tabId); return { detached: tabId }; },
  async 'cdp.detachAll'() { const ids = [...attached]; detachAll(); return { detached: ids }; },
  async 'events.subscribe'({ methods }) {
    subscribed.clear();
    for (const m of methods || []) subscribed.add(String(m));
    return { subscribed: [...subscribed] };
  },
};

async function dispatch(method, params) {
  await ready;
  const fn = METHODS[method];
  if (!fn) throw fail('unknown_method', '未知方法：' + method);
  if (cfg.paused && method !== 'info') throw fail('paused', '用户已在浏览器里暂停了操控（在扩展弹窗里点「恢复」后才能继续）');
  return fn(params);
}

// ---- browser events ------------------------------------------------------------------
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  if (method.startsWith('Network.')) trackNet(source.tabId, method, params);
  if (!(ALWAYS_EVENTS.has(method) || subscribed.has(method))) return;
  if (method === 'Page.frameNavigated' && params.frame && params.frame.parentId) return;
  send({ type: 'event', event: 'cdp', tabId: source.tabId, method, params });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId == null) return;
  const had = forget(source.tabId);
  if (reason === 'canceled_by_user') {
    // The user pressed "Cancel" on Chrome's debugging bar: treat it as an emergency stop.
    ready.then(() => { cfg.paused = true; saveCfg(); detachAll(); setState(state, lastError); send({ type: 'event', event: 'paused' }); });
  }
  if (had) send({ type: 'event', event: 'detached', tabId: source.tabId, reason });
});
// A page the agent is driving opened a new tab (target=_blank, window.open): tell the server, and
// count the tab as the agent's own.
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.openerTabId == null || !attached.has(tab.openerTabId)) return;
  owned.add(tab.id); saveOwned();
  groupTab(tab);
  send({ type: 'event', event: 'tab_opened', tabId: tab.id, openerTabId: tab.openerTabId });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  forget(tabId);
  if (owned.delete(tabId)) saveOwned();
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url && attached.has(tabId) && hostBlocked(change.url)) {
    detach(tabId);
    send({ type: 'event', event: 'detached', tabId, reason: 'blocked_host' });
  }
});
chrome.alarms.onAlarm.addListener(() => {
  ready.then(() => { if (cfg.enabled && !cfg.halted && !ws && !retryTimer) connect(); });
});
chrome.runtime.onStartup.addListener(() => {});
chrome.runtime.onInstalled.addListener(() => {});

// ---- popup ---------------------------------------------------------------------------
async function popupState() {
  const tabs = [];
  for (const id of attached) { try { const t = await chrome.tabs.get(id); tabs.push({ id, title: t.title || '', url: t.url || '' }); } catch {} }
  let host = '';
  try { host = new URL(cfg.url).host; } catch {}
  return { version: VERSION, state, lastError, host, hasToken: !!cfg.token, enabled: cfg.enabled, paused: cfg.paused, scope: cfg.scope,
    blockedHosts: cfg.blockedHosts || [], attachedTabs: tabs, ownedCount: owned.size, connectedAt };
}
const POPUP = {
  async getState() { return popupState(); },
  async saveCode({ code }) {
    const p = parseCode(code);
    cfg = { ...cfg, ...p, enabled: true, paused: false, halted: '' };
    await saveCfg(); disconnect(); connect();
    return popupState();
  },
  async setEnabled({ enabled }) {
    cfg.enabled = !!enabled; cfg.halted = ''; await saveCfg();
    if (cfg.enabled) connect(); else disconnect();
    return popupState();
  },
  async reconnect() { unhalt(); disconnect(); connect(); return popupState(); },
  async setPaused({ paused }) {
    cfg.paused = !!paused; await saveCfg();
    if (cfg.paused) detachAll();
    setState(state, lastError);
    send({ type: 'event', event: cfg.paused ? 'paused' : 'resumed' });
    return popupState();
  },
  async setOptions({ scope, blockedHosts }) {
    if (scope === 'all' || scope === 'owned') cfg.scope = scope;
    if (Array.isArray(blockedHosts)) {
      cfg.blockedHosts = [...new Set(blockedHosts.map((h) => String(h).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^\*\./, '').replace(/[/:].*$/, '')).filter(Boolean))].slice(0, 200);
    }
    await saveCfg();
    for (const id of [...attached]) { try { await guard(id); } catch { detach(id); send({ type: 'event', event: 'detached', tabId: id, reason: 'scope_changed' }); } }
    return popupState();
  },
  async detachAll() { detachAll(); return popupState(); },
};
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m || !POPUP[m.cmd] || sender.id !== chrome.runtime.id) return false;
  ready.then(() => POPUP[m.cmd](m)).then((r) => reply({ ok: true, state: r }), (e) => reply({ ok: false, error: String(e.message || e) }));
  return true;
});
