// Popup for mintcli Chrome Bridge: shows connection state and the user's safety controls.
const $ = (id) => document.getElementById(id);
const STATUS = { online: '已连接', connecting: '正在连接…', error: '连接出错', off: '未连接' };
let st = null, dirty = false;

function call(cmd, extra) {
  return new Promise((resolve) => chrome.runtime.sendMessage({ cmd, ...(extra || {}) }, (r) => {
    resolve(r || { ok: false, error: chrome.runtime.lastError ? chrome.runtime.lastError.message : '扩展后台没有响应' });
  }));
}

function render() {
  if (!st) return;
  $('ver').textContent = 'v' + st.version;
  $('dot').className = 'dot ' + st.state;
  $('status').textContent = st.hasToken ? (STATUS[st.state] || st.state) : '还没有连接码';
  $('host').textContent = st.host || '';
  $('err').textContent = st.state === 'online' ? '' : (st.lastError || '');
  $('toggle').textContent = !st.hasToken ? '填写连接码' : st.state === 'error' ? '重新连接' : st.enabled ? '断开' : '连接';
  $('toggle').className = st.enabled && st.state !== 'error' ? '' : 'primary';
  $('pausebox').hidden = !st.paused;
  $('pause').hidden = st.paused;
  $('notabs').hidden = st.attachedTabs.length > 0;
  $('tabs').replaceChildren(...st.attachedTabs.map((t) => {
    const li = document.createElement('li');
    li.textContent = t.title || t.url;
    li.title = t.url;
    return li;
  }));
  if (!dirty) {
    $('scope').value = st.scope;
    $('blocked').value = st.blockedHosts.join('\n');
  }
  if (!st.hasToken) $('codebox').open = true;
}

async function refresh() {
  const r = await call('getState');
  if (r.ok) { st = r.state; render(); }
}

$('toggle').onclick = async () => {
  if (!st.hasToken) { $('codebox').open = true; $('code').focus(); return; }
  const r = st.state === 'error' ? await call('reconnect') : await call('setEnabled', { enabled: !st.enabled });
  if (r.ok) { st = r.state; render(); }
};
$('pause').onclick = async () => { const r = await call('setPaused', { paused: true }); if (r.ok) { st = r.state; render(); } };
$('resume').onclick = async () => { const r = await call('setPaused', { paused: false }); if (r.ok) { st = r.state; render(); } };
$('detach').onclick = async () => { const r = await call('detachAll'); if (r.ok) { st = r.state; render(); } };
$('scope').onchange = () => { dirty = true; };
$('blocked').oninput = () => { dirty = true; };
$('saveopt').onclick = async () => {
  const r = await call('setOptions', { scope: $('scope').value, blockedHosts: $('blocked').value.split('\n') });
  if (r.ok) { st = r.state; dirty = false; render(); $('optmsg').textContent = '已保存'; setTimeout(() => { $('optmsg').textContent = ''; }, 1500); }
};
$('savecode').onclick = async () => {
  const r = await call('saveCode', { code: $('code').value });
  $('codemsg').className = 'msg ' + (r.ok ? 'ok' : 'bad');
  $('codemsg').textContent = r.ok ? '已保存，正在连接…' : r.error;
  if (r.ok) { st = r.state; $('code').value = ''; render(); }
};
chrome.runtime.onMessage.addListener((m) => { if (m && m.cmd === 'stateChanged') refresh(); });
refresh();
setInterval(refresh, 2000);
