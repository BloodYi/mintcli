// Background service worker for mintcli Local PC Bridge extension.
// Maintains a dedicated WebSocket connection (separate deviceId from the webpage tab)
// to the paired mintcli origin when the local companion agent (127.0.0.1:18471) is running.

const KEEPALIVE_ALARM = 'lpc-keepalive';

let config = { companionSecret: '', companionUrl: 'http://127.0.0.1:18471', originHint: '' };
let authState = { origin: '', token: '', label: '' };
let extDeviceId = '';
let companionInfo = null;
let ws = null;
let enabled = true;
let kicked = false;
let lastError = '';
let lastSeen = 0; // last message from the server; it pings every 10 s

// Chrome stops this worker whenever it is idle, so a disconnect the user asked for has to be stored,
// otherwise the next alarm would connect again.
function setKicked(value, reason = '') {
  kicked = value;
  lastError = reason;
  void chrome.storage.local.set({ kicked: value, kickReason: reason });
}

async function loadDefaults() {
  try {
    const res = await fetch(chrome.runtime.getURL('default-config.json'));
    if (res.ok) config = { ...config, ...(await res.json()) };
  } catch {}

  const stored = await chrome.storage.local.get(['enabled', 'authState', 'extDeviceId', 'companionSecretOverride', 'kicked', 'kickReason']);
  if (stored.kicked === true) {
    kicked = true;
    lastError = stored.kickReason || '';
  }
  if (typeof stored.enabled === 'boolean') enabled = stored.enabled;
  if (stored.authState && typeof stored.authState === 'object') authState = { ...authState, ...stored.authState };
  if (typeof stored.companionSecretOverride === 'string' && stored.companionSecretOverride.trim()) {
    config.companionSecret = stored.companionSecretOverride.trim();
  }
  if (typeof stored.extDeviceId === 'string' && stored.extDeviceId) {
    extDeviceId = stored.extDeviceId;
  } else {
    extDeviceId = `ext-${crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 14)}`;
    await chrome.storage.local.set({ extDeviceId });
  }
}

const ready = loadDefaults();

async function probeCompanion() {
  await ready;
  if (!config.companionSecret) return null;
  try {
    const res = await fetch(`${config.companionUrl}/health`, {
      headers: { 'x-pc-agent-token': config.companionSecret },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      companionInfo = await res.json();
      return companionInfo;
    }
  } catch {}
  companionInfo = null;
  return null;
}

async function callCompanion(method, params) {
  const res = await fetch(`${config.companionUrl}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-pc-agent-token': config.companionSecret,
    },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(130_000),
  });
  let data;
  try {
    data = await res.json();
  } catch {
    const err = new Error(`companion returned non-JSON response (HTTP ${res.status})`);
    err.code = 'companion_error';
    throw err;
  }
  if (!res.ok || !data.ok) {
    const err = new Error(data?.error || `companion error (HTTP ${res.status})`);
    err.code = data?.code || 'companion_error';
    throw err;
  }
  return data.result;
}

async function wakePluginServer() {
  if (!authState.origin || !authState.token) return;
  try {
    await fetch(`${authState.origin}/api/plugins/local-pc/rpc/status`, {
      headers: { Authorization: `Bearer ${authState.token}` },
      cache: 'no-store',
    });
  } catch {
    // ignore; next alarm tick will retry
  }
}

function updateBadge() {
  const online = Boolean(ws && ws.readyState === WebSocket.OPEN && companionInfo);
  chrome.action.setBadgeText({ text: !enabled ? 'OFF' : kicked ? 'STOP' : online ? 'ON' : 'WAIT' });
  chrome.action.setBadgeBackgroundColor({
    color: !enabled ? '#6b7280' : kicked ? '#ef4444' : online ? '#10b981' : '#f59e0b',
  });
}

async function ensureConnected({ force = false } = {}) {
  await ready;
  if (force) setKicked(false);
  updateBadge();
  if (!enabled || kicked || !authState.origin || !authState.token) return;
  if (authState.origin !== config.originHint) return;
  const info = await probeCompanion();
  if (!info) {
    if (ws) { try { ws.close(1000, 'companion offline'); } catch {} ws = null; }
    updateBadge();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  const wsBase = authState.origin.replace(/^http/, 'ws');
  const url = `${wsBase}/plugin-ws/local-pc?token=${encodeURIComponent(authState.token)}`;
  const socket = new WebSocket(url);
  ws = socket;
  lastSeen = Date.now();
  lastError = '';

  socket.onopen = () => {
    if (ws !== socket) return;
    socket.send(JSON.stringify({
      type: 'hello',
      deviceId: extDeviceId,
      label: info.label || authState.label || 'Chrome 扩展电脑',
      platform: info.platform || 'unknown',
      mode: 'companion',
      roots: info.roots || [],
      permissions: info.permissions || { read: true, write: false, exec: false },
      companionConnected: true,
      proto: 2,
      machineId: info.machineId || '',
      agentVersion: info.version || '',
      features: info.features || [],
      focused: false,
    }));
    updateBadge();
  };

  socket.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    // A replaced socket may still deliver its goodbye; it must not affect the connection that replaced it.
    if (!msg || typeof msg !== 'object' || ws !== socket) return;
    lastSeen = Date.now();
    if (msg.type === 'ping') {
      socket.send('{"type":"pong"}');
      return;
    }
    if (msg.type === 'kicked') {
      setKicked(true, msg.reason || '已被服务端断开，请在弹窗点击重新连接');
      updateBadge();
      return;
    }
    if (msg.type !== 'rpc') return;
    try {
      const result = await callCompanion(msg.method, msg.params || {});
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ id: msg.id, result }));
      }
    } catch (err) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          id: msg.id,
          error: { code: err.code || 'error', message: err.message || String(err) },
        }));
      }
    }
  };

  socket.onclose = (ev) => {
    if (ws !== socket) return;
    ws = null;
    if (ev.code === 4409) {
      if (!kicked) setKicked(true, ev.reason || '连接已断开');
    } else if (ev.code === 4404 && enabled && !kicked) {
      void wakePluginServer().finally(() => {
        if (enabled && !kicked && !ws) setTimeout(() => void ensureConnected(), 1500);
      });
    }
    updateBadge();
  };
  socket.onerror = () => {
    if (!kicked) lastError = 'WebSocket connection failed';
    updateBadge();
  };
}

function tickKeepalive() {
  void ready.then(() => {
    if (!enabled || kicked) return;
    if (ws && ws.readyState === WebSocket.OPEN && Date.now() - lastSeen > 60_000) {
      // Nothing from the server for a minute (sleep, network change): the socket is dead, start over.
      const dead = ws;
      ws = null;
      try { dead.close(); } catch {}
      void ensureConnected();
      return;
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch {
        // ignore send errors on dying socket
      }
      const prevSnapshot = JSON.stringify(companionInfo);
      void probeCompanion().then((info) => {
        if (!info && ws) {
          try { ws.close(1000, 'companion offline'); } catch {}
          ws = null;
          updateBadge();
        } else if (info && ws && ws.readyState === WebSocket.OPEN && JSON.stringify(info) !== prevSnapshot) {
          try {
            ws.send(JSON.stringify({
              type: 'update',
              label: info.label || authState.label || 'Chrome 扩展电脑',
              mode: 'companion',
              roots: info.roots || [],
              permissions: info.permissions || { read: true, write: false, exec: false },
              companionConnected: true,
              machineId: info.machineId || '',
              agentVersion: info.version || '',
              features: info.features || [],
            }));
          } catch {
            // ignore
          }
        }
      });
    } else {
      void ensureConnected();
    }
  });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void ensureConnected();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    tickKeepalive();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await ready;
    if (msg?.type === 'mintcli_session' && sender.tab) {
      const origin = typeof msg.origin === 'string' ? msg.origin : '';
      // Only the site this extension was downloaded from may hand over a session.
      if (config.originHint && origin === config.originHint) {
        authState = {
          origin,
          token: String(msg.token || ''),
          label: String(msg.label || ''),
        };
        await chrome.storage.local.set({ authState });
        if (!kicked) void ensureConnected();
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === 'popup_status') {
      sendResponse({
        enabled,
        kicked,
        connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
        companion: companionInfo,
        origin: authState.origin,
        originHint: config.originHint,
        lastError,
      });
      return;
    }
    if (msg?.type === 'popup_toggle') {
      enabled = Boolean(msg.enabled);
      await chrome.storage.local.set({ enabled });
      if (!enabled && ws) {
        try { ws.close(1000, 'paused'); } catch {}
        ws = null;
      }
      void ensureConnected({ force: enabled });
      sendResponse({ ok: true, enabled });
      return;
    }
    if (msg?.type === 'popup_reconnect') {
      enabled = true;
      await chrome.storage.local.set({ enabled: true });
      await ensureConnected({ force: true });
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === 'popup_set_secret') {
      const nextSecret = String(msg.secret || '').trim();
      if (!nextSecret) {
        sendResponse({ ok: false, error: '密钥不能为空' });
        return;
      }
      config.companionSecret = nextSecret;
      await chrome.storage.local.set({ companionSecretOverride: nextSecret });
      if (ws) {
        try { ws.close(1000, 'secret updated'); } catch {}
        ws = null;
      }
      await ensureConnected({ force: true });
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false });
  })();
  return true;
});

void ready.then(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void ensureConnected();
  setInterval(tickKeepalive, 15_000);
});
