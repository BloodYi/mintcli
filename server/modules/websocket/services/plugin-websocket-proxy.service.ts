import type { IncomingMessage } from 'node:http';
import { WebSocket, type RawData } from 'ws';

const MAX_PENDING_FRAMES = 64;
const MAX_PENDING_BYTES = 1024 * 1024;

function rawDataByteLength(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  }
  return 0;
}

function isForwardableCloseCode(code: number): boolean {
  return (
    code === 1000
    || (code >= 1001 && code <= 1014 && code !== 1005 && code !== 1006)
    || (code >= 3000 && code <= 4999)
  );
}

function buildForwardedHeaders(incomingRequest?: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!incomingRequest?.headers) return headers;

  const cfIp = incomingRequest.headers['cf-connecting-ip'];
  const xff = incomingRequest.headers['x-forwarded-for'];
  const ua = incomingRequest.headers['user-agent'];
  const remoteIp = incomingRequest.socket?.remoteAddress;

  if (typeof cfIp === 'string' && cfIp.trim()) {
    headers['cf-connecting-ip'] = cfIp.trim();
  }
  if (typeof xff === 'string' && xff.trim()) {
    headers['x-forwarded-for'] = xff.trim();
  } else if (remoteIp) {
    headers['x-forwarded-for'] = remoteIp;
  }
  if (typeof ua === 'string' && ua.trim()) {
    headers['user-agent'] = ua.trim();
  }
  return headers;
}

/**
 * Proxies an authenticated client websocket to a plugin websocket endpoint.
 */
export function handlePluginWsProxy(
  clientWs: WebSocket,
  pathname: string,
  getPluginPort: (pluginName: string) => number | null | Promise<number | null>,
  incomingRequest?: IncomingMessage,
): void {
  const pluginName = pathname.replace('/plugin-ws/', '');
  if (!pluginName || /[^a-zA-Z0-9_-]/.test(pluginName)) {
    clientWs.close(4400, 'Invalid plugin name');
    return;
  }

  let upstream: WebSocket | null = null;
  let clientClosed = false;
  const pendingFrames: Array<{ data: RawData; isBinary: boolean }> = [];
  let pendingBytes = 0;

  const handleUpstreamError = (error: Error) => {
    pendingFrames.length = 0;
    pendingBytes = 0;
    console.error(`[Plugins] WS proxy error for "${pluginName}":`, error.message);
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(4502, 'Upstream error');
    }
  };

  const disposeUpstream = () => {
    clientClosed = true;
    pendingFrames.length = 0;
    pendingBytes = 0;
    if (!upstream) return;
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.close();
    } else if (upstream.readyState === WebSocket.CONNECTING) {
      // Detach normal error handler and suppress handshake-abort error on intentional teardown.
      upstream.off('error', handleUpstreamError);
      upstream.on('error', () => undefined);
      upstream.terminate();
    }
  };

  clientWs.on('message', (data, isBinary) => {
    if (upstream && upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary: isBinary });
      return;
    }
    if (!upstream || upstream.readyState === WebSocket.CONNECTING) {
      const size = rawDataByteLength(data);
      if (pendingFrames.length >= MAX_PENDING_FRAMES || pendingBytes + size > MAX_PENDING_BYTES) {
        disposeUpstream();
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(1009, 'Handshake buffer exceeded');
        }
        return;
      }
      pendingFrames.push({ data, isBinary });
      pendingBytes += size;
    }
  });

  clientWs.on('close', disposeUpstream);
  clientWs.on('error', disposeUpstream);

  const connectUpstream = (port: number | null) => {
    if (clientClosed || clientWs.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!port) {
      clientWs.close(4404, 'Plugin not running');
      return;
    }

    const headers = buildForwardedHeaders(incomingRequest);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    upstream = socket;

    socket.on('open', () => {
      console.log(`[Plugins] WS proxy connected to "${pluginName}" on port ${port}`);
      if (clientClosed || clientWs.readyState !== WebSocket.OPEN) {
        disposeUpstream();
        return;
      }
      while (pendingFrames.length > 0 && socket.readyState === WebSocket.OPEN) {
        const frame = pendingFrames.shift()!;
        socket.send(frame.data, { binary: frame.isBinary });
      }
      pendingBytes = 0;
    });

    socket.on('message', (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data, { binary: isBinary });
      }
    });

    socket.on('close', (code, reasonBuffer) => {
      pendingFrames.length = 0;
      pendingBytes = 0;
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        if (isForwardableCloseCode(code)) {
          const reason = reasonBuffer ? reasonBuffer.toString('utf8') : '';
          clientWs.close(code, reason);
        } else {
          clientWs.close();
        }
      }
    });

    socket.on('error', handleUpstreamError);
  };

  let portOrPromise: number | null | Promise<number | null>;
  try {
    portOrPromise = getPluginPort(pluginName);
  } catch (error) {
    console.error(`[Plugins] Failed to resolve port for "${pluginName}":`, error);
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(4502, 'Plugin lookup failed');
    }
    return;
  }

  if (portOrPromise && typeof (portOrPromise as Promise<number | null>).then === 'function') {
    void (portOrPromise as Promise<number | null>).then(
      (port) => connectUpstream(port),
      (error) => {
        console.error(`[Plugins] Failed to start plugin "${pluginName}" for WS:`, error);
        if (!clientClosed && clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(4502, 'Plugin start failed');
        }
      },
    );
  } else {
    connectUpstream(portOrPromise as number | null);
  }
}
