// 我的 Chrome — plugin tab: connection status, extension download + pairing, agent usage, recent activity.
const css = `
.mc{font:14px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;max-width:780px;margin:0 auto;padding:24px 20px;color:var(--mc-fg)}
.mc h2{font-size:18px;margin:0 0 4px}.mc .sub{color:var(--mc-mute);margin:0 0 20px;font-size:13px}
.mc .card{border:1px solid var(--mc-line);border-radius:12px;padding:16px 18px;margin-bottom:14px;background:var(--mc-card)}
.mc .card h3{font-size:14px;margin:0 0 10px;display:flex;align-items:center;gap:8px}
.mc .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.mc button{padding:7px 14px;border-radius:8px;border:1px solid var(--mc-line);background:var(--mc-bg);color:var(--mc-fg);cursor:pointer;font:inherit}
.mc button.primary{background:#10b981;border-color:#10b981;color:#fff}.mc button:disabled{opacity:.5;cursor:default}
.mc .kv{display:flex;justify-content:space-between;gap:16px;padding:7px 0;border-top:1px solid var(--mc-line)}.mc .kv:first-of-type{border-top:0}
.mc .kv>div:last-child{text-align:right;color:var(--mc-mute);word-break:break-all;max-width:70%}
.mc .dot{width:10px;height:10px;border-radius:50%;background:#9ca3af;display:inline-block}.mc .dot.on{background:#10b981}
.mc .ok{color:#10b981}.mc .bad{color:#ef4444}.mc .warn{color:#d97706}.mc .mute{color:var(--mc-mute)}
.mc .msg{font-size:13px;min-height:1.2em;margin-top:8px}
.mc code{font-size:12px;background:var(--mc-chip);padding:1px 6px;border-radius:6px}
.mc pre{white-space:pre;overflow-x:auto;font-size:12px;background:var(--mc-bg);border:1px solid var(--mc-line);border-radius:8px;padding:10px;margin:8px 0 0}
.mc ol{margin:0;padding-left:20px}.mc ol li{margin:6px 0}
.mc ul{margin:0;padding-left:18px}.mc ul li{margin:4px 0}
.mc .act{font-size:12px;border-top:1px solid var(--mc-line);padding:5px 0;display:flex;gap:10px}.mc .act:first-child{border-top:0}
.mc .act time{color:var(--mc-mute);flex:none;width:62px}.mc .act b{flex:none;width:96px;font-weight:600}.mc .act span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--mc-mute)}
.mc .tabs{max-height:260px;overflow:auto;margin-top:8px;border:1px solid var(--mc-line);border-radius:8px;padding:6px 10px;font-size:12px}
.mc .tabs div{padding:3px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`;
const THEMES = {
  dark: { '--mc-fg': '#e5e7eb', '--mc-mute': '#9ca3af', '--mc-line': '#2f3542', '--mc-card': '#171b22', '--mc-bg': '#0f1217', '--mc-chip': '#2a303b' },
  light: { '--mc-fg': '#1f2328', '--mc-mute': '#6b7280', '--mc-line': '#e7e2da', '--mc-card': '#ffffff', '--mc-bg': '#faf9f7', '--mc-chip': '#eee9e1' },
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clock = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
function ago(ms) {
  if (!ms) return '—';
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`;
}
function browserName(ua) {
  const v = /(Edg|Chrome)\/(\d+)/.exec(ua || '');
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : '';
  return v ? `${v[1] === 'Edg' ? 'Edge' : 'Chrome'} ${v[2]}${os ? ' · ' + os : ''}` : (ua || '未知');
}

let timer = null, unsub = null, activeMount = 0;
export async function mount(el, api) {
  clearInterval(timer); timer = null; unsub?.(); unsub = null;
  const mountId = ++activeMount;
  const isDisposed = () => mountId !== activeMount;
  const root = document.createElement('div'); root.className = 'mc';
  const style = document.createElement('style'); style.textContent = css;
  el.replaceChildren(style, root);
  const theme = () => { if (isDisposed()) return; for (const [k, v] of Object.entries(THEMES[api.context.theme === 'light' ? 'light' : 'dark'])) root.style.setProperty(k, v); };
  theme(); unsub = api.onContextChange(theme);

  let st = null, msg = '', msgCls = '', busy = '', tabs = null, tabsErr = '';
  const call = async (m, p, b) => { try { return await api.rpc(m, p, b); } catch (e) { return { ok: false, error: '插件服务没有响应：' + e.message }; } };
  const say = (t, c = 'mute') => { msg = t; msgCls = c; render(); };

  function render() {
    if (!st) { root.innerHTML = '<p class="mute">加载中…</p>'; return; }
    const b = st.browser, acts = st.activity || [];
    root.innerHTML = `
<h2>我的 Chrome</h2>
<p class="sub">让这里的 agent 直接操作你电脑上的 Chrome——用的是你自己的浏览器和登录状态，不是服务器上另开的浏览器。浏览器里装一个小扩展，它主动连回这台服务器（走你自己的域名，不经过第三方）。agent 通过 <code>mychrome</code> 命令调用。</p>

<div class="card"><h3><span class="dot ${st.connected ? 'on' : ''}"></span>${st.connected ? '浏览器已连接' : '浏览器未连接'}</h3>
 ${st.bridgeError ? `<div class="msg bad">${esc(st.bridgeError)}</div>` : ''}
 ${st.connected ? `
 <div class="kv"><div>浏览器</div><div>${esc(browserName(b.ua))}</div></div>
 <div class="kv"><div>扩展版本</div><div>${esc(b.version)}${b.version !== st.extensionVersion ? ` <span class="warn">（最新是 ${esc(st.extensionVersion)}，重新下载并在扩展页点「重新加载」可更新）</span>` : ''}</div></div>
 <div class="kv"><div>连上的时间</div><div>${ago(b.since)} · 来自 ${esc(b.ip)}</div></div>
 <div class="kv"><div>agent 当前选定的标签页</div><div>${st.current ?? '无'}</div></div>` : `
 <div class="mute">电脑上的 Chrome 没开，或者扩展还没装 / 被关掉了。装好后扩展图标上会显示绿色的 ON。</div>`}
 <div class="row" style="margin-top:12px">
  <button id="mc-test" ${st.connected && busy !== 'test' ? '' : 'disabled'}>${busy === 'test' ? '读取中…' : '测试：列出标签页'}</button>
  ${st.connected ? '<button id="mc-kick">断开这个浏览器</button>' : ''}
  <button id="mc-refresh">刷新</button>
 </div>
 ${tabsErr ? `<div class="msg bad">${esc(tabsErr)}</div>` : ''}
 ${tabs ? `<div class="tabs">${tabs.length ? tabs.map((t) => `<div title="${esc(t.url)}">${t.focused ? '👁 ' : ''}${esc(t.title || t.url)} <span class="mute">— ${esc(t.url)}</span></div>`).join('') : '<span class="mute">没有可用的标签页</span>'}</div>` : ''}
</div>

<div class="card"><h3>安装到你的浏览器</h3>
 ${st.publicConfigured ? '' : '<div class="msg warn">还没有配置公网地址，扩展只能从本机连接。</div>'}
 <ol>
  <li><button class="primary" id="mc-dl" ${busy === 'dl' ? 'disabled' : ''}>${busy === 'dl' ? '打包中…' : '下载扩展（zip）'}</button> 然后解压，得到 <code>mintcli-chrome-bridge</code> 文件夹。</li>
  <li>在 Chrome 地址栏打开 <code>chrome://extensions</code>，打开右上角的「开发者模式」，点「加载已解压的扩展程序」，选刚才那个文件夹。</li>
  <li>扩展图标上出现绿色 <b>ON</b> 就连上了（连接码已经放在压缩包里，不用再填）。建议把图标固定到工具栏。</li>
 </ol>
 <div class="mute" style="font-size:12px;margin-top:8px">压缩包里带着你的连接码，不要发给别人。Edge 等 Chromium 浏览器也能装。地址：<code>${esc(st.publicUrl)}</code></div>
 <div class="row" style="margin-top:12px">
  <button id="mc-copy">复制连接码</button>
  <button id="mc-rotate">重新生成连接码</button>
  <span class="mute" style="font-size:12px">连接码生成于 ${ago(st.tokenIssuedAt)}</span>
 </div>
 <div class="msg ${msgCls}">${esc(msg)}</div>
</div>

<div class="card"><h3>agent 怎么用</h3>
 <div class="mute" style="font-size:13px">在对话里直接说就行，例如「用我的 Chrome 打开 xxx 帮我看看」。agent 在命令行里调用：</div>
 <pre>mychrome tabs                      # 列出标签页
mychrome select active             # 选我正在看的那个（或 mychrome open 网址 新开一个）
mychrome snapshot                  # 读页面结构，可操作的元素带 [ref=e12]
mychrome click e12                 # 点击；也可以 --text "按钮文字"
mychrome type e5 "内容" --submit   # 输入并回车
mychrome screenshot                # 截图
mychrome help                      # 全部命令</pre>
</div>

<div class="card"><h3>最近的操作</h3>
 ${acts.length ? acts.slice(0, 30).map((a) => `<div class="act"><time>${clock(a.at)}</time><b class="${a.ok ? '' : 'bad'}">${esc(a.tool)}${a.ok ? '' : ' ✕'}</b><span title="${esc(a.ok ? a.note : a.error)}">${esc(a.ok ? a.note : a.error)}</span><span style="flex:none">${a.ms} ms</span></div>`).join('') : '<div class="mute">还没有操作记录（重启后清空）</div>'}
</div>

<div class="card"><h3>你随时能管住它</h3>
 <ul>
  <li>点扩展图标：可以<b>立即暂停</b>、断开连接、把范围限制成「仅 agent 自己打开的标签页」，或者列出<b>禁止访问的网站</b>（比如网银、邮箱）。</li>
  <li>agent 操作某个标签页时，Chrome 顶部会出现「正在调试此浏览器」的提示条——点它的「取消」就是急停，之后要在扩展里点「恢复」才能继续。</li>
  <li>扩展不开放读取 Cookie、清缓存、访问其他浏览器目标这些接口；无痕窗口不可用；只能打开 http/https 网址。</li>
  <li>10 分钟没有操作会自动断开调试连接，提示条随之消失。在「设置 → 插件」里关掉本插件则整个通道停用。</li>
 </ul>
</div>`;

    root.querySelector('#mc-refresh').onclick = () => { tabs = null; tabsErr = ''; load(); };
    root.querySelector('#mc-test').onclick = async () => {
      busy = 'test'; tabsErr = ''; render();
      const r = await call('POST', '/test'); busy = '';
      if (r.ok) tabs = r.tabs; else { tabs = null; tabsErr = r.error || '读取失败'; }
      render();
    };
    const kick = root.querySelector('#mc-kick');
    if (kick) kick.onclick = async () => { const r = await call('POST', '/disconnect'); if (r.ok) st = r; tabs = null; render(); setTimeout(load, 1500); };
    root.querySelector('#mc-dl').onclick = async () => {
      busy = 'dl'; render();
      const r = await call('GET', '/extension'); busy = '';
      if (!r.ok) { say(r.error || '打包失败', 'bad'); return; }
      const bytes = Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0));
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' })); a.download = r.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      say('已开始下载 ' + r.filename, 'ok');
    };
    root.querySelector('#mc-copy').onclick = async () => {
      const r = await call('GET', '/setup');
      if (!r.ok) { say(r.error || '读取失败', 'bad'); return; }
      try { await navigator.clipboard.writeText(r.code); say('连接码已复制：在扩展弹窗里展开「更换连接码」粘贴进去', 'ok'); } catch { say('浏览器不允许自动复制，请手动复制：' + r.code, 'warn'); }
    };
    root.querySelector('#mc-rotate').onclick = async () => {
      if (!confirm('重新生成后，已安装的扩展会立刻断开，需要重新下载扩展或粘贴新的连接码。继续吗？')) return;
      const r = await call('POST', '/rotate');
      if (r.ok) { st = r; tabs = null; say('已重新生成。请重新下载扩展，或点「复制连接码」粘贴到扩展弹窗里。', 'ok'); } else say(r.error || '失败', 'bad');
    };
  }

  async function load() {
    const r = await call('GET', '/status');
    if (isDisposed()) return;
    if (r.ok) st = r; else if (!st) { root.innerHTML = `<p class="bad">${esc(r.error)}</p>`; return; }
    render();
  }
  render(); await load();
  if (isDisposed()) return;
  timer = setInterval(load, 5000);
}
export function unmount(el) { activeMount++; clearInterval(timer); timer = null; unsub?.(); unsub = null; el.replaceChildren(); }
