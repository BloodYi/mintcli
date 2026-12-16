// The tools the agent calls. Everything here runs on the server and drives the browser through
// the extension's tab + CDP passthrough, so behaviour can change without touching the extension.
import { BridgeError } from './bridge.mjs';
import { renderTree, iframeNodes, newRefs } from './snapshot.mjs';
import { parseKey } from './keys.mjs';

export class ToolError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Errors that will not go away by retrying: stop polling and tell the agent.
const FATAL = new Set(['dialog', 'browser_offline', 'no_tab', 'forbidden', 'blocked', 'paused', 'denied', 'attach_failed']);
const IDLE_DETACH_MS = 10 * 60 * 1000;
const MAX_FRAMES = 8;

// Runs in the page: best visible element whose text matches, preferring exact matches and real controls.
const FIND_BY_TEXT = `(text) => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const want = norm(text).toLowerCase();
  if (!want) return null;
  const label = (el) => norm(el.getAttribute('aria-label') || (/^(INPUT|TEXTAREA)$/.test(el.tagName) ? (el.value || el.placeholder) : '') || el.innerText || el.textContent);
  const shown = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const control = (el) => /^(A|BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY|LABEL)$/.test(el.tagName) || el.hasAttribute('onclick')
    || /^(button|link|tab|menuitem|option|checkbox|radio|switch)$/.test(el.getAttribute('role') || '') || getComputedStyle(el).cursor === 'pointer';
  let best = null, bestScore = -1;
  const visit = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) visit(el.shadowRoot);
      if (/^(SCRIPT|STYLE|HTML|BODY|HEAD)$/.test(el.tagName)) continue;
      const quick = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.value || '') + ' ' + (el.placeholder || '')).toLowerCase();
      if (!quick.replace(/\\s+/g, ' ').includes(want)) continue;
      const t = label(el).toLowerCase();
      let score;
      if (t === want) score = 100; else if (t.includes(want)) score = 60 - Math.min(40, (t.length - want.length) / 4); else continue;
      if (!shown(el)) continue;
      if (control(el)) score += 20;
      if (score > bestScore || (score === bestScore && best && best.contains(el))) { best = el; bestScore = score; }
    }
  };
  visit(document);
  return best;
}`;
const SELECT_ACTIVE = `(() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body) return 'none';
  if (typeof el.select === 'function') { el.select(); return 'input'; }
  if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 'editable'; }
  return el.tagName.toLowerCase();
})()`;
// Runs in the page: scroll the innermost scrollable box under (x, y) — or the viewport centre — else the window.
const SCROLL = `(dir, x, y) => {
  const H = innerHeight;
  let el = document.elementFromPoint(x == null ? innerWidth / 2 : x, y == null ? H / 2 : y), box = null;
  for (; el && el !== document.documentElement && el !== document.body; el = el.parentElement) {
    const o = getComputedStyle(el).overflowY;
    if ((o === 'auto' || o === 'scroll' || o === 'overlay') && el.scrollHeight > el.clientHeight + 1) { box = el; break; }
  }
  const page = document.scrollingElement || document.documentElement;
  const run = (t) => {
    const view = t === page ? H : t.clientHeight, max = Math.max(0, t.scrollHeight - view), before = t.scrollTop;
    const to = dir === 'top' ? 0 : dir === 'bottom' ? max : dir === 'down' ? before + view * 0.8 : dir === 'up' ? before - view * 0.8 : dir === 'none' ? before : before + Number(dir);
    t.scrollTo({ top: to, behavior: 'instant' });
    return { y: Math.round(t.scrollTop), max: Math.round(max), moved: Math.abs(t.scrollTop - before) > 0.5 };
  };
  if (box) { const r = run(box); if (r.moved || dir === 'none' || x != null) return { ...r, where: 'element' }; }
  return { ...run(page), where: 'page' };
}`;
const PAGE_INFO = `({ url: location.href, title: document.title, ready: document.readyState })`;
// Runs in the page: resolves with the page info once the DOM has stopped changing for 250 ms (1.5 s at most).
const DOM_QUIET = `new Promise((res) => {
  let t;
  const done = () => { clearTimeout(t); clearTimeout(cap); mo.disconnect(); res(${PAGE_INFO}); };
  const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, 250); });
  mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  t = setTimeout(done, 250);
  const cap = setTimeout(done, 1500);
})`;

export function createTools({ bridge, log = () => {} }) {
  const tabs = new Map(); // tabId -> { refs, dialog, inflight, focusEmu }
  const activity = [];
  let current = null, idleTimer = null;

  const st = (tabId) => {
    let s = tabs.get(tabId);
    if (!s) { s = { refs: newRefs(), dialog: null, inflight: new Set(), focusEmu: false, opened: [], mainFrame: null, loading: 0 }; tabs.set(tabId, s); }
    return s;
  };
  const dialogError = (d) => new ToolError('dialog', `页面弹出了 ${d.type} 对话框：${JSON.stringify(d.message || '')}。先用 \`mychrome dialog accept\` 或 \`mychrome dialog dismiss\` 处理它，再继续。`);

  bridge.on('event', (m) => {
    if (m.event === 'cdp') {
      const s = st(m.tabId);
      if (m.method === 'Page.javascriptDialogOpening') {
        s.dialog = { type: m.params.type, message: m.params.message, defaultPrompt: m.params.defaultPrompt };
        const err = dialogError(s.dialog);
        for (const cancel of [...s.inflight]) cancel(err);
      } else if (m.method === 'Page.javascriptDialogClosed') s.dialog = null;
      else if (m.method === 'Page.frameNavigated') { s.mainFrame = m.params.frame.id; s.refs.byBackend.clear(); s.refs.byRef.clear(); }
      // Main-frame load tracking: a navigation counts from the moment it starts, not from when the
      // new document appears — on a slow site the old page still looks "complete" for a while.
      else if (m.method === 'Page.frameStartedLoading') { if (!s.mainFrame || m.params.frameId === s.mainFrame) s.loading = Date.now(); }
      else if (m.method === 'Page.frameStoppedLoading') { if (!s.mainFrame || m.params.frameId === s.mainFrame) s.loading = 0; }
    } else if (m.event === 'attached') {
      // A tab nobody is looking at does not run animation frames, so many pages never finish rendering.
      // Focus emulation makes the page behave as if it were in front, without touching the user's view.
      const s = st(m.tabId);
      s.focusEmu = true; s.loading = 0;
      bridge.request('cdp.send', { tabId: m.tabId, method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } }, 10000).catch(() => { s.focusEmu = false; });
      bridge.request('cdp.send', { tabId: m.tabId, method: 'Page.getFrameTree', params: {} }, 10000).then((r) => { s.mainFrame = r.frameTree.frame.id; }, () => {});
    } else if (m.event === 'tab_opened') {
      st(m.openerTabId).opened.push(m.tabId);
    } else if (m.event === 'detached') {
      const s = tabs.get(m.tabId);
      if (s) { s.dialog = null; s.focusEmu = false; s.loading = 0; }
      if (m.reason === 'target_closed') { tabs.delete(m.tabId); if (current === m.tabId) current = null; }
    }
  });
  bridge.on('offline', () => { tabs.clear(); });
  bridge.on('online', () => { bridge.request('events.subscribe', { methods: ['Page.frameStartedLoading', 'Page.frameStoppedLoading'] }).catch(() => {}); });
  const loading = (s) => s.loading && Date.now() - s.loading < 60000;

  // ---- CDP plumbing ----------------------------------------------------------------
  function tracked(tabId, method, params, timeout, allowDialog) {
    const s = st(tabId);
    if (s.dialog && !allowDialog) return Promise.reject(dialogError(s.dialog));
    const { promise, cancel } = bridge.call(method, params, timeout);
    if (allowDialog) return promise;
    s.inflight.add(cancel);
    return promise.finally(() => s.inflight.delete(cancel));
  }
  const cdp = (tabId, method, params = {}, { timeout = 30000, allowDialog = false } = {}) =>
    tracked(tabId, 'cdp.send', { tabId, method, params }, timeout, allowDialog).catch(translate);
  /** commands: [[method, params, delayMs?]...] → array of results; throws on the first failed command unless keepGoing. */
  async function batch(tabId, commands, { timeout = 30000, keepGoing = false } = {}) {
    const out = await tracked(tabId, 'cdp.batch', { tabId, keepGoing, commands: commands.map(([method, params, delay]) => ({ method, params: params || {}, delay })) }, timeout, false).catch(translate);
    if (keepGoing) return out;
    const bad = out.find((r) => r.error);
    if (bad) translate(new BridgeError(bad.error.code, bad.error.message));
    return out.map((r) => r.result);
  }
  function translate(e) {
    if (e instanceof BridgeError && e.code === 'cdp_error' && /no node with given id|could not find node|does not belong to the document|node is detached/i.test(e.message)) {
      throw new ToolError('stale', '这个元素已经不在页面上了（页面变了），请重新 `mychrome snapshot` 再操作');
    }
    throw e;
  }
  const fatal = (e) => FATAL.has(e.code);

  async function evaluate(tabId, expression, { timeout = 30000, byValue = true } = {}) {
    const r = await cdp(tabId, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: byValue, userGesture: true }, { timeout });
    if (r.exceptionDetails) throw new ToolError('js_error', describeException(r.exceptionDetails));
    return byValue ? r.result.value : r.result;
  }
  function describeException(d) {
    const ex = d.exception || {};
    return 'JS 报错：' + String(ex.description || ex.value || d.text || 'unknown').split('\n').slice(0, 4).join('\n');
  }

  /** Wait until the main frame has finished loading. notBlank: a fresh tab starts on about:blank, which is not the page we asked for. */
  async function waitForLoad(tabId, timeout = 15000, { notBlank = false } = {}) {
    const end = Date.now() + timeout, s = st(tabId);
    const expr = notBlank ? `location.href === 'about:blank' ? 'blank' : document.readyState` : 'document.readyState';
    await sleep(120);
    while (Date.now() < end) {
      if (!loading(s)) {
        try { if (await evaluate(tabId, expr, { timeout: 5000 }) === 'complete' && !loading(s)) return true; } catch (e) { if (fatal(e)) throw e; }
      }
      await sleep(200);
    }
    return false;
  }
  async function pageInfo(tabId) {
    try { return await evaluate(tabId, PAGE_INFO, { timeout: 8000 }); } catch (e) {
      if (fatal(e)) throw e;
      const t = await bridge.request('tabs.get', { tabId });
      return { url: t.url, title: t.title, ready: t.status };
    }
  }
  const describe = (info, loaded = true) => `${info.title || '(无标题)'}\n${info.url}${loaded ? '' : '\n（页面还在加载，内容可能不完整）'}`;

  async function resolveTab(arg) {
    if (arg === 'active') {
      const list = await bridge.request('tabs.list');
      const t = list.find((x) => x.focused) || list.find((x) => x.active);
      if (!t) throw new ToolError('no_tab', '没有找到正在看的标签页');
      return t.id;
    }
    if (arg != null && arg !== '') {
      const id = Number(arg);
      if (!Number.isInteger(id)) throw new ToolError('bad_args', '标签页要写 id（数字）或 active');
      return id;
    }
    if (current != null) return current;
    throw new ToolError('no_tab', '还没有选定标签页。先 `mychrome tabs` 看列表，然后 `mychrome select <id>`（或 `mychrome select active` 选我正在看的那个，或 `mychrome open <网址>` 新开一个）');
  }

  // ---- element targeting -------------------------------------------------------------
  async function resolveNode(tabId, a) {
    if (a.ref) {
      const ref = String(a.ref).replace(/^\[?ref=/, '').replace(/\]$/, '');
      const info = st(tabId).refs.byRef.get(ref);
      if (!info) throw new ToolError('bad_ref', `没有 ${ref} 这个 ref（页面可能已经跳转或刷新），请重新 \`mychrome snapshot\``);
      return { backendNodeId: info.backendNodeId, label: info.name ? `${info.role} ${JSON.stringify(info.name)}` : `${info.role} [${ref}]` };
    }
    const expression = a.selector ? `document.querySelector(${JSON.stringify(a.selector)})` : `(${FIND_BY_TEXT})(${JSON.stringify(a.text)})`;
    const r = await cdp(tabId, 'Runtime.evaluate', { expression, returnByValue: false });
    if (r.exceptionDetails) throw new ToolError('js_error', describeException(r.exceptionDetails));
    if (!r.result.objectId) throw new ToolError('not_found', a.selector ? `页面上没有匹配 ${a.selector} 的元素` : `页面上没有找到可见的文字 ${JSON.stringify(a.text)}`);
    const d = await cdp(tabId, 'DOM.describeNode', { objectId: r.result.objectId });
    cdp(tabId, 'Runtime.releaseObject', { objectId: r.result.objectId }).catch(() => {});
    return { backendNodeId: d.node.backendNodeId, label: a.selector || JSON.stringify(a.text) };
  }
  const hasTarget = (a) => Boolean(a.ref || a.selector || a.text);

  /** Viewport point at the middle of the element's visible part, or null if it has no box. */
  async function pointFor(tabId, backendNodeId) {
    const [, quadsR, metricsR] = await batch(tabId, [
      ['DOM.scrollIntoViewIfNeeded', { backendNodeId }],
      ['DOM.getContentQuads', { backendNodeId }],
      ['Page.getLayoutMetrics', {}],
    ], { keepGoing: true });
    for (const r of [quadsR, metricsR]) if (r && r.error) translate(new BridgeError(r.error.code, r.error.message));
    if (!quadsR || !metricsR) throw new ToolError('browser_error', '浏览器没有返回元素位置');
    const vv = metricsR.result.cssVisualViewport || metricsR.result.visualViewport;
    const W = vv.clientWidth, H = vv.clientHeight;
    for (const q of quadsR.result.quads || []) {
      const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
      const x0 = Math.max(0, Math.min(...xs)), x1 = Math.min(W, Math.max(...xs)), y0 = Math.max(0, Math.min(...ys)), y1 = Math.min(H, Math.max(...ys));
      if (x1 - x0 >= 1 && y1 - y0 >= 1) return { x: Math.round((x0 + x1) / 2), y: Math.round((y0 + y1) / 2) };
    }
    return null;
  }
  const mouse = (type, p, extra = {}) => ['Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'none', buttons: 0, ...extra }];
  async function clickAt(tabId, p, { double = false, right = false } = {}) {
    const button = right ? 'right' : 'left', buttons = right ? 2 : 1;
    // 40 ms between press and release: some pages ignore a zero-length click.
    const cmds = [mouse('mouseMoved', p), [...mouse('mousePressed', p, { button, buttons, clickCount: 1 }), 40], mouse('mouseReleased', p, { button, buttons: 0, clickCount: 1 })];
    if (double) cmds.push(mouse('mousePressed', p, { button, buttons, clickCount: 2 }), mouse('mouseReleased', p, { button, buttons: 0, clickCount: 2 }));
    await batch(tabId, cmds);
  }
  async function focusEmulation(tabId) {
    const s = st(tabId);
    if (s.focusEmu) return;
    try { await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }); s.focusEmu = true; } catch (e) { if (fatal(e)) throw e; }
  }
  /**
   * After an action: wait for the page to finish reacting. Most sites answer a click by fetching
   * something and redrawing, with no page load at all, so "load finished" is not enough: wait for
   * the requests the action started, then for any main-frame navigation, then for the DOM to stop moving.
   */
  async function settle(tabId, before, startedAt = Date.now()) {
    const s = st(tabId);
    await sleep(200);
    if (s.dialog) throw dialogError(s.dialog);
    // Older extensions do not have net.quiet: that only costs the network part of the wait.
    await bridge.request('net.quiet', { tabId, windowMs: Date.now() - startedAt + 300, quietMs: 300, maxMs: 4000 }, 9000).catch((e) => { if (fatal(e)) throw e; });
    const end = Date.now() + 15000;
    while (loading(s) && Date.now() < end) await sleep(100);
    let info;
    try { info = await evaluate(tabId, DOM_QUIET, { timeout: 6000 }); } catch (e) { if (fatal(e)) throw e; }
    if (!info || info.ready !== 'complete' || loading(s)) {
      const loaded = await waitForLoad(tabId, 12000);
      info = await pageInfo(tabId);
      return { info, navigated: Boolean(before && info.url !== before.url), loaded };
    }
    return { info, navigated: Boolean(before && info.url !== before.url), loaded: true };
  }
  const afterText = (r) => (r.navigated ? `\n页面跳转到了：${describe(r.info, r.loaded)}` : '');
  /** Run an action, then describe what the page did in response (navigation, dialog, new tab). */
  async function act(tabId, before, action, { wait = true } = {}) {
    const s = st(tabId), startedAt = Date.now();
    s.opened.length = 0;
    let text = '';
    try {
      await action();
      if (wait) text = afterText(await settle(tabId, before, startedAt)); else await sleep(150);
    } catch (e) {
      if (e.code !== 'dialog') throw e;
      text = `\n${e.message}`;
    }
    const opened = s.opened.splice(0);
    if (opened.length) text += `\n页面打开了新标签页：${opened.join('、')}（用 \`mychrome select ${opened[0]}\` 切过去操作）`;
    return text;
  }

  async function keyCommands(combo) {
    const { modifiers, mods, key } = parseKey(combo);
    const cmds = [];
    for (const m of mods) cmds.push(['Input.dispatchKeyEvent', { type: 'rawKeyDown', key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, nativeVirtualKeyCode: m.vk }]);
    const base = { key: key.key, code: key.code, windowsVirtualKeyCode: key.vk, nativeVirtualKeyCode: key.vk, modifiers };
    const down = { ...base, type: key.text ? 'keyDown' : 'rawKeyDown' };
    if (key.text) { down.text = key.text; down.unmodifiedText = key.text; }
    const edit = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' }[String(key.key).toLowerCase()];
    if (edit && (modifiers & 6) && !(modifiers & 1)) down.commands = [edit];
    cmds.push(['Input.dispatchKeyEvent', down], ['Input.dispatchKeyEvent', { ...base, type: 'keyUp' }]);
    for (const m of [...mods].reverse()) cmds.push(['Input.dispatchKeyEvent', { type: 'keyUp', key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, nativeVirtualKeyCode: m.vk }]);
    return cmds;
  }

  // ---- tools -------------------------------------------------------------------------
  const TOOLS = {
    async status() {
      const info = bridge.info;
      if (!info) return { text: 'Chrome 未连接。请确认电脑上的 Chrome 开着，并且「mintcli Chrome Bridge」扩展图标显示 ON。', data: { connected: false } };
      const ext = await bridge.request('info', {}, 8000).catch(() => null);
      return {
        text: `Chrome 已连接（扩展 v${info.version}）\n${info.ua}\n当前选定的标签页：${current ?? '无'}${ext && ext.paused ? '\n注意：用户在浏览器里暂停了操控' : ''}${ext && ext.scope === 'owned' ? '\n范围：只能操作 agent 自己打开的标签页' : ''}`,
        data: { connected: true, current, browser: info, extension: ext },
      };
    },

    async tabs() {
      const list = await bridge.request('tabs.list');
      const lines = list.map((t) => `${t.id === current ? '→' : ' '} ${t.id}${t.focused ? ' [正在看]' : t.active ? ' [窗口当前页]' : ''}${t.owned ? ' [agent 打开]' : ''}  ${t.title || '(无标题)'}\n      ${t.url}`);
      return { text: list.length ? `${list.length} 个标签页（→ 是当前选定的）：\n${lines.join('\n')}` : '没有可用的标签页', data: list };
    },

    async open(a, entry) {
      const url = normalizeUrl(a.url);
      const t = await bridge.request('tabs.create', { url, active: Boolean(a.focus) });
      current = t.id; entry.tab = t.id; entry.note = url;
      const loaded = await waitForLoad(t.id, 25000, { notBlank: url !== 'about:blank' });
      return { text: `已在新标签页打开（id ${t.id}，已设为当前标签页）：\n${describe(await pageInfo(t.id), loaded)}`, data: { tabId: t.id } };
    },

    async select(a, entry) {
      const id = await resolveTab(a.target ?? a.tab);
      const t = a.focus ? await bridge.request('tabs.activate', { tabId: id, focusWindow: true }) : await bridge.request('tabs.get', { tabId: id });
      current = id; entry.tab = id;
      return { text: `当前标签页设为 ${id}：${t.title || '(无标题)'}\n${t.url}`, data: t };
    },

    async goto(a, entry) {
      const url = normalizeUrl(a.url);
      if (a.tab == null && current == null) return TOOLS.open({ url }, entry);
      const tabId = await resolveTab(a.tab); entry.tab = tabId; entry.note = url;
      const r = await cdp(tabId, 'Page.navigate', { url });
      if (r.errorText && r.errorText !== 'net::ERR_ABORTED') throw new ToolError('nav_failed', `打不开 ${url}：${r.errorText}`);
      const loaded = await waitForLoad(tabId, 20000);
      return { text: describe(await pageInfo(tabId), loaded) };
    },

    async back(a, entry) { return history(a, entry, -1); },
    async forward(a, entry) { return history(a, entry, 1); },
    async reload(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      await cdp(tabId, 'Page.reload', {});
      const loaded = await waitForLoad(tabId, 20000);
      return { text: describe(await pageInfo(tabId), loaded) };
    },

    async snapshot(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const s = st(tabId);
      const [tree, info] = await Promise.all([cdp(tabId, 'Accessibility.getFullAXTree', {}, { timeout: 45000 }), pageInfo(tabId)]);
      const opts = { interactiveOnly: Boolean(a.interactive), urls: Boolean(a.urls), frames: new Map() };
      const notes = [];
      const frames = iframeNodes(tree.nodes).slice(0, MAX_FRAMES);
      if (frames.length) {
        const described = await batch(tabId, frames.map((backendNodeId) => ['DOM.describeNode', { backendNodeId }]), { keepGoing: true });
        const frameIds = described.map((d) => (d && d.result && d.result.node.frameId) || null);
        const wanted = frameIds.map((id, i) => [id, frames[i]]).filter(([id]) => id);
        if (wanted.length) {
          const trees = await batch(tabId, wanted.map(([frameId]) => ['Accessibility.getFullAXTree', { frameId }]), { keepGoing: true, timeout: 45000 });
          let cross = 0;
          trees.forEach((t, i) => {
            if (t && t.result) opts.frames.set(wanted[i][1], renderTree(t.result.nodes, s.refs, { ...opts, frames: new Map() }));
            else cross++;
          });
          if (cross) notes.push(`有 ${cross} 个跨站 iframe 的内容读不到`);
        }
      }
      let text = renderTree(tree.nodes, s.refs, opts).join('\n');
      const max = Number(a.max) > 0 ? Number(a.max) : 40000;
      if (text.length > max) { notes.push(`快照共 ${text.length} 字符，只显示前 ${max}（可加 --interactive 只看可操作元素，或 --max 调大）`); text = text.slice(0, max); }
      if (info.ready !== 'complete') notes.push('页面还在加载');
      return { text: `${info.title || '(无标题)'}\n${info.url}\n\n${text || '(页面没有可读内容)'}${notes.length ? '\n\n（' + notes.join('；') + '）' : ''}` };
    },

    async click(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const before = await pageInfo(tabId);
      const opt = { double: Boolean(a.double), right: Boolean(a.right) };
      if (a.xy) {
        const [x, y] = String(a.xy).split(',').map(Number);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ToolError('bad_args', '--xy 要写成 x,y（视口里的 CSS 像素）');
        entry.note = `(${x},${y})`;
        return { text: `已点击坐标 (${x}, ${y})` + await act(tabId, before, () => clickAt(tabId, { x, y }, opt)) };
      }
      if (!hasTarget(a)) throw new ToolError('bad_args', '要点什么？给 ref（如 e12）、--text、--selector 或 --xy');
      const node = await resolveNode(tabId, a); entry.note = node.label;
      const p = await pointFor(tabId, node.backendNodeId);
      const after = await act(tabId, before, async () => {
        if (p) return clickAt(tabId, p, opt);
        // No box (hidden or zero-size): fall back to a synthetic click so menus/inputs still respond.
        const { object } = await cdp(tabId, 'DOM.resolveNode', { backendNodeId: node.backendNodeId });
        await cdp(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function(){ this.click(); }', userGesture: true });
      });
      return { text: `已点击 ${node.label}${p ? '' : '（元素不可见，用了模拟点击）'}` + after };
    },

    async hover(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      if (!hasTarget(a)) throw new ToolError('bad_args', '要悬停在哪？给 ref、--text 或 --selector');
      const node = await resolveNode(tabId, a); entry.note = node.label;
      const p = await pointFor(tabId, node.backendNodeId);
      if (!p) throw new ToolError('not_visible', `${node.label} 不可见，没法悬停`);
      await batch(tabId, [mouse('mouseMoved', p)]);
      await sleep(200);
      return { text: `鼠标已移到 ${node.label}` };
    },

    async type(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const text = String(a.value ?? '');
      const before = await pageInfo(tabId);
      await focusEmulation(tabId);
      let label = '当前焦点所在的输入框';
      if (hasTarget(a)) {
        const node = await resolveNode(tabId, a); label = node.label;
        const r = await batch(tabId, [['DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendNodeId }], ['DOM.focus', { backendNodeId: node.backendNodeId }]], { keepGoing: true });
        if (r[1] && r[1].error) {
          if (/no node|could not find node|not belong/i.test(r[1].error.message)) translate(new BridgeError('cdp_error', r[1].error.message));
          const p = await pointFor(tabId, node.backendNodeId);
          if (!p) throw new ToolError('not_visible', `${label} 不可见也无法聚焦，没法输入`);
          await clickAt(tabId, p);
        }
      }
      entry.note = `${label}（${[...text].length} 个字符）`;
      const cmds = [];
      if (!a.append) {
        const kind = await evaluate(tabId, SELECT_ACTIVE);
        if (kind === 'none') throw new ToolError('no_focus', '页面上没有聚焦的输入框：请给出要输入的元素（ref / --selector / --text）');
        if (!text) cmds.push(['Runtime.evaluate', { expression: `document.execCommand('delete')` }]);
      }
      if (text) cmds.push(['Input.insertText', { text }]);
      if (a.submit) cmds.push(...(await keyCommands('Enter')));
      const after = await act(tabId, before, async () => { if (cmds.length) await batch(tabId, cmds); }, { wait: Boolean(a.submit) });
      return { text: `已在 ${label} ${a.append ? '追加' : '填入'} ${[...text].length} 个字符${a.submit ? '并按了回车' : ''}` + after };
    },

    async key(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId; entry.note = String(a.key);
      const before = await pageInfo(tabId);
      await focusEmulation(tabId);
      const cmds = await keyCommands(a.key);
      return { text: `已按 ${a.key}` + await act(tabId, before, () => batch(tabId, cmds)) };
    },

    async scroll(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const dir = String(a.amount ?? 'down').toLowerCase(); entry.note = dir;
      let p = null;
      if (hasTarget(a)) { const n = await resolveNode(tabId, a); p = await pointFor(tabId, n.backendNodeId); }
      if (a.wheel) {
        // Real wheel events, for pages that listen to the wheel themselves (maps, canvases). Needs a visible tab.
        const m = await cdp(tabId, 'Page.getLayoutMetrics', {});
        const vv = m.cssVisualViewport || m.visualViewport;
        const dy = dir === 'down' ? Math.round(vv.clientHeight * 0.8) : dir === 'up' ? -Math.round(vv.clientHeight * 0.8) : Number(dir);
        if (!Number.isFinite(dy)) throw new ToolError('bad_args', '--wheel 时滚动量写 down / up 或像素数（负数向上）');
        await batch(tabId, [mouse('mouseWheel', p || { x: Math.round(vv.clientWidth / 2), y: Math.round(vv.clientHeight / 2) }, { deltaX: 0, deltaY: dy })]);
        await sleep(500);
      } else if (!['down', 'up', 'top', 'bottom'].includes(dir) && !Number.isFinite(Number(dir))) {
        throw new ToolError('bad_args', '滚动量写 down / up / top / bottom 或像素数（负数向上）');
      }
      const pos = await evaluate(tabId, `(${SCROLL})(${JSON.stringify(a.wheel ? 'none' : dir)}, ${p ? p.x : 'null'}, ${p ? p.y : 'null'})`);
      return { text: `已滚动${pos.where === 'element' ? '（页面内的滚动区域）' : ''}：位置 ${pos.y} / ${pos.max}${pos.moved || a.wheel ? '' : '，已经到头了'}` };
    },

    async 'select-option'(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      if (!hasTarget(a)) throw new ToolError('bad_args', '要选哪个下拉框？给 ref 或 --selector');
      const values = [].concat(a.values ?? []).map(String);
      if (!values.length) throw new ToolError('bad_args', '没有给出要选的选项');
      const node = await resolveNode(tabId, a); entry.note = `${node.label} = ${values.join(', ')}`;
      const { object } = await cdp(tabId, 'DOM.resolveNode', { backendNodeId: node.backendNodeId });
      const r = await cdp(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, arguments: [{ value: values }], functionDeclaration: `function(values){
        if (this.tagName !== 'SELECT') return { error: '这个元素不是 <select> 下拉框（自定义下拉请用 click 展开后再点选项）' };
        const want = values.map((v) => v.trim().toLowerCase()), picked = [];
        for (const o of this.options) { const hit = want.includes(o.value.toLowerCase()) || want.includes(o.text.trim().toLowerCase()); if (this.multiple) o.selected = hit; else if (hit && !picked.length) o.selected = true; if (hit) picked.push(o.text.trim()); }
        if (!picked.length) return { error: '没有匹配的选项。可选：' + [...this.options].map((o) => o.text.trim()).slice(0, 40).join(' | ') };
        this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
        return { picked };
      }` });
      if (r.exceptionDetails) throw new ToolError('js_error', describeException(r.exceptionDetails));
      if (r.result.value.error) throw new ToolError('not_found', r.result.value.error);
      return { text: `已选择：${r.result.value.picked.join('、')}` };
    },

    async text(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const max = Number(a.max) > 0 ? Number(a.max) : 20000;
      const r = await evaluate(tabId, `(() => { const el = ${a.selector ? `document.querySelector(${JSON.stringify(a.selector)})` : 'document.body'}; if (!el) return null; const t = el.innerText || ''; return { total: t.length, text: t.slice(0, ${max}), title: document.title, url: location.href }; })()`);
      if (!r) throw new ToolError('not_found', a.selector ? `页面上没有匹配 ${a.selector} 的元素` : '页面还没有内容（可能还在加载）');
      return { text: `${r.title}\n${r.url}\n\n${r.text}${r.total > max ? `\n\n（全文 ${r.total} 字符，只显示前 ${max}；可加 --max 调大或用 --selector 缩小范围）` : ''}` };
    },

    async html(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const html = await evaluate(tabId, `(() => { const el = ${a.selector ? `document.querySelector(${JSON.stringify(a.selector)})` : 'document.documentElement'}; return el ? el.outerHTML : null; })()`);
      if (html == null) throw new ToolError('not_found', `页面上没有匹配 ${a.selector} 的元素`);
      return { text: html, html };
    },

    async eval(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const code = String(a.code ?? '');
      if (!code.trim()) throw new ToolError('bad_args', '没有给出要执行的 JS');
      // replMode lets the agent re-declare let/const between calls and use top-level await.
      const r = await cdp(tabId, 'Runtime.evaluate', { expression: code, replMode: true, awaitPromise: true, returnByValue: false, userGesture: true }, { timeout: 60000 });
      if (r.exceptionDetails) throw new ToolError('js_error', describeException(r.exceptionDetails));
      let res = r.result;
      if (res.subtype === 'promise' && res.objectId) {
        const w = await cdp(tabId, 'Runtime.awaitPromise', { promiseObjectId: res.objectId, returnByValue: false }, { timeout: 60000 });
        if (w.exceptionDetails) throw new ToolError('js_error', describeException(w.exceptionDetails));
        res = w.result;
      }
      let value;
      if (res.type === 'undefined') value = undefined;
      else if ('value' in res) value = res.value;
      else if (res.unserializableValue) value = res.unserializableValue;
      else if (res.objectId && res.type === 'object' && !['node', 'error', 'regexp', 'date', 'promise', 'weakmap', 'weakset'].includes(res.subtype)) {
        const j = await cdp(tabId, 'Runtime.callFunctionOn', { objectId: res.objectId, returnByValue: true,
          functionDeclaration: 'function(){ try { return JSON.parse(JSON.stringify(this instanceof Map || this instanceof Set ? [...this] : this)); } catch (e) { return String(this); } }' }).catch((e) => { if (fatal(e)) throw e; return null; });
        value = j && !j.exceptionDetails && 'value' in j.result ? j.result.value : res.description;
      } else value = res.description;
      if (res.objectId) cdp(tabId, 'Runtime.releaseObject', { objectId: res.objectId }).catch(() => {});
      return { text: value === undefined ? 'undefined' : typeof value === 'string' ? value : JSON.stringify(value, null, 2), data: value };
    },

    async screenshot(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const [m, dpr] = await batch(tabId, [['Page.getLayoutMetrics', {}], ['Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true }]]);
      const ratio = Number(dpr.result.value) || 1;
      const scale = a.hires ? 1 : 1 / ratio;
      const params = { format: a.jpeg ? 'jpeg' : 'png' };
      if (a.jpeg) params.quality = 80;
      let note = '';
      if (a.full) {
        const size = m.cssContentSize || m.contentSize;
        const height = Math.min(Math.ceil(size.height), 12000);
        if (size.height > height) note = `（页面高 ${Math.ceil(size.height)}px，只截了前 ${height}px）`;
        params.captureBeyondViewport = true;
        params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height, scale };
      } else {
        // Always clip, even at 1:1: an unclipped capture of a tab nobody is looking at never returns.
        const vv = m.cssVisualViewport || m.visualViewport;
        params.clip = { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale };
      }
      // Chrome only paints the tab that is in front of its window, so a background tab is shown for
      // a moment and the user's own tab is put back afterwards.
      const tab = await bridge.request('tabs.get', { tabId });
      let previous = null, shot;
      if (!tab.active) {
        previous = (await bridge.request('tabs.activate', { tabId })).previous;
        note += '（该标签页在后台，截图时临时切过去了一下）';
        await sleep(250);
      }
      try { shot = await cdp(tabId, 'Page.captureScreenshot', params, { timeout: 15000 }); } catch (e) {
        if (e.code !== 'timeout') throw e;
        throw new ToolError('not_visible', '截图超时：Chrome 窗口可能最小化了或被完全挡住，页面没有在渲染。请用户把 Chrome 窗口露出来，或用 `mychrome select <id> --focus` 把它切到前台后再试');
      } finally {
        if (previous != null) await bridge.request('tabs.activate', { tabId: previous }).catch(() => {});
      }
      return { text: `已截图${note}`, image: { mime: a.jpeg ? 'image/jpeg' : 'image/png', base64: shot.data } };
    },

    async wait(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      if (a.ms != null && !a.text && !a.gone && !a.url && !a.selector) { const ms = Math.min(Math.max(Number(a.ms) || 0, 0), 60000); await sleep(ms); return { text: `已等待 ${ms} 毫秒` }; }
      const timeout = Math.min(Math.max(Number(a.timeout) || 15, 1), 120) * 1000;
      const body = `(document.body ? document.body.innerText : '')`;
      const cond = a.text ? `${body}.includes(${JSON.stringify(a.text)})` : a.gone ? `!${body}.includes(${JSON.stringify(a.gone)})`
        : a.url ? `location.href.includes(${JSON.stringify(a.url)})` : a.selector ? `!!document.querySelector(${JSON.stringify(a.selector)})` : null;
      if (!cond) throw new ToolError('bad_args', '等什么？用 --text、--gone、--url、--selector，或直接给毫秒数');
      entry.note = a.text || a.gone || a.url || a.selector;
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        try { if (await evaluate(tabId, cond, { timeout: 5000 })) return { text: `条件已满足（${entry.note}）` }; } catch (e) { if (fatal(e)) throw e; }
        await sleep(400);
      }
      throw new ToolError('wait_timeout', `等了 ${timeout / 1000} 秒，条件仍未满足（${entry.note}）`);
    },

    async dialog(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId;
      const s = st(tabId);
      const accept = String(a.action || 'accept') !== 'dismiss';
      const d = s.dialog;
      await cdp(tabId, 'Page.handleJavaScriptDialog', { accept, ...(a.value != null ? { promptText: String(a.value) } : {}) }, { allowDialog: true });
      s.dialog = null;
      return { text: `已${accept ? '确认' : '取消'}对话框${d ? `：${JSON.stringify(d.message || '')}` : ''}` };
    },

    async close(a, entry) {
      const id = await resolveTab(a.target ?? a.tab); entry.tab = id;
      await bridge.request('tabs.close', { tabId: id });
      tabs.delete(id);
      if (current === id) current = null;
      return { text: `已关闭标签页 ${id}` };
    },

    async release(a) {
      if (a.tab != null) { const id = await resolveTab(a.tab); await bridge.request('cdp.detach', { tabId: id }); tabs.delete(id); return { text: `已断开标签页 ${id} 的调试连接` }; }
      const r = await bridge.request('cdp.detachAll');
      tabs.clear();
      return { text: `已断开 ${r.detached.length} 个标签页的调试连接（浏览器顶部的调试提示条会消失）` };
    },

    async cdp(a, entry) {
      const tabId = await resolveTab(a.tab); entry.tab = tabId; entry.note = String(a.method);
      const r = await cdp(tabId, String(a.method), a.params && typeof a.params === 'object' ? a.params : {}, { timeout: 60000 });
      return { text: JSON.stringify(r, null, 2), data: r };
    },
  };

  async function history(a, entry, step) {
    const tabId = await resolveTab(a.tab); entry.tab = tabId;
    const h = await cdp(tabId, 'Page.getNavigationHistory', {});
    const target = h.entries[h.currentIndex + step];
    if (!target) throw new ToolError('no_history', step < 0 ? '已经是最早的页面，不能再后退' : '已经是最新的页面，不能再前进');
    // Going back inside a single-page app is not a page load: settle() waits for either kind.
    const before = await pageInfo(tabId), startedAt = Date.now();
    await cdp(tabId, 'Page.navigateToHistoryEntry', { entryId: target.id });
    const r = await settle(tabId, before, startedAt);
    return { text: describe(r.info, r.loaded) };
  }
  function normalizeUrl(u) {
    const s = String(u || '').trim();
    if (!s) throw new ToolError('bad_args', '没有给出网址');
    if (s === 'about:blank' || /^https?:\/\//i.test(s)) return s;
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[\w.-]+:\d+/.test(s)) throw new ToolError('bad_url', '只支持 http/https 网址');
    return (/^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?(\/|$)/i.test(s) ? 'http://' : 'https://') + s;
  }
  function touchIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (bridge.online) bridge.request('cdp.detachAll').then(() => log('idle: detached all tabs'), () => {}); tabs.clear(); }, IDLE_DETACH_MS);
    idleTimer.unref?.();
  }

  async function run(tool, args = {}) {
    const fn = Object.prototype.hasOwnProperty.call(TOOLS, tool) ? TOOLS[tool] : null;
    if (!fn) throw new ToolError('unknown_tool', `没有 ${tool} 这个命令`);
    const entry = { at: Date.now(), tool, tab: null, ok: true, ms: 0, note: '' };
    try {
      return await fn(args || {}, entry);
    } catch (e) {
      entry.ok = false; entry.error = String(e.message || e).slice(0, 200);
      throw e;
    } finally {
      entry.ms = Date.now() - entry.at;
      entry.note = String(entry.note || '').slice(0, 160);
      if (tool !== 'status') { activity.push(entry); if (activity.length > 100) activity.shift(); }
      touchIdle();
    }
  }

  return { run, names: Object.keys(TOOLS), activity: () => activity.slice(-50).reverse(), current: () => current };
}
