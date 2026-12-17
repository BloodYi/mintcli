const statusEl = document.getElementById('status');
const msgEl = document.getElementById('msg');
const toggleBtn = document.getElementById('toggle');
const reconnectBtn = document.getElementById('reconnect');
const secretInput = document.getElementById('secret-input');
const saveSecretBtn = document.getElementById('save-secret');
let currentEnabled = true;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function refresh() {
  chrome.runtime.sendMessage({ type: 'popup_status' }, (res) => {
    if (!res) return;
    currentEnabled = res.enabled;
    toggleBtn.textContent = res.enabled ? '暂停连接' : '恢复连接';
    if (!res.enabled) {
      statusEl.innerHTML = '<span class="mute">已暂停</span>';
      return;
    }
    const comp = res.companion
      ? `<span class="ok">伴侣在线 (${esc(res.companion.label)})</span>`
      : '<span class="warn">未检测到本机伴侣 (127.0.0.1:18471)</span>';
    const ws = res.kicked
      ? '<span class="bad">连接已断开</span>'
      : res.connected
        ? '<span class="ok">已连回 mintcli</span>'
        : '<span class="warn">等待连接</span>';
    const errLine = res.lastError ? `<div class="bad">${esc(res.lastError)}</div>` : '';
    statusEl.innerHTML = `<div>${ws}</div><div>${comp}</div><div class="mute">${esc(res.origin || res.originHint || '请先打开一次 mintcli 网页')}</div>${errLine}`;
  });
}

toggleBtn.onclick = () => {
  chrome.runtime.sendMessage({ type: 'popup_toggle', enabled: !currentEnabled }, () => refresh());
};

reconnectBtn.onclick = () => {
  chrome.runtime.sendMessage({ type: 'popup_reconnect' }, () => {
    msgEl.textContent = '已触发重新连接';
    refresh();
  });
};

saveSecretBtn.onclick = () => {
  const secret = secretInput.value.trim();
  if (!secret) {
    msgEl.textContent = '请输入新的配对密钥';
    return;
  }
  chrome.runtime.sendMessage({ type: 'popup_set_secret', secret }, (res) => {
    if (res?.ok) {
      secretInput.value = '';
      msgEl.textContent = '密钥已更新并重新探测伴侣';
      refresh();
    } else {
      msgEl.textContent = res?.error || '更新失败';
    }
  });
};

refresh();
