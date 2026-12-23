// Browser side of the bridge: accepts the Chrome extension's WebSocket, authenticates it with the
// pairing token, and gives the rest of the server a request/response + event interface.
// This listener is the only part reachable from the internet, and it can only ever *be* a browser:
// nothing sent here can call tools or control anything.
import { EventEmitter } from 'node:events';
import { createHash, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';

const sha = (s) => createHash('sha256').update(String(s)).digest();
export class BridgeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export class Bridge extends EventEmitter {
  // The extension pings every 20 s; after staleMs without a byte from it, the browser is gone.
  constructor({ getToken, log = () => {}, staleMs = 50000, checkMs = 5000 }) {
    super();
    this.getToken = getToken; this.log = log;
    this.conn = null; this.pending = new Map(); this.seq = 0; this.unauthed = new Set();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 96 * 1024 * 1024, perMessageDeflate: { threshold: 2048 } });
    this.reaper = setInterval(() => this.#dropIfStale(staleMs), checkMs);
    this.reaper.unref?.();
  }

  #dropIfStale(staleMs) {
    const conn = this.conn;
    if (!conn) return;
    // Count raw bytes, not messages: one large screenshot can take longer than staleMs to arrive.
    const bytes = conn.ws._socket ? conn.ws._socket.bytesRead : conn.bytes;
    if (bytes !== conn.bytes) { conn.bytes = bytes; conn.lastByte = Date.now(); return; }
    if (Date.now() - conn.lastByte <= staleMs) return;
    this.log('bridge: browser stopped responding, dropping it');
    this.conn = null;
    this.#failAll('browser_offline', '浏览器没有响应（电脑可能休眠或断网了）');
    // terminate, not close: a 4409/4401 would tell the extension to stay away, and it should come back.
    conn.ws.terminate();
    this.emit('offline');
  }

  /** Attach to an http.Server: only GET /bridge upgrades are accepted. */
  listen(httpServer) {
    httpServer.on('upgrade', (req, socket, head) => {
      let path = '';
      try { path = new URL(req.url || '/', 'http://x').pathname; } catch {}
      if (path !== '/bridge' || this.unauthed.size >= 16) { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws, req));
    });
  }

  #accept(ws, req) {
    this.unauthed.add(ws);
    const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const timer = setTimeout(() => ws.close(4401, 'hello timeout'), 8000);
    ws.on('error', () => {});
    ws.once('close', () => { clearTimeout(timer); this.unauthed.delete(ws); });
    ws.once('message', (data) => {
      clearTimeout(timer); this.unauthed.delete(ws);
      let m = null;
      try { m = JSON.parse(String(data).slice(0, 4096)); } catch {}
      const token = this.getToken();
      if (!m || m.type !== 'hello' || !token || !timingSafeEqual(sha(m.token || ''), sha(token))) {
        this.log(`bridge: rejected connection from ${ip}`);
        ws.close(4401, 'bad token');
        return;
      }
      this.#adopt(ws, { ip, ua: String(m.ua || '').slice(0, 300), version: String(m.version || '').slice(0, 20) });
    });
  }

  #adopt(ws, info) {
    const old = this.conn;
    if (old) { this.conn = null; this.#failAll('browser_offline', '浏览器连接被新的连接替换'); try { old.ws.close(4409, 'replaced'); } catch {} }
    const conn = { ws, info, since: Date.now(), lastSeen: Date.now(), lastByte: Date.now(), bytes: 0 };
    this.conn = conn;
    ws.on('message', (data) => this.#onMessage(conn, data));
    ws.on('close', () => {
      if (this.conn !== conn) return;
      this.conn = null;
      this.#failAll('browser_offline', '浏览器断开了连接');
      this.log('bridge: browser disconnected');
      this.emit('offline');
    });
    ws.send(JSON.stringify({ type: 'welcome' }));
    this.log(`bridge: browser connected from ${info.ip} (extension ${info.version})`);
    this.emit('online', info);
  }

  #onMessage(conn, data) {
    if (this.conn !== conn) return;
    conn.lastSeen = Date.now();
    let m;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m.type === 'ping') { conn.ws.send('{"type":"pong"}'); return; }
    if (m.type === 'event') { this.emit('event', m); return; }
    const p = m.id != null && this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id); clearTimeout(p.timer);
    if (m.error) p.reject(new BridgeError(m.error.code || 'error', m.error.message || 'error'));
    else p.resolve(m.result);
  }

  #failAll(code, message) {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new BridgeError(code, message)); this.pending.delete(id); }
  }

  get online() { return Boolean(this.conn); }
  get info() { return this.conn ? { ...this.conn.info, since: this.conn.since, lastSeen: this.conn.lastSeen } : null; }

  /** Ask the extension to do something. Returns { promise, cancel } so callers can abandon a hung call. */
  call(method, params = {}, timeout = 30000) {
    let cancel = () => {};
    const promise = new Promise((resolve, reject) => {
      if (!this.conn) { reject(new BridgeError('browser_offline', 'Chrome 没有连接：请确认电脑上的 Chrome 开着，并且「mintcli Chrome Bridge」扩展显示 ON')); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BridgeError('timeout', `浏览器 ${Math.round(timeout / 1000)} 秒内没有响应（${params.method || method}）`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      cancel = (err) => { if (this.pending.delete(id)) { clearTimeout(timer); reject(err); } };
      try { this.conn.ws.send(JSON.stringify({ id, method, params })); } catch (e) { cancel(new BridgeError('browser_offline', '发送失败：' + e.message)); }
    });
    return { promise, cancel };
  }
  request(method, params, timeout) { return this.call(method, params, timeout).promise; }

  /** Drop the current browser now (state is updated before the socket finishes closing). */
  kick(code = 4409, reason = 'kicked') {
    const conn = this.conn;
    if (!conn) return;
    this.conn = null;
    this.#failAll('browser_offline', '浏览器连接已被断开');
    try { conn.ws.close(code, reason); } catch {}
    this.emit('offline');
  }
}
