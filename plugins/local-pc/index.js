// 我的电脑 · Local PC — mintcli plugin frontend module
// Keeps a persistent singleton on globalThis.__mintcliLocalPcBridge so switching
// back to the Chat tab does NOT disconnect the mounted folder or companion bridge.

const CSS = `
.lpc{font:14px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;max-width:820px;margin:0 auto;padding:24px 20px;color:var(--lpc-fg)}
.lpc h2{font-size:18px;margin:0 0 4px}.lpc .sub{color:var(--lpc-mute);margin:0 0 18px;font-size:13px}
.lpc .card{border:1px solid var(--lpc-line);border-radius:12px;padding:16px 18px;margin-bottom:14px;background:var(--lpc-card)}
.lpc .card h3{font-size:14px;margin:0 0 10px;display:flex;align-items:center;gap:8px}
.lpc .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.lpc button{padding:7px 14px;border-radius:8px;border:1px solid var(--lpc-line);background:var(--lpc-bg);color:var(--lpc-fg);cursor:pointer;font:inherit}
.lpc button.primary{background:#10b981;border-color:#10b981;color:#fff}
.lpc button.danger{border-color:#ef4444;color:#ef4444}
.lpc button:disabled{opacity:.5;cursor:default}
.lpc input[type="text"],.lpc select{padding:6px 10px;border-radius:8px;border:1px solid var(--lpc-line);background:var(--lpc-bg);color:var(--lpc-fg);font:inherit}
.lpc label.chk{display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;user-select:none}
.lpc .kv{display:flex;justify-content:space-between;gap:16px;padding:7px 0;border-top:1px solid var(--lpc-line)}.lpc .kv:first-of-type{border-top:0}
.lpc .kv>div:last-child{text-align:right;color:var(--lpc-mute);word-break:break-all;max-width:70%}
.lpc .dot{width:10px;height:10px;border-radius:50%;background:#9ca3af;display:inline-block;flex:none}.lpc .dot.on{background:#10b981}
.lpc .badge{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;background:var(--lpc-chip);color:var(--lpc-fg);margin-left:4px}
.lpc .ok{color:#10b981}.lpc .bad{color:#ef4444}.lpc .warn{color:#d97706}.lpc .mute{color:var(--lpc-mute)}
.lpc .msg{font-size:13px;min-height:1.2em;margin-top:8px}
.lpc code{font-size:12px;background:var(--lpc-chip);padding:1px 6px;border-radius:6px}
.lpc pre{white-space:pre-wrap;overflow-x:auto;font-size:12px;background:var(--lpc-bg);border:1px solid var(--lpc-line);border-radius:8px;padding:10px;margin:8px 0 0}
.lpc .tree{max-height:240px;overflow:auto;margin-top:8px;border:1px solid var(--lpc-line);border-radius:8px;padding:8px 10px;font-size:12px;background:var(--lpc-bg)}
.lpc .tree div{padding:2px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lpc .act{font-size:12px;border-top:1px solid var(--lpc-line);padding:5px 0;display:flex;gap:10px}.lpc .act:first-child{border-top:0}
.lpc .act time{color:var(--lpc-mute);flex:none;width:62px}.lpc .act b{flex:none;width:110px;font-weight:600}.lpc .act span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--lpc-mute)}
.lpc .dev-item{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--lpc-line);border-radius:8px;margin-top:8px;background:var(--lpc-bg)}
`;

const THEMES = {
  dark: { '--lpc-fg': '#e5e7eb', '--lpc-mute': '#9ca3af', '--lpc-line': '#2f3542', '--lpc-card': '#171b22', '--lpc-bg': '#0f1217', '--lpc-chip': '#2a303b' },
  light: { '--lpc-fg': '#1f2328', '--lpc-mute': '#6b7280', '--lpc-line': '#e7e2da', '--lpc-card': '#ffffff', '--lpc-bg': '#faf9f7', '--lpc-chip': '#eee9e1' },
};

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__', '.next', 'dist', 'build', 'target']);
const COMPANION_URL = 'http://127.0.0.1:18471';
const DEVICE_ID_KEY = 'mintcli-local-pc-device-id';
const DEVICE_LABEL_KEY = 'mintcli-local-pc-device-label';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clock = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });

function detectPlatform() {
  const ua = navigator.userAgent || '';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Mac OS X/.test(ua)) return 'macOS';
  if (/Android/.test(ua)) return 'Android';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Browser';
}

function getOrCreateDeviceId() {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = `pc-${crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 14)}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

function getDefaultLabel() {
  return localStorage.getItem(DEVICE_LABEL_KEY) || `${detectPlatform()} 浏览器`;
}

function getAuthToken() {
  return localStorage.getItem('auth-token') || '';
}

function buildWsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = getAuthToken();
  const q = token ? `?token=${encodeURIComponent(token)}` : '';
  return `${proto}//${location.host}/plugin-ws/local-pc${q}`;
}

function downloadBase64Zip(filename, base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ---- Browser File System Access API handlers ----------------------------------------
async function resolveHandlePath(rootHandle, rawPath, { createFile = false } = {}) {
  const normalized = String(rawPath || '.').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized === '.') {
    return { kind: 'dir', handle: rootHandle, path: '.' };
  }
  const parts = normalized.split('/').filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`非法路径: ${rawPath}`);
  }
  let dir = rootHandle;
  for (let i = 0; i < parts.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(parts[i], { create: createFile });
  }
  const leaf = parts[parts.length - 1];
  if (createFile) {
    const fileHandle = await dir.getFileHandle(leaf, { create: true });
    return { kind: 'file', handle: fileHandle, path: parts.join('/') };
  }
  try {
    const fileHandle = await dir.getFileHandle(leaf);
    return { kind: 'file', handle: fileHandle, path: parts.join('/') };
  } catch {
    const dirHandle = await dir.getDirectoryHandle(leaf);
    return { kind: 'dir', handle: dirHandle, path: parts.join('/') };
  }
}

async function browserFsList(rootHandle, args = {}) {
  const target = await resolveHandlePath(rootHandle, args.path || '.');
  if (target.kind !== 'dir') throw new Error(`不是目录: ${target.path}`);
  const recursive = args.recursive === true;
  const maxDepth = Math.min(5, Math.max(1, Number(args.maxDepth) || 2));
  const maxEntries = Math.min(500, Math.max(1, Number(args.maxEntries) || 200));
  const entries = [];

  async function walk(dirHandle, depth, prefix) {
    if (entries.length >= maxEntries) return;
    const batch = [];
    for await (const [name, handle] of dirHandle.entries()) {
      batch.push([name, handle]);
    }
    batch.sort((a, b) => (a[1].kind === b[1].kind ? a[0].localeCompare(b[0]) : a[1].kind === 'directory' ? -1 : 1));
    for (const [name, handle] of batch) {
      if (entries.length >= maxEntries) break;
      const rel = prefix ? `${prefix}/${name}` : name;
      let size = null;
      let mtimeMs = null;
      if (handle.kind === 'file') {
        try {
          const f = await handle.getFile();
          size = f.size;
          mtimeMs = f.lastModified;
        } catch {
          // ignore
        }
      }
      entries.push({
        name,
        path: rel,
        type: handle.kind === 'directory' ? 'dir' : 'file',
        size,
        mtimeMs,
      });
      if (recursive && handle.kind === 'directory' && depth < maxDepth && !SKIP_DIRS.has(name.toLowerCase())) {
        await walk(handle, depth + 1, rel);
      }
    }
  }

  await walk(target.handle, 1, '');
  return {
    root: `${rootHandle.name}/${target.path === '.' ? '' : target.path}`.replace(/\/$/, ''),
    truncated: entries.length >= maxEntries,
    entries,
  };
}

async function browserFsStat(rootHandle, args = {}) {
  const target = await resolveHandlePath(rootHandle, args.path || '.');
  if (target.kind === 'dir') {
    return { path: `${rootHandle.name}/${target.path}`.replace(/\/\.$/, ''), type: 'dir', size: 0 };
  }
  const file = await target.handle.getFile();
  return {
    path: `${rootHandle.name}/${target.path}`,
    type: 'file',
    size: file.size,
    mtime: new Date(file.lastModified).toISOString(),
  };
}

async function browserFsRead(rootHandle, args = {}) {
  if (!args.path) throw new Error('path is required');
  const target = await resolveHandlePath(rootHandle, args.path);
  if (target.kind !== 'file') throw new Error(`不是文件: ${target.path}`);
  const file = await target.handle.getFile();
  const maxBytes = Math.min(512 * 1024, Math.max(1024, Number(args.maxBytes) || 512 * 1024));
  const slice = file.slice(0, maxBytes);
  const buf = new Uint8Array(await slice.arrayBuffer());
  for (let i = 0; i < Math.min(buf.length, 4096); i += 1) {
    if (buf[i] === 0) {
      return {
        path: `${rootHandle.name}/${target.path}`,
        binary: true,
        size: file.size,
        content: `[二进制文件，大小 ${file.size} 字节]`,
      };
    }
  }
  const text = new TextDecoder('utf-8').decode(buf);
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = Math.max(1, Number(args.startLine) || 1);
  const rawEnd = args.endLine != null ? Number(args.endLine) : totalLines;
  const endLine = Math.min(totalLines, Number.isFinite(rawEnd) && rawEnd > 0 ? rawEnd : totalLines);
  const content = startLine <= endLine ? lines.slice(startLine - 1, endLine).join('\n') : '';
  return {
    path: `${rootHandle.name}/${target.path}`,
    binary: false,
    size: file.size,
    totalLines,
    startLine,
    endLine,
    truncatedByBytes: file.size > maxBytes,
    content,
  };
}

async function browserFsSearch(rootHandle, args = {}) {
  const target = await resolveHandlePath(rootHandle, args.path || '.');
  if (target.kind !== 'dir') throw new Error(`不是目录: ${target.path}`);
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const queryLower = query.toLowerCase();
  const glob = typeof args.glob === 'string' ? args.glob.trim() : '';
  const contentSearch = args.contentSearch !== false && Boolean(query);
  const maxResults = Math.min(100, Math.max(1, Number(args.maxResults) || 40));
  const globRegex = glob
    ? new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
    : null;

  const matches = [];
  let scannedFiles = 0;
  const MAX_SCAN = 1500;

  async function walk(dirHandle, prefix) {
    if (matches.length >= maxResults || scannedFiles >= MAX_SCAN) return;
    for await (const [name, handle] of dirHandle.entries()) {
      if (matches.length >= maxResults || scannedFiles >= MAX_SCAN) break;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === 'directory') {
        if (!SKIP_DIRS.has(name.toLowerCase())) await walk(handle, rel);
        continue;
      }
      scannedFiles += 1;
      if (globRegex && !globRegex.test(name) && !globRegex.test(rel)) continue;
      if (!contentSearch) {
        if (!queryLower || rel.toLowerCase().includes(queryLower)) {
          matches.push({ path: rel, matchType: 'filename' });
        }
        continue;
      }
      if (queryLower && rel.toLowerCase().includes(queryLower)) {
        matches.push({ path: rel, matchType: 'filename' });
        if (matches.length >= maxResults) break;
      }
      try {
        const file = await handle.getFile();
        if (file.size === 0 || file.size > 256 * 1024) continue;
        const text = await file.text();
        if (text.includes('\u0000')) continue;
        const lines = text.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          if (lines[idx].toLowerCase().includes(queryLower)) {
            matches.push({
              path: rel,
              matchType: 'content',
              line: idx + 1,
              preview: lines[idx].trim().slice(0, 200),
            });
            break;
          }
        }
      } catch {
        // ignore unreadable
      }
    }
  }

  await walk(target.handle, target.path === '.' ? '' : target.path);
  return {
    root: rootHandle.name,
    scannedFiles,
    truncated: matches.length >= maxResults || scannedFiles >= MAX_SCAN,
    matches,
  };
}

async function browserFsWrite(rootHandle, args = {}, allowWrite = false) {
  if (!allowWrite) throw new Error('浏览器挂载的文件夹当前为只读模式');
  if (!args.path) throw new Error('path is required');
  if (typeof args.content !== 'string') throw new Error('content must be a string');
  if (args.overwrite === false) {
    try {
      await resolveHandlePath(rootHandle, args.path, { createFile: false });
      throw new Error(`文件已存在且 overwrite=false: ${args.path}`);
    } catch (e) {
      if (e.message && e.message.includes('overwrite=false')) throw e;
    }
  }
  const target = await resolveHandlePath(rootHandle, args.path, { createFile: true });
  const writable = await target.handle.createWritable();
  await writable.write(args.content);
  await writable.close();
  return {
    path: `${rootHandle.name}/${target.path}`,
    bytesWritten: new TextEncoder().encode(args.content).length,
    ok: true,
  };
}

// ---- Persistent Singleton Bridge (survives tab switches back to Chat) --------------
function getBridge() {
  if (globalThis.__mintcliLocalPcBridge) return globalThis.__mintcliLocalPcBridge;

  const state = {
    deviceId: getOrCreateDeviceId(),
    label: getDefaultLabel(),
    dirHandle: null,
    dirWrite: false,
    companionSecret: '',
    companionInfo: null,
    ws: null,
    wsState: 'disconnected', // disconnected | connecting | connected
    wsError: '',
    kicked: false,
    reconnectTimer: null,
    heartbeatTimer: null,
    companionTimer: null,
    listeners: new Set(),
  };

  const emit = () => {
    for (const cb of state.listeners) {
      try { cb(); } catch {}
    }
  };

  function currentHelloPayload() {
    const comp = state.companionInfo;
    const hasDir = Boolean(state.dirHandle);
    const hasComp = Boolean(comp);
    const mode = hasComp && hasDir ? 'hybrid' : hasComp ? 'companion' : 'browser-fs';
    const roots = [];
    if (hasComp && Array.isArray(comp.roots)) roots.push(...comp.roots);
    if (hasDir) roots.push(hasComp ? `[浏览器挂载:@browser/] ${state.dirHandle.name}` : `[浏览器挂载] ${state.dirHandle.name}`);

    return {
      deviceId: state.deviceId,
      label: hasComp && comp.label ? comp.label : state.label,
      platform: hasComp && comp.platform ? comp.platform : detectPlatform(),
      mode,
      roots,
      companionConnected: hasComp,
      permissions: {
        read: hasComp || hasDir,
        write: Boolean((hasComp && comp.permissions?.write) || (hasDir && state.dirWrite)),
        exec: Boolean(hasComp && comp.permissions?.exec),
      },
      focused: !document.hidden,
      userAgent: navigator.userAgent,
    };
  }

  function pushUpdate(extra = {}) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      const payload = currentHelloPayload();
      delete payload.focused;
      state.ws.send(JSON.stringify({ type: 'update', ...payload, ...extra }));
    }
  }

  function sendFocus(focused) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'focus', focused: Boolean(focused) }));
    }
  }

  async function probeCompanion({ manual = false } = {}) {
    if (!state.companionSecret) return;
    if (manual) state.kicked = false;
    try {
      const res = await fetch(`${COMPANION_URL}/health`, {
        headers: { 'x-pc-agent-token': state.companionSecret },
        cache: 'no-store',
      });
      if (res.ok) {
        const info = await res.json();
        const changed = JSON.stringify(state.companionInfo) !== JSON.stringify(info);
        state.companionInfo = info;
        if (changed || (manual && state.wsState === 'disconnected')) {
          if (state.wsState === 'disconnected' && !state.kicked) connectWs();
          pushUpdate();
          emit();
        }
        return;
      }
    } catch {
      // companion not running locally
    }
    if (state.companionInfo) {
      state.companionInfo = null;
      if (!state.dirHandle) {
        disconnectWs();
      } else {
        pushUpdate();
      }
      emit();
    }
  }

  async function callCompanion(method, params) {
    const res = await fetch(`${COMPANION_URL}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pc-agent-token': state.companionSecret,
      },
      body: JSON.stringify({ method, params }),
    });
    const data = await res.json();
    if (!data.ok) {
      const err = new Error(data.error || 'companion error');
      err.code = data.code || 'companion_error';
      throw err;
    }
    return data.result;
  }

  async function handleRpcCall(method, params) {
    const hasComp = Boolean(state.companionInfo);
    const hasDir = Boolean(state.dirHandle);

    if (method === 'pc_exec') {
      if (!hasComp) throw new Error('未检测到本机全能伴侣，浏览器模式不支持执行系统命令');
      return callCompanion(method, params);
    }

    // In hybrid mode, allow explicit "@browser" or "@browser/<subpath>" to target the mounted browser folder.
    const rawPath = typeof params?.path === 'string' ? params.path.trim() : '';
    const isExplicitBrowserPath = hasDir && (rawPath === '@browser' || rawPath.startsWith('@browser/') || rawPath.startsWith('@browser\\'));
    if (isExplicitBrowserPath) {
      const stripped = rawPath === '@browser' ? '.' : rawPath.slice('@browser/'.length) || '.';
      const browserParams = { ...params, path: stripped };
      switch (method) {
        case 'pc_list': return browserFsList(state.dirHandle, browserParams);
        case 'pc_stat': return browserFsStat(state.dirHandle, browserParams);
        case 'pc_read': return browserFsRead(state.dirHandle, browserParams);
        case 'pc_search': return browserFsSearch(state.dirHandle, browserParams);
        case 'pc_write': return browserFsWrite(state.dirHandle, browserParams, state.dirWrite);
        default: throw new Error(`不支持的操作: ${method}`);
      }
    }

    // Prefer companion when running (supports full roots + exec); fall back to mounted browser folder.
    if (hasComp) {
      return callCompanion(method, params);
    }
    if (!hasDir) {
      throw new Error('当前电脑尚未挂载文件夹，也未启动本机全能伴侣。');
    }
    switch (method) {
      case 'pc_list': return browserFsList(state.dirHandle, params);
      case 'pc_stat': return browserFsStat(state.dirHandle, params);
      case 'pc_read': return browserFsRead(state.dirHandle, params);
      case 'pc_search': return browserFsSearch(state.dirHandle, params);
      case 'pc_write': return browserFsWrite(state.dirHandle, params, state.dirWrite);
      default: throw new Error(`不支持的操作: ${method}`);
    }
  }

  async function wakePluginServer() {
    try {
      const token = getAuthToken();
      await fetch('/api/plugins/local-pc/rpc/status', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        cache: 'no-store',
      });
    } catch {
      // ignore wake-up errors; next reconnect will retry
    }
  }

  function connectWs({ force = false } = {}) {
    if (force) state.kicked = false;
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    state.wsState = 'connecting';
    state.wsError = '';
    emit();

    const ws = new WebSocket(buildWsUrl());
    state.ws = ws;

    ws.onopen = () => {
      if (state.ws !== ws) return;
      state.wsState = 'connected';
      state.wsError = '';
      state.kicked = false;
      ws.send(JSON.stringify({ type: 'hello', ...currentHelloPayload() }));
      if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 20_000);
      emit();
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'kicked') {
        state.kicked = true;
        state.wsError = msg.reason || '连接被替换或已手动断开';
        if (state.reconnectTimer) {
          clearTimeout(state.reconnectTimer);
          state.reconnectTimer = null;
        }
        emit();
        return;
      }
      if (msg.type !== 'rpc') return;
      try {
        const result = await handleRpcCall(msg.method, msg.params || {});
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id: msg.id, result }));
        }
      } catch (err) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            id: msg.id,
            error: { code: err.code || 'error', message: err.message || String(err) },
          }));
        }
      }
    };

    ws.onclose = (ev) => {
      if (state.ws !== ws) return;
      state.ws = null;
      state.wsState = 'disconnected';
      if (state.heartbeatTimer) {
        clearInterval(state.heartbeatTimer);
        state.heartbeatTimer = null;
      }
      if (state.kicked || ev.code === 4409) {
        state.kicked = true;
        if (!state.wsError) state.wsError = ev.reason || '连接被替换或已手动断开';
        emit();
        return;
      }
      if (state.dirHandle || state.companionInfo) {
        if (ev.code === 4404) {
          void wakePluginServer().finally(() => {
            if (!state.kicked && !state.ws && (state.dirHandle || state.companionInfo)) {
              state.reconnectTimer = setTimeout(() => connectWs(), 1500);
            }
          });
        } else {
          state.reconnectTimer = setTimeout(() => connectWs(), 3000);
        }
      }
      emit();
    };

    ws.onerror = () => {
      if (!state.kicked) {
        state.wsError = 'WebSocket 连接失败，请确认已登录且插件服务端运行中';
        emit();
      }
    };
  }

  function disconnectWs() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.ws) {
      const ws = state.ws;
      state.ws = null;
      try { ws.close(1000, 'user disconnect'); } catch {}
    }
    state.wsState = 'disconnected';
    emit();
  }

  document.addEventListener('visibilitychange', () => {
    sendFocus(!document.hidden);
  });
  window.addEventListener('focus', () => sendFocus(true));
  window.addEventListener('blur', () => sendFocus(false));

  state.companionTimer = setInterval(() => {
    void probeCompanion();
  }, 5000);

  const bridge = {
    state,
    subscribe(cb) {
      state.listeners.add(cb);
      return () => state.listeners.delete(cb);
    },
    setCompanionSecret(secret) {
      if (secret && state.companionSecret !== secret) {
        state.companionSecret = secret;
        void probeCompanion();
      }
    },
    setLabel(label) {
      state.label = String(label || '').trim() || getDefaultLabel();
      localStorage.setItem(DEVICE_LABEL_KEY, state.label);
      pushUpdate();
      emit();
    },
    async mountFolder(allowWrite) {
      if (!window.showDirectoryPicker) {
        throw new Error('当前浏览器不支持 showDirectoryPicker（请使用桌面版 Chrome / Edge，或改用下方的「本机全能伴侣」）。');
      }
      const handle = await window.showDirectoryPicker({ mode: allowWrite ? 'readwrite' : 'read' });
      state.dirHandle = handle;
      state.dirWrite = Boolean(allowWrite);
      connectWs({ force: true });
      pushUpdate();
      emit();
    },
    unmountFolder() {
      state.dirHandle = null;
      state.dirWrite = false;
      if (!state.companionInfo) disconnectWs();
      else pushUpdate();
      emit();
    },
    connectWs,
    disconnectWs,
    probeCompanion,
  };

  globalThis.__mintcliLocalPcBridge = bridge;
  return bridge;
}

// ---- Plugin Mount / Unmount ---------------------------------------------------------
let activeCleanup = null;

export async function mount(el, api) {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }

  let disposed = false;
  let pollTimer = null;
  let unsubBridge = null;
  let unsubCtx = null;

  const cleanup = () => {
    disposed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (unsubBridge) {
      unsubBridge();
      unsubBridge = null;
    }
    if (unsubCtx) {
      unsubCtx();
      unsubCtx = null;
    }
  };
  activeCleanup = cleanup;

  const root = document.createElement('div');
  root.className = 'lpc';
  const style = document.createElement('style');
  style.textContent = CSS;
  el.replaceChildren(style, root);

  const applyTheme = () => {
    const vars = THEMES[api.context.theme === 'light' ? 'light' : 'dark'];
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  };
  applyTheme();
  unsubCtx = api.onContextChange(applyTheme);

  const bridge = getBridge();
  let serverStatus = null;
  let msg = '';
  let msgCls = 'mute';
  let busy = '';
  let testOutput = null;
  let allowFolderWrite = bridge.state.dirWrite;
  let draftLabel = bridge.state.label;
  let lastHtml = '';
  let pendingRender = false;

  const rpc = async (method, path, body) => {
    try {
      return await api.rpc(method, path, body);
    } catch (err) {
      return { ok: false, error: `插件服务端无响应: ${err.message}` };
    }
  };

  const say = (text, cls = 'mute') => {
    msg = text;
    msgCls = cls;
    render(true);
  };

  async function loadStatus() {
    const st = await rpc('GET', '/status');
    if (disposed) return;
    if (st && st.ok) {
      serverStatus = st;
      if (st.companionSecret) bridge.setCompanionSecret(st.companionSecret);
    }
    render();
  }

  function render(force = false) {
    if (disposed) return;
    const activeEl = document.activeElement;
    if (!force && activeEl && activeEl.id === 'lpc-label' && root.contains(activeEl)) {
      pendingRender = true;
      return;
    }
    const sel = window.getSelection?.();
    if (!force && sel && !sel.isCollapsed && root.contains(sel.anchorNode)) {
      pendingRender = true;
      return;
    }
    pendingRender = false;

    const b = bridge.state;
    const devs = serverStatus?.devices || [];
    const activeDev = serverStatus?.activeDevice || null;
    const acts = serverStatus?.activity || [];
    const supportsFsApi = typeof window.showDirectoryPicker === 'function';
    const prevTreeScroll = root.querySelector('.tree')?.scrollTop ?? 0;

    const html = `
<h2>我的电脑 · Local PC</h2>
<p class="sub">不管你在哪个地方打开 <code>mintcli</code> 网页，都可以把<strong>当前这台电脑</strong>接入给 <code>Claude / Codex / Antigravity / Cursor / OpenCode</code> 等任意模型查看和操控。所有流量都走当前登录域名的加密 WebSocket。</p>

<div class="card">
  <h3><span class="dot ${b.wsState === 'connected' ? 'on' : ''}"></span>当前浏览器连接状态：${b.wsState === 'connected' ? '已连接' : b.wsState === 'connecting' ? '连接中…' : '未连接'} ${b.wsState === 'disconnected' && (b.dirHandle || b.companionInfo) ? '<button id="lpc-reconnect" style="margin-left:auto">重新连接</button>' : ''}</h3>
  <div class="kv"><div>当前电脑名称</div><div><input id="lpc-label" type="text" value="${esc(draftLabel)}" style="width:220px" /> <button id="lpc-save-label">保存</button></div></div>
  <div class="kv"><div>浏览器挂载目录</div><div>${b.dirHandle ? `<span class="ok">${esc(b.dirHandle.name)}</span> (${b.dirWrite ? '读写' : '只读'})${b.companionInfo ? ' · 混合模式路径前缀 <code>@browser/</code>' : ''}` : '<span class="mute">未挂载</span>'}</div></div>
  <div class="kv"><div>本机全能伴侣 (127.0.0.1:18471)</div><div>${b.companionInfo ? `<span class="ok">已检测到 · ${esc(b.companionInfo.label)}</span> (写:${b.companionInfo.permissions?.write ? '开' : '关'} / 命令:${b.companionInfo.permissions?.exec ? '开' : '关'})` : '<span class="mute">未检测到本地伴侣进程</span>'}</div></div>
  ${b.wsError ? `<div class="msg bad">${esc(b.wsError)}</div>` : ''}
</div>

<div class="card">
  <h3>方式 1：浏览器零安装挂载文件夹（推荐，打开网页即用）</h3>
  <div class="mute" style="font-size:13px;margin-bottom:10px">无需在电脑装任何软件。在 Chrome / Edge 选一个工作目录后，切回「聊天」标签页即可让任意模型读写里面的文件；关闭网页自动断开。</div>
  <div class="row">
    <button class="primary" id="lpc-mount" ${!supportsFsApi || busy === 'mount' ? 'disabled' : ''}>${b.dirHandle ? '更换挂载目录' : '挂载本机文件夹'}</button>
    <label class="chk"><input id="lpc-write-chk" type="checkbox" ${allowFolderWrite ? 'checked' : ''} /> 允许模型修改/写入该目录文件</label>
    ${b.dirHandle ? '<button id="lpc-unmount">卸载目录</button>' : ''}
  </div>
  ${b.dirHandle && allowFolderWrite !== b.dirWrite ? '<div class="msg warn">已更改写入权限勾选项，请点击「更换挂载目录」重新授权以生效。</div>' : ''}
  ${!supportsFsApi ? '<div class="msg warn">当前浏览器不支持原生目录选择器（如 Safari/Firefox/手机浏览器），请使用桌面版 Chrome / Edge，或使用下方的「方式 2」。</div>' : ''}
</div>

<div class="card">
  <h3>方式 2：本机全能伴侣（任意目录检索 + 终端命令）</h3>
  <div class="mute" style="font-size:13px;margin-bottom:10px">如果你需要让 AI 访问多个目录、不受浏览器沙箱限制或执行终端命令（<code>pc_exec</code>），在当前电脑运行一个零依赖的轻量小脚本即可，网页会自动通过加密通道把它桥接回服务器。</div>
  <div class="row">
    <button class="primary" id="lpc-dl-companion" ${busy === 'dl-comp' ? 'disabled' : ''}>${busy === 'dl-comp' ? '打包中…' : '下载本机伴侣 (zip)'}</button>
    <button id="lpc-dl-ext" ${busy === 'dl-ext' ? 'disabled' : ''}>${busy === 'dl-ext' ? '打包中…' : '下载自动保活 Chrome 扩展 (可选)'}</button>
    <button id="lpc-probe">重新探测本机伴侣</button>
    <button id="lpc-rotate">重置配对密钥</button>
  </div>
  <div class="mute" style="font-size:12px;margin-top:8px">解压伴侣 zip 后双击 <code>start-windows-readonly.bat</code>（或运行 <code>node pc-agent.mjs --allow-write --allow-exec</code>）。<span class="warn">注意：开启 <code>--allow-exec</code> 后终端命令可访问当前系统用户权限范围内的任意路径，请按需开启。</span></div>
</div>

<div class="card">
  <h3><span class="dot ${devs.length ? 'on' : ''}"></span>服务端在线电脑路由（当前共 ${devs.length} 台在线）</h3>
  <div class="row" style="margin-bottom:8px">
    <span class="mute" style="font-size:13px">调度策略：<b>${serverStatus?.selectionMode === 'pinned' ? '固定设备' : '自动跟随当前活跃网页'}</b>${serverStatus?.selectionMode === 'pinned' && serverStatus?.pinnedDeviceOnline === false ? ' <span class="warn">（固定设备已离线，已临时回退）</span>' : ''}</span>
    ${serverStatus?.selectionMode === 'pinned' ? '<button id="lpc-auto">切回自动跟随当前网页</button>' : ''}
    <button id="lpc-test" ${devs.length && busy !== 'test' ? '' : 'disabled'}>${busy === 'test' ? '测试中…' : '测试读取当前电脑根目录'}</button>
    <button id="lpc-refresh">刷新列表</button>
  </div>
  ${devs.length ? devs.map((d) => `
    <div class="dev-item">
      <div>
        <div><b>${esc(d.label)}</b> <span class="badge">${esc(d.mode)}</span> ${activeDev?.deviceId === d.deviceId ? '<span class="badge ok">当前目标</span>' : ''} ${d.focused ? '<span class="badge">前台活跃</span>' : ''}</div>
        <div class="mute" style="font-size:12px">根目录: ${esc((d.roots || []).join(', ') || '未指定')} · 权限: 读${d.permissions?.read ? '✓' : '✗'} 写${d.permissions?.write ? '✓' : '✗'} 命令${d.permissions?.exec ? '✓' : '✗'}</div>
      </div>
      <div class="row">
        ${activeDev?.deviceId !== d.deviceId ? `<button class="lpc-pin" data-id="${esc(d.deviceId)}">设为目标</button>` : ''}
        <button class="danger lpc-kick" data-id="${esc(d.deviceId)}">断开</button>
      </div>
    </div>
  `).join('') : '<div class="mute">暂无在线电脑。先用上方方式 1 挂载文件夹，或启动方式 2 的本机伴侣。</div>'}
  ${testOutput ? `<div class="tree">${testOutput}</div>` : ''}
  <div class="msg ${msgCls}">${esc(msg)}</div>
</div>

<div class="card">
  <h3>全模型 / 全 Agent 通用调用方式</h3>
  <div class="mute" style="font-size:13px">切回聊天界面后，无论使用 <b>Claude / Codex / Antigravity / Cursor / OpenCode</b>，都可以直接对它说「看看我电脑当前文件夹里的文件」：</div>
  <pre>MCP 工具（mintcli-local-pc）：pc_status · pc_list · pc_search · pc_read · pc_write · pc_exec
命令行快捷方式（支持所有带终端的模型）：localpc status | localpc list | localpc read &lt;path&gt;</pre>
</div>

<div class="card">
  <h3>最近操作审计</h3>
  ${acts.length ? acts.slice(0, 20).map((a) => `<div class="act"><time>${clock(a.at)}</time><b class="${a.ok ? '' : 'bad'}">${esc(a.tool)}${a.ok ? '' : ' ✕'}</b><span title="${esc(a.ok ? a.summary : a.error)}">${esc(a.deviceLabel ? `[${a.deviceLabel}] ` : '')}${esc(a.ok ? a.summary : a.error)}</span><span style="flex:none">${a.ms} ms</span></div>`).join('') : '<div class="mute">暂无操作记录</div>'}
</div>
`;

    if (!force && html === lastHtml) return;
    lastHtml = html;
    root.innerHTML = html;

    const treeEl = root.querySelector('.tree');
    if (treeEl && prevTreeScroll) treeEl.scrollTop = prevTreeScroll;

    const reconnectBtn = root.querySelector('#lpc-reconnect');
    if (reconnectBtn) {
      reconnectBtn.onclick = () => {
        bridge.connectWs({ force: true });
        say('正在重新连接…', 'mute');
      };
    }

    const labelInput = root.querySelector('#lpc-label');
    labelInput.oninput = () => { draftLabel = labelInput.value; };
    labelInput.onblur = () => {
      if (pendingRender) render();
    };
    root.querySelector('#lpc-save-label').onclick = () => {
      bridge.setLabel(draftLabel);
      draftLabel = bridge.state.label;
      say('设备名称已更新', 'ok');
    };
    const chk = root.querySelector('#lpc-write-chk');
    chk.onchange = () => {
      allowFolderWrite = chk.checked;
      render(true);
    };

    root.querySelector('#lpc-mount').onclick = async () => {
      busy = 'mount';
      render(true);
      try {
        await bridge.mountFolder(allowFolderWrite);
        say('本地文件夹挂载成功，可以切回聊天页面让模型查看文件了。', 'ok');
        await loadStatus();
      } catch (err) {
        if (err?.name !== 'AbortError') say(err.message || String(err), 'bad');
      } finally {
        busy = '';
        render(true);
      }
    };

    const unmountBtn = root.querySelector('#lpc-unmount');
    if (unmountBtn) {
      unmountBtn.onclick = async () => {
        bridge.unmountFolder();
        say('已卸载浏览器文件夹', 'mute');
        await loadStatus();
      };
    }

    root.querySelector('#lpc-dl-companion').onclick = async () => {
      busy = 'dl-comp';
      render(true);
      const res = await rpc('GET', '/companion-zip');
      busy = '';
      if (res?.ok && res.base64) {
        downloadBase64Zip(res.filename, res.base64);
        say('已下载本机伴侣压缩包，解压后运行即可。', 'ok');
      } else {
        say(res?.error || '下载失败', 'bad');
      }
    };

    root.querySelector('#lpc-dl-ext').onclick = async () => {
      busy = 'dl-ext';
      render(true);
      const res = await rpc('GET', `/extension-zip?origin=${encodeURIComponent(location.origin)}`);
      busy = '';
      if (res?.ok && res.base64) {
        downloadBase64Zip(res.filename, res.base64);
        say('已下载保活扩展压缩包，可在 chrome://extensions 开启开发者模式加载。', 'ok');
      } else {
        say(res?.error || '下载失败', 'bad');
      }
    };

    root.querySelector('#lpc-probe').onclick = async () => {
      await bridge.probeCompanion({ manual: true });
      await loadStatus();
      say(bridge.state.companionInfo ? '已检测到本机伴侣并接入！' : '未检测到 127.0.0.1:18471 本机伴侣。', bridge.state.companionInfo ? 'ok' : 'warn');
    };

    root.querySelector('#lpc-rotate').onclick = async () => {
      if (!window.confirm('重置配对密钥会断开当前伴侣与扩展连接，需要重新下载伴侣压缩包（或在扩展弹窗中填入新密钥）。确定要重置吗？')) {
        return;
      }
      const res = await rpc('POST', '/rotate-secret', {});
      if (res?.ok) {
        bridge.setCompanionSecret(res.companionSecret);
        say('配对密钥已重置，请重新下载伴侣压缩包或更新扩展密钥。', 'ok');
        await loadStatus();
      } else {
        say(res?.error || '重置失败', 'bad');
      }
    };

    const autoBtn = root.querySelector('#lpc-auto');
    if (autoBtn) {
      autoBtn.onclick = async () => {
        await rpc('POST', '/select-device', { deviceId: 'auto' });
        await loadStatus();
      };
    }

    root.querySelector('#lpc-refresh').onclick = () => { void loadStatus(); };
    root.querySelector('#lpc-test').onclick = async () => {
      busy = 'test';
      testOutput = null;
      render(true);
      const res = await rpc('POST', '/test', { path: '.' });
      busy = '';
      if (res?.ok && res.result) {
        const entries = res.result.entries || [];
        testOutput = entries.length
          ? entries.slice(0, 60).map((e) => `<div>${e.type === 'dir' ? '📁' : '📄'} ${esc(e.path)}</div>`).join('')
          : '<div class="mute">目录为空</div>';
        say(`测试成功，已读取「${res.result.device?.label || '当前电脑'}」共 ${entries.length} 项。`, 'ok');
      } else {
        say(res?.error || '测试失败', 'bad');
      }
      await loadStatus();
    };

    for (const btn of root.querySelectorAll('.lpc-pin')) {
      btn.onclick = async () => {
        await rpc('POST', '/select-device', { deviceId: btn.dataset.id });
        await loadStatus();
      };
    }
    for (const btn of root.querySelectorAll('.lpc-kick')) {
      btn.onclick = async () => {
        await rpc('POST', '/disconnect', { deviceId: btn.dataset.id });
        await loadStatus();
      };
    }
  }

  unsubBridge = bridge.subscribe(() => {
    render();
  });

  await loadStatus();
  if (disposed) return;
  await bridge.probeCompanion();
  if (disposed) return;
  pollTimer = setInterval(() => {
    void loadStatus();
  }, 5000);
}

export function unmount() {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }
  // Intentionally do NOT close bridge.state.ws or drop dirHandle here:
  // switching back to the Chat tab must keep the local PC connected!
}
