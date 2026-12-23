import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD = 32 * 1024 * 1024;

function computeAcceptKey(key) {
  return createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64');
}

function encodeFrame(opcode, payloadBuffer = Buffer.alloc(0)) {
  const len = payloadBuffer.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

export class PureWebSocket extends EventEmitter {
  constructor(socket, maxPayload = DEFAULT_MAX_PAYLOAD) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.readyState = 1; // OPEN
    this.buffer = Buffer.alloc(0);
    this.fragmentedOpcode = null;
    this.fragments = [];
    this.fragmentedBytes = 0;

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.#closed(1006, ''));
    // HTTP server sockets are half-open capable: a peer that vanishes without a close frame only
    // produces 'end', so finish the socket ourselves or the drop would go unnoticed.
    socket.on('end', () => {
      this.#closed(1006, '');
      socket.destroy();
    });
    socket.on('error', (err) => {
      this.emit('error', err);
    });
  }

  /** Emits 'close' exactly once, whichever way the connection ended. */
  #closed(code, reason) {
    this.readyState = 3;
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit('close', code, reason);
  }

  send(data) {
    if (this.readyState !== 1) return false;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const opcode = Buffer.isBuffer(data) ? 0x02 : 0x01;
    try {
      this.socket.write(encodeFrame(opcode, buf));
      return true;
    } catch (err) {
      this.emit('error', err);
      return false;
    }
  }

  ping(data = '') {
    if (this.readyState !== 1) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    try {
      this.socket.write(encodeFrame(0x09, buf.subarray(0, 125)));
    } catch {
      // Ignore write on dying socket
    }
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    let reasonText = String(reason || '');
    while (Buffer.byteLength(reasonText, 'utf8') > 123) {
      reasonText = reasonText.slice(0, -1);
    }
    const reasonBuf = Buffer.from(reasonText, 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.socket.end(encodeFrame(0x08, payload));
    } catch {
      this.socket.destroy();
    }
    setTimeout(() => {
      this.socket.destroy();
      this.#closed(1006, '');
    }, 500).unref();
  }

  terminate() {
    this.socket.destroy();
    this.#closed(1006, '');
  }

  #onData(chunk) {
    if (this.readyState === 3) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = Boolean(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayload)) {
          this.close(1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayload) {
        this.close(1009, 'Payload too large');
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const totalFrameLen = offset + maskBytes + payloadLen;
      if (this.buffer.length < totalFrameLen) return;

      let payload = this.buffer.subarray(offset + maskBytes, totalFrameLen);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      }

      this.buffer = totalFrameLen === this.buffer.length
        ? Buffer.alloc(0)
        : this.buffer.subarray(totalFrameLen);

      if (opcode === 0x08) {
        const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (this.readyState === 1) {
          this.close(closeCode, closeReason);
        }
        this.#closed(closeCode, closeReason);
        return;
      }

      if (opcode === 0x09) {
        if (this.readyState === 1) {
          try {
            this.socket.write(encodeFrame(0x0a, payload));
          } catch {
            // ignore
          }
        }
        continue;
      }

      if (opcode === 0x0a) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (fin) {
          this.emit('message', opcode === 0x01 ? payload.toString('utf8') : payload, opcode === 0x02);
        } else {
          this.fragmentedOpcode = opcode;
          this.fragments = [payload];
          this.fragmentedBytes = payload.length;
        }
      } else if (opcode === 0x00) {
        if (this.fragmentedOpcode == null) {
          this.close(1002, 'Unexpected continuation frame');
          return;
        }
        this.fragmentedBytes += payload.length;
        if (this.fragmentedBytes > this.maxPayload) {
          this.close(1009, 'Payload too large');
          return;
        }
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragmentedOpcode;
          this.fragmentedOpcode = null;
          this.fragments = [];
          this.fragmentedBytes = 0;
          this.emit('message', op === 0x01 ? full.toString('utf8') : full, op === 0x02);
        }
      }
    }
  }
}

export function attachPureWebSocketServer(httpServer, { path = '/ws', maxPayload = DEFAULT_MAX_PAYLOAD, onConnection }) {
  const activeSockets = new Set();
  httpServer.closeWebSockets = () => {
    for (const sock of activeSockets) {
      try { sock.destroy(); } catch {}
    }
    activeSockets.clear();
  };
  httpServer.on('close', httpServer.closeWebSockets);

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== path) {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = computeAcceptKey(String(key).trim());
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n');
    socket.write(responseHeaders);
    socket.setNoDelay(true);
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
    const ws = new PureWebSocket(socket, maxPayload);
    onConnection(ws, req);
    if (head && head.length > 0) {
      ws.socket.emit('data', head);
    }
  });
}
