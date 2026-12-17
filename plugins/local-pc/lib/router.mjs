import { randomUUID } from 'node:crypto';

const MAX_ACTIVITY = 50;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_STALE_TIMEOUT_MS = 65_000;
const ALLOWED_RPC_TOOLS = new Set(['pc_list', 'pc_stat', 'pc_read', 'pc_search', 'pc_write', 'pc_exec']);

export class LocalPcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function summarizeArgs(tool, args) {
  if (!args || typeof args !== 'object') return '';
  if (tool === 'pc_read') return `${args.path || ''}${args.startLine ? `:${args.startLine}-${args.endLine || ''}` : ''}`;
  if (tool === 'pc_write') return `${args.path || ''} (${String(args.content || '').length} chars)`;
  if (tool === 'pc_list' || tool === 'pc_stat') return String(args.path || '.');
  if (tool === 'pc_search') return `${args.query || args.glob || '*'} @ ${args.path || '.'}`;
  if (tool === 'pc_exec') return String(args.command || '').slice(0, 140);
  if (tool === 'pc_select_device') return String(args.deviceId || 'auto');
  return '';
}

function normalizePermissions(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    read: obj.read !== false,
    write: obj.write === true,
    exec: obj.exec === true,
  };
}

function normalizeRoots(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, 20);
}

export function createDeviceRouter({ log = () => {}, staleTimeoutMs = DEFAULT_STALE_TIMEOUT_MS } = {}) {
  /** @type {Map<string, any>} */
  const devices = new Map();
  /** @type {Array<any>} */
  const activity = [];
  let selectionMode = 'auto';
  let pinnedDeviceId = null;
  let seq = 0;

  function sendKickAndClose(dev, code = 4409, reason = 'disconnected by user') {
    try {
      if (dev.ws.readyState === 1) {
        dev.ws.send(JSON.stringify({ type: 'kicked', code, reason }));
      }
    } catch {
      // ignore send errors on closing socket
    }
    try {
      dev.ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  const reapTimer = staleTimeoutMs > 0
    ? setInterval(() => {
      const now = Date.now();
      for (const dev of [...devices.values()]) {
        if (now - dev.lastSeenAt > staleTimeoutMs) {
          devices.delete(dev.deviceId);
          failAllPending(dev, 'pc_offline', `电脑「${dev.label}」心跳超时，已断开连接`);
          log(`device heartbeat timeout: ${dev.deviceId}`);
          try { dev.ws.close(4408, 'heartbeat timeout'); } catch {}
        }
      }
    }, Math.min(15_000, Math.max(1_000, Math.floor(staleTimeoutMs / 3))))
    : null;
  reapTimer?.unref?.();

  function recordActivity(entry) {
    activity.unshift({
      id: randomUUID(),
      at: Date.now(),
      ...entry,
    });
    if (activity.length > MAX_ACTIVITY) {
      activity.length = MAX_ACTIVITY;
    }
  }

  function publicDevice(device) {
    return {
      deviceId: device.deviceId,
      label: device.label,
      platform: device.platform,
      mode: device.mode,
      roots: device.roots,
      permissions: device.permissions,
      focused: device.focused,
      userAgent: device.userAgent,
      clientIp: device.clientIp,
      connectedAt: device.connectedAt,
      lastSeenAt: device.lastSeenAt,
      lastFocusedAt: device.lastFocusedAt,
      companionConnected: device.companionConnected,
    };
  }

  function resolveTargetDevice(requestedDeviceId = null) {
    if (requestedDeviceId && typeof requestedDeviceId === 'string') {
      const target = devices.get(requestedDeviceId.trim());
      if (!target) {
        throw new LocalPcError('device_not_found', `未找到设备 ${requestedDeviceId}，请检查当前在线设备列表。`);
      }
      return target;
    }

    if (selectionMode === 'pinned' && pinnedDeviceId) {
      const pinned = devices.get(pinnedDeviceId);
      if (pinned) return pinned;
    }

    if (devices.size === 0) {
      throw new LocalPcError(
        'pc_offline',
        '当前没有电脑连接到 mintcli。请在你要操作的电脑浏览器里打开「我的电脑 · Local PC」标签页（或开启扩展/本机伴侣）完成连接。',
      );
    }

    const candidates = [...devices.values()];
    candidates.sort((a, b) => {
      if (a.focused !== b.focused) return a.focused ? -1 : 1;
      if (a.lastFocusedAt !== b.lastFocusedAt) return b.lastFocusedAt - a.lastFocusedAt;
      return b.lastSeenAt - a.lastSeenAt;
    });
    return candidates[0];
  }

  function failAllPending(device, code, message) {
    for (const [id, pending] of device.pending.entries()) {
      clearTimeout(pending.timer);
      device.pending.delete(id);
      pending.reject(new LocalPcError(code, message));
    }
  }

  function attachSocket(ws, reqMeta = {}) {
    let device = null;
    const helloTimer = setTimeout(() => {
      if (!device) {
        ws.close(4401, 'hello timeout');
      }
    }, 8000);
    helloTimer.unref?.();

    ws.on('message', (rawData) => {
      let msg;
      try {
        msg = JSON.parse(String(rawData));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'hello') {
        clearTimeout(helloTimer);
        const deviceId = String(msg.deviceId || '').trim() || `pc-${randomUUID().slice(0, 8)}`;
        const previous = devices.get(deviceId);
        if (previous) {
          failAllPending(previous, 'pc_replaced', '该设备建立了新的连接，旧连接已替换');
          devices.delete(deviceId);
          sendKickAndClose(previous, 4409, '该设备已在其他标签页或客户端重新连接');
        }

        const now = Date.now();
        device = {
          deviceId,
          ws,
          label: String(msg.label || msg.hostname || '未命名电脑').slice(0, 80),
          platform: String(msg.platform || 'unknown').slice(0, 40),
          mode: String(msg.mode || 'browser-fs').slice(0, 32),
          roots: normalizeRoots(msg.roots),
          permissions: normalizePermissions(msg.permissions),
          focused: msg.focused !== false,
          companionConnected: Boolean(msg.companionConnected),
          userAgent: String(msg.userAgent || reqMeta.userAgent || '').slice(0, 240),
          clientIp: String(reqMeta.clientIp || '').slice(0, 64),
          connectedAt: now,
          lastSeenAt: now,
          lastFocusedAt: msg.focused !== false ? now : 0,
          pending: new Map(),
        };
        devices.set(deviceId, device);
        ws.send(JSON.stringify({ type: 'welcome', deviceId, serverTime: now }));
        log(`device connected: ${device.deviceId} (${device.label}, mode=${device.mode})`);
        return;
      }

      if (!device) return;
      device.lastSeenAt = Date.now();

      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        return;
      }

      if (msg.type === 'update' || msg.type === 'focus') {
        if (typeof msg.label === 'string' && msg.label.trim()) {
          device.label = msg.label.trim().slice(0, 80);
        }
        if (typeof msg.mode === 'string' && msg.mode.trim()) {
          device.mode = msg.mode.trim().slice(0, 32);
        }
        if (Array.isArray(msg.roots)) {
          device.roots = normalizeRoots(msg.roots);
        }
        if (msg.permissions && typeof msg.permissions === 'object') {
          device.permissions = normalizePermissions(msg.permissions);
        }
        if (typeof msg.companionConnected === 'boolean') {
          device.companionConnected = msg.companionConnected;
        }
        if (typeof msg.focused === 'boolean') {
          const becameFocused = !device.focused && msg.focused;
          device.focused = msg.focused;
          if (msg.type === 'focus' ? msg.focused : becameFocused) {
            device.lastFocusedAt = Date.now();
          }
        }
        return;
      }

      if (msg.id != null && device.pending.has(msg.id)) {
        const pending = device.pending.get(msg.id);
        device.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new LocalPcError(msg.error.code || 'rpc_error', msg.error.message || '执行失败'));
        } else {
          pending.resolve(msg.result);
        }
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (!device) return;
      if (devices.get(device.deviceId) === device) {
        devices.delete(device.deviceId);
        failAllPending(device, 'pc_offline', `电脑「${device.label}」已断开连接`);
        log(`device disconnected: ${device.deviceId}`);
      }
    });

    ws.on('error', () => {
      // Close handler performs cleanup
    });
  }

  function callDevice(device, method, params, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (device.ws.readyState !== 1) {
        reject(new LocalPcError('pc_offline', `电脑「${device.label}」已离线`));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        if (device.pending.delete(id)) {
          reject(new LocalPcError('timeout', `电脑「${device.label}」在 ${Math.round(timeoutMs / 1000)} 秒内未响应 (${method})`));
        }
      }, timeoutMs);
      timer.unref?.();
      device.pending.set(id, { resolve, reject, timer });
      try {
        device.ws.send(JSON.stringify({ type: 'rpc', id, method, params }));
      } catch (err) {
        if (device.pending.delete(id)) {
          clearTimeout(timer);
          reject(new LocalPcError('pc_offline', `发送请求失败: ${err.message}`));
        }
      }
    });
  }

  function getStatus() {
    const list = [...devices.values()].map(publicDevice);
    let activeDevice = null;
    try {
      activeDevice = publicDevice(resolveTargetDevice(null));
    } catch {
      activeDevice = null;
    }
    return {
      connected: list.length > 0,
      selectionMode,
      pinnedDeviceId,
      pinnedDeviceOnline: selectionMode === 'pinned' ? Boolean(pinnedDeviceId && devices.has(pinnedDeviceId)) : null,
      activeDevice,
      devices: list,
      activity: [...activity],
    };
  }

  function selectDevice(deviceId) {
    if (!deviceId || deviceId === 'auto') {
      selectionMode = 'auto';
      pinnedDeviceId = null;
      return getStatus();
    }
    if (!devices.has(deviceId)) {
      throw new LocalPcError('device_not_found', `设备 ${deviceId} 不在线`);
    }
    selectionMode = 'pinned';
    pinnedDeviceId = deviceId;
    return getStatus();
  }

  async function runTool(toolName, args = {}) {
    const started = Date.now();
    const safeArgs = args && typeof args === 'object' ? args : {};
    const summary = summarizeArgs(toolName, safeArgs);

    try {
      if (toolName === 'pc_status') {
        const result = getStatus();
        recordActivity({ tool: toolName, summary: `${result.devices.length} online`, ok: true, ms: Date.now() - started });
        return result;
      }

      if (toolName === 'pc_select_device') {
        const result = selectDevice(typeof safeArgs.deviceId === 'string' ? safeArgs.deviceId.trim() : 'auto');
        recordActivity({ tool: toolName, summary, ok: true, ms: Date.now() - started });
        return result;
      }

      if (!ALLOWED_RPC_TOOLS.has(toolName)) {
        throw new LocalPcError('unknown_tool', `不支持的工具: ${toolName || '(empty)'}`);
      }

      const targetId = typeof safeArgs.deviceId === 'string' && safeArgs.deviceId.trim() ? safeArgs.deviceId.trim() : null;
      const device = resolveTargetDevice(targetId);

      if (!device.permissions.read && toolName !== 'pc_exec') {
        throw new LocalPcError(
          'permission_denied',
          `当前电脑「${device.label}」未挂载任何可读目录，也未连接本机伴侣。`,
        );
      }

      if (toolName === 'pc_write' && !device.permissions.write) {
        throw new LocalPcError(
          'permission_denied',
          `当前电脑「${device.label}」处于只读模式。如需允许写入文件，请在电脑的 Local PC 面板或本机伴侣开启写入权限。`,
        );
      }

      if (toolName === 'pc_exec') {
        if (!device.companionConnected) {
          throw new LocalPcError(
            'companion_required',
            `当前电脑「${device.label}」仅挂载了浏览器文件夹（受浏览器沙箱限制不能执行系统命令）。请在当前电脑启动「本机全能伴侣」并授权命令执行。`,
          );
        }
        if (!device.permissions.exec) {
          throw new LocalPcError(
            'permission_denied',
            `当前电脑「${device.label}」未开启命令执行权限（exec）。如需执行命令，请用 --allow-exec 启动本机伴侣。`,
          );
        }
      }

      const timeoutMs = toolName === 'pc_exec'
        ? Math.min(125_000, Math.max(5_000, (Number(safeArgs.timeoutSec) || 30) * 1000 + 5_000))
        : DEFAULT_CALL_TIMEOUT_MS;

      const result = await callDevice(device, toolName, safeArgs, timeoutMs);
      recordActivity({
        tool: toolName,
        deviceLabel: device.label,
        summary,
        ok: true,
        ms: Date.now() - started,
      });
      return {
        device: { deviceId: device.deviceId, label: device.label, mode: device.mode },
        ...((result && typeof result === 'object') ? result : { value: result }),
      };
    } catch (err) {
      recordActivity({
        tool: toolName,
        summary,
        ok: false,
        error: err.message || String(err),
        ms: Date.now() - started,
      });
      throw err;
    }
  }

  function kickDevice(deviceId, reason = '已被用户手动断开') {
    if (!deviceId) {
      for (const dev of [...devices.values()]) {
        sendKickAndClose(dev, 4409, reason);
      }
      return;
    }
    const dev = devices.get(deviceId);
    if (dev) {
      sendKickAndClose(dev, 4409, reason);
    }
  }

  function kickCompanions(reason = '配对密钥已重置，请更新伴侣或扩展密钥') {
    for (const dev of [...devices.values()]) {
      if (dev.companionConnected) {
        sendKickAndClose(dev, 4409, reason);
      }
    }
  }

  function destroy() {
    if (reapTimer) clearInterval(reapTimer);
  }

  return {
    attachSocket,
    getStatus,
    selectDevice,
    runTool,
    kickDevice,
    kickCompanions,
    destroy,
  };
}
