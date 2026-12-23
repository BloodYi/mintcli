import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { useAuth } from '@/modules/auth';
import { CHAT_TRANSPORT_RESUMED } from '@/shared/constants';
import { IS_PLATFORM } from '@/shared/utils';
import { expireAuthSession, isAuthTokenExpired } from '@/shared/authToken';
import type { ServerEvent } from '@/shared/types';


type ServerEventListener = (event: ServerEvent) => void;

/**
 * Where the chat socket stands. `connecting` covers a handshake the provider
 * started on purpose (after sign-in) and the time signed out; `disconnected` a
 * socket that closed on its own (it dropped, or an attempt failed) until a
 * reconnect opens again.
 */
type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

/**
 * Most frames {@link WebSocketContextType.sendMessage} holds while the socket
 * is not open. Only a long outage with a user who keeps sending fills it; past
 * the cap the oldest frame is dropped, so memory stays bounded.
 */
const OUTBOX_LIMIT = 200;
const RESUME_AFTER_MS = 15_000;
const HANDSHAKE_TIMEOUT_MS = 12_000;
const RECEIPT_TIMEOUT_MS = 10_000;
// A line can die without either end being told: a changed proxy node, a lost mobile
// signal. A page in view that has heard nothing for SILENCE_MS asks the server for a
// sign of life, and replaces a socket that stays silent until DEAD_AFTER_MS.
const LIFE_CHECK_MS = 4_000;
const SILENCE_MS = 12_000;
const DEAD_AFTER_MS = 24_000;

// Mobile browsers can leave an abandoned connection OPEN or CLOSING indefinitely.
// Detach first so a delayed close cannot disconnect its replacement.
function retireSocket(socket: WebSocket) {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onclose = null;
  socket.onerror = null;
  socket.close();
}

type WebSocketContextType = {
  ws: WebSocket | null;
  /**
   * Sends a frame on the chat socket. While the socket is still handshaking or
   * reconnecting, the frame waits in an outbox and goes out, in order, as soon
   * as a socket opens; signing out discards whatever is still waiting.
   */
  sendMessage: (message: unknown) => void;
  /**
   * Subscribes to every websocket frame. Returns an unsubscribe function.
   *
   * This is the primary consumption API: events are dispatched synchronously
   * to every listener, so rapid back-to-back frames cannot be coalesced or
   * dropped. Frames are deliberately not copied into React state; each
   * listener updates only the state owned by the feature that handles it.
   */
  subscribe: (listener: ServerEventListener) => () => void;
  isConnected: boolean;
  /**
   * Lets the UI tell a lost connection (`disconnected`, reconnecting every few
   * seconds) apart from the first handshake (`connecting`), so it can show the
   * former without flashing on every page load. A socket the provider replaces
   * on purpose, after a sign-in, reports `connecting` until the new one opens,
   * never `disconnected`.
   */
  connectionStatus: ConnectionStatus;
};

const WebSocketContext = createContext<WebSocketContextType | null>(null);

export const useWebSocket = () => {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error('useWebSocket must be used within a WebSocketProvider');
  }
  return context;
};

const buildWebSocketUrl = (token: string | null) => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (IS_PLATFORM) return `${protocol}//${window.location.host}/ws`; // Platform mode: Use same domain as the page (goes through proxy)
  if (!token) return null;
  if (isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`; // OSS mode: Use same host:port that served the page
};

const useWebSocketProviderState = (): WebSocketContextType => {
  const wsRef = useRef<WebSocket | null>(null);
  const unmountedRef = useRef(false); // Track if component is unmounted
  // Unacknowledged sends survive socket replacement for this login.
  const unconfirmed = useRef(new Map<string, string>());
  const failures = useRef(0);
  // When the open socket last delivered anything; read by the life check.
  const heardAt = useRef(0);
  const hasConnectedRef = useRef(false); // Track if we've ever connected (to detect reconnects)
  /**
   * Listener registry for the subscribe API. A ref (not state) because the
   * set must be readable synchronously inside `onmessage` and never trigger
   * re-renders of the provider tree.
   */
  const listenersRef = useRef(new Set<ServerEventListener>());
  // Drives `isConnected` and the workspace header's "Reconnecting" indicator.
  // Three values rather than a boolean: a first handshake still in flight must
  // not read as a lost connection, or every page load would flash the indicator.
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // One deadline per socket, first for opening and then for outstanding receipts.
  const deadlineRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearDeadline = useCallback(() => {
    if (deadlineRef.current !== null) clearTimeout(deadlineRef.current);
    deadlineRef.current = null;
  }, []);
  const watchReceipts = useCallback((socket: WebSocket, reconnect: () => void) => {
    if (deadlineRef.current !== null || !unconfirmed.current.size) return;
    deadlineRef.current = setTimeout(() => {
      if (wsRef.current === socket && unconfirmed.current.size) reconnect();
    }, RECEIPT_TIMEOUT_MS);
  }, []);
  const { isLoading: isAuthLoading, token, user } = useAuth();
  // The socket authenticates once, at the handshake; the server never checks
  // the token of an open socket again. So a refreshed token only has to reach
  // the next handshake, and is read from a ref rather than rebuilding the
  // socket. Rebuilding it on every rotation dropped whatever was sent while the
  // new socket was handshaking: once a stored token is past half its lifetime,
  // every response in the first burst after opening the app carries a new one,
  // and the socket was torn down and reopened once per token.
  const tokenRef = useRef(token);
  const hasToken = Boolean(token);
  /**
   * Frames sent while no socket is open, serialized, oldest first. A ref (not
   * state) because nothing renders from it; `onopen` drains it.
   */
  const outboxRef = useRef<string[]>([]);
  /**
   * Whether frames may wait in the outbox: only while signed in, so nothing
   * typed in one sign-in can go out on the socket of the next.
   */
  const acceptsQueuedFramesRef = useRef(false);

  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  const flushOutbox = useCallback((socket: WebSocket) => {
    while (outboxRef.current.length > 0 && socket.readyState === WebSocket.OPEN) {
      // Removed only once handed to the socket, so a send that throws keeps it
      // and the rest for the next socket.
      socket.send(outboxRef.current[0]);
      outboxRef.current.shift();
    }
  }, []);

  const dispatch = useCallback((event: ServerEvent) => {
    for (const listener of listenersRef.current) {
      try {
        listener(event);
      } catch (error) {
        console.error('WebSocket listener error:', error);
      }
    }
  }, []);

  // Named function expression so the reconnect timer below can call itself
  // without reading the `connect` binding while it is still initializing.
  const connect = useCallback(function connect() {
    if (unmountedRef.current) return; // Prevent connection if unmounted
    if (!IS_PLATFORM && (isAuthLoading || !user)) return;
    if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
    reconnectTimeoutRef.current = null;
    clearDeadline();
    if (wsRef.current) {
      retireSocket(wsRef.current);
      wsRef.current = null;
      setConnectionStatus('disconnected');
    }
    const scheduleRetry = () => {
      clearDeadline();
      setConnectionStatus('disconnected');
      reconnectTimeoutRef.current = setTimeout(connect,
        Math.min(30000, 3000 * 2 ** Math.max(0, failures.current++ - 1)));
    };
    try {
      // Read at call time, so a reconnect after a drop uses the latest token.
      const wsUrl = buildWebSocketUrl(tokenRef.current);

      if (!wsUrl) return console.warn('No authentication token found for WebSocket connection');

      const websocket = new WebSocket(wsUrl);
      // Store connecting sockets too, so a sign-out can close them before their
      // handshake completes.
      wsRef.current = websocket;

      deadlineRef.current = setTimeout(() => {
        if (wsRef.current !== websocket) return;
        retireSocket(websocket);
        wsRef.current = null;
        scheduleRetry();
      }, HANDSHAKE_TIMEOUT_MS);

      websocket.onopen = () => {
        if (wsRef.current !== websocket) return;
        clearDeadline();
        failures.current = 0;
        heardAt.current = Date.now();
        setConnectionStatus('connected');
        // What was sent during the handshake or the outage goes out before the
        // reconnect signal below, whose listeners re-subscribe and re-check
        // session state: those checks then already see the queued sends.
        try {
          for (const payload of unconfirmed.current.values()) websocket.send(payload);
          watchReceipts(websocket, connect);
          flushOutbox(websocket);
        } catch (error) {
          console.error('Error sending queued WebSocket messages:', error);
          retireSocket(websocket);
          wsRef.current = null;
          scheduleRetry();
          return;
        }
        if (hasConnectedRef.current) {
          // This is a reconnect — signal so components can catch up on missed messages
          dispatch({ kind: 'websocket_reconnected', timestamp: Date.now() });
        }
        hasConnectedRef.current = true;
      };

      websocket.onmessage = (event) => {
        if (wsRef.current !== websocket) return;
        heardAt.current = Date.now();
        try {
          const data = JSON.parse(event.data) as ServerEvent;
          const receipt = data as { kind?: string; deliveryId?: string };
          if (receipt.kind === 'chat.pong') return;
          if (receipt.kind === 'chat.received' && receipt.deliveryId) {
            unconfirmed.current.delete(receipt.deliveryId);
            if (!unconfirmed.current.size) clearDeadline();
            return;
          }
          dispatch(data);
        } catch (error) {
          console.error('Error parsing WebSocket message:', error);
        }
      };

      websocket.onclose = () => {
        if (wsRef.current !== websocket) {
          return;
        }
        wsRef.current = null;
        scheduleRetry();
      };

      websocket.onerror = (error) => {
        console.error('WebSocket error:', error);
      };

    } catch (error) {
      console.error('Error creating WebSocket connection:', error);
      scheduleRetry();
    }
  }, [clearDeadline, dispatch, flushOutbox, isAuthLoading, user, watchReceipts]); // the token is read from tokenRef, see above

  // Declared after `connect` so the effect body does not reference it before
  // initialization. `connect` is memoized on [dispatch, flushOutbox,
  // isAuthLoading, user], the first two stable, so the socket is rebuilt only
  // when the signed-in state changes: sign-in, sign-out, or a token appearing
  // for a user that had none. A token rotation for the same user keeps it.
  useEffect(() => {
    // The cleanup below sets unmountedRef = true. Without this reset, every
    // re-run of the effect (e.g. on sign-in) would short-circuit connect() at
    // its unmounted guard and leave the socket permanently disconnected.
    unmountedRef.current = false;
    if (!IS_PLATFORM && (isAuthLoading || !user || !hasToken)) {
      return undefined;
    }
    const sent = unconfirmed.current;
    acceptsQueuedFramesRef.current = true;
    connect();

    // A real resume can deliver visibilitychange, pageshow and online together.
    // Replace even a nominally OPEN socket, without dropping this login's outbox.
    let hiddenAt = document.hidden ? Date.now() : null;
    let networkChanged = false;
    let lastRecovery = -Infinity;
    const startOver = () => {
      failures.current = 0;
      connect();
      window.dispatchEvent(new Event(CHAT_TRANSPORT_RESUMED));
    };
    const lifeCheck = setInterval(() => {
      const socket = wsRef.current;
      if (document.hidden || socket?.readyState !== WebSocket.OPEN) {
        // Not measured: `resume` looks after a hidden page, the retry timer after a closed socket.
        heardAt.current = Date.now();
        return;
      }
      const silence = Date.now() - heardAt.current;
      if (silence >= DEAD_AFTER_MS) startOver();
      else if (silence >= SILENCE_MS) socket.send(JSON.stringify({ type: 'chat.ping' }));
    }, LIFE_CHECK_MS);
    const hide = () => { hiddenAt ??= Date.now(); };
    const resume = () => {
      if (document.hidden) return;
      const now = Date.now();
      const longSleep = hiddenAt !== null && now - hiddenAt >= RESUME_AFTER_MS;
      hiddenAt = null;
      const lost = !wsRef.current || wsRef.current.readyState >= WebSocket.CLOSING;
      if (!longSleep && !networkChanged && !lost) return;
      networkChanged = false;
      if (!lost && now - lastRecovery < 1000) return;
      lastRecovery = now;
      startOver();
    };
    const visibility = () => document.hidden ? hide() : resume();
    const online = () => { networkChanged = true; resume(); };
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) online();
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    window.addEventListener('online', online);
    window.addEventListener('focus', resume);

    return () => {
      clearInterval(lifeCheck);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      window.removeEventListener('online', online);
      window.removeEventListener('focus', resume);
      clearDeadline();
      unmountedRef.current = true;
      // Whatever is still waiting belongs to the session that just ended.
      acceptsQueuedFramesRef.current = false;
      outboxRef.current = [];
      sent.clear();
      failures.current = 0;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      const activeSocket = wsRef.current;
      if (activeSocket) {
        retireSocket(activeSocket);
        wsRef.current = null;
      }
      // What comes next is a socket for a new sign-in, or none after a
      // sign-out or session expiry. Either way it starts from a fresh
      // handshake: the socket closed here is no longer live, and a drop seen
      // before must not show as "Reconnecting" after the next sign-in.
      setConnectionStatus('connecting');
    };
  }, [clearDeadline, connect, hasToken, isAuthLoading, user]); // reconnect after authentication changes

  const sendMessage = useCallback((message: unknown) => {
    const payload = message as { type?: string; sessionId?: string };
    const socket = wsRef.current;
    if (payload?.sessionId && ['chat.send', 'chat.edit-send', 'chat.send-now'].includes(payload.type ?? '')) {
      if (!acceptsQueuedFramesRef.current || unconfirmed.current.size >= OUTBOX_LIMIT) {
        window.alert('消息尚未送达，请保留输入并稍后重试');
        return false;
      }
      const deliveryId = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
      const body = JSON.stringify({ ...payload, deliveryId });
      unconfirmed.current.set(deliveryId, body);
      if (socket?.readyState === WebSocket.OPEN) {
        try {
          socket.send(body);
          watchReceipts(socket, connect);
        } catch {
          connect();
        }
      }
      return true;
    }
    const frame = JSON.stringify(message);
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        // Anything still queued was sent first, so it goes out first.
        flushOutbox(socket);
        if (outboxRef.current.length === 0) {
          socket.send(frame);
          return;
        }
      } catch (error) {
        // Not handed to the socket: queue it for the next one below.
        console.error('Error sending WebSocket message:', error);
      }
    }

    if (!acceptsQueuedFramesRef.current) {
      console.warn('WebSocket not connected');
      return;
    }
    // The first message after opening the app used to be lost here while the
    // socket was still handshaking; it now goes out once the socket opens.
    outboxRef.current.push(frame);
    if (outboxRef.current.length > OUTBOX_LIMIT) {
      outboxRef.current.shift();
      console.warn('WebSocket outbox full; dropped the oldest queued message');
    }
  }, [connect, flushOutbox, watchReceipts]);

  const subscribe = useCallback((listener: ServerEventListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const value: WebSocketContextType = useMemo(() =>
  ({
    ws: wsRef.current,
    sendMessage,
    subscribe,
    isConnected: connectionStatus === 'connected',
    connectionStatus,
  }), [sendMessage, subscribe, connectionStatus]);

  return value;
};

/** Mounted once by App; owns the single chat websocket that the chat, project-workspace and task-master modules subscribe to. */
export const WebSocketProvider = ({ children }: { children: React.ReactNode }) => {
  const webSocketData = useWebSocketProviderState();

  return (
    <WebSocketContext.Provider value={webSocketData}>
      {children}
    </WebSocketContext.Provider>
  );
};

export default WebSocketContext;
