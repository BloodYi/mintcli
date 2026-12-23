import assert from 'node:assert/strict';

import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

/**
 * Issue #582: when the chat socket dropped, nothing in the UI changed, so a
 * message typed during the outage was lost without the user noticing. The
 * provider now reports `connectionStatus`, which tells a lost connection
 * (`disconnected`) apart from the first handshake (`connecting`, which must not
 * flash a warning on every page load).
 *
 * The first message after opening the app could still be lost: once the stored
 * token was past half its lifetime, every response in the first burst carried a
 * refreshed token, the socket was rebuilt for each one, and a frame sent while
 * the new socket handshook was dropped. A token rotation now keeps the open
 * socket, and frames sent while no socket is open wait for the next one.
 */

type FakeAuth = { user: { id: number } | null; token: string | null; isLoading: boolean };

// Mutable so a test can hand the provider a refreshed token or sign the user
// out. `user` keeps one identity throughout; a fresh object would rebuild
// `connect` on every render.
const AUTH = vi.hoisted(() => {
  const user = { id: 1 };
  return { user, current: { user, token: 'token-1', isLoading: false } as FakeAuth };
});

vi.mock('@/modules/auth', () => ({
  useAuth: () => AUTH.current,
}));

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  sent: string[] = [];
  pings = 0;
  /** False once the line is dead: nothing arrives any more, and neither end is told. */
  lineWorks = true;

  send(data: string) {
    if ((JSON.parse(data) as { type?: string }).type !== 'chat.ping') {
      this.sent.push(data);
      return;
    }
    this.pings += 1;
    if (this.lineWorks) this.onmessage?.({ data: JSON.stringify({ kind: 'chat.pong' }) });
  }

  // A real socket closed by the page still fires `close`; firing it here means
  // a swap that forgot to detach its handler would be caught.
  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  serverOpens() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  /** The network or the server ends the socket (or refuses the handshake). */
  serverDrops() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

const { WebSocketProvider, useWebSocket } = await import('@/shared/context/WebSocketContext');

/** Every status the provider rendered, in order, so a one-render flash is caught too. */
let seen: string[] = [];
let isConnected: boolean | null = null;

/** The provider's latest value, so a test can send and subscribe. */
let provided: ReturnType<typeof useWebSocket> | null = null;

function RecordStatus() {
  const value = useWebSocket();
  seen.push(String(value.connectionStatus));
  useEffect(() => {
    isConnected = value.isConnected;
    provided = value;
  });
  return null;
}

const renderProvider = () => render(<WebSocketProvider><RecordStatus /></WebSocketProvider>);
const socket = (index: number) => FakeWebSocket.instances[index] as FakeWebSocket;
const lastStatus = () => seen[seen.length - 1];
const send = (message: unknown) => (provided as NonNullable<typeof provided>).sendMessage(message);
const sentTypes = (index: number) => socket(index).sent.map((frame) => (JSON.parse(frame) as { type: string }).type);
const signIn = (token: string) => { AUTH.current = { user: AUTH.user, token, isLoading: false }; };
const signOut = () => { AUTH.current = { user: null, token: null, isLoading: false }; };
const rerender = (view: ReturnType<typeof renderProvider>) => view.rerender(<WebSocketProvider><RecordStatus /></WebSocketProvider>);

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  seen = [];
  isConnected = null;
  provided = null;
  AUTH.current = { user: AUTH.user, token: 'token-1', isLoading: false };
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('the first handshake reads as connecting, never as a lost connection', () => {
  renderProvider();
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(lastStatus(), 'connecting');
  assert.equal(isConnected, false);

  act(() => socket(0).serverOpens());
  assert.equal(lastStatus(), 'connected');
  assert.equal(isConnected, true);
  assert.ok(!seen.includes('disconnected'), `statuses seen: ${seen.join(', ')}`);
});

test('a dropped socket reads as disconnected through every failed retry, until one opens', () => {
  renderProvider();
  act(() => socket(0).serverOpens());

  act(() => socket(0).serverDrops());
  assert.equal(lastStatus(), 'disconnected');
  assert.equal(isConnected, false);

  // The retry is still handshaking: the connection is not back yet.
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(lastStatus(), 'disconnected');

  // The server is still unreachable.
  act(() => socket(1).serverDrops());
  assert.equal(lastStatus(), 'disconnected');

  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 3);
  act(() => socket(2).serverOpens());
  assert.equal(lastStatus(), 'connected');
  assert.equal(isConnected, true);
});

test('a first attempt that fails reads as disconnected', () => {
  renderProvider();
  act(() => socket(0).serverDrops());
  assert.equal(lastStatus(), 'disconnected');

  act(() => { vi.advanceTimersByTime(3000); });
  act(() => socket(1).serverOpens());
  assert.equal(lastStatus(), 'connected');
});

test('a token refresh keeps the open socket; the next reconnect uses the refreshed token', () => {
  const view = renderProvider();
  act(() => socket(0).serverOpens());

  AUTH.current = { ...AUTH.current, token: 'token-2' };
  rerender(view);

  assert.equal(FakeWebSocket.instances.length, 1, 'no new socket for a refreshed token');
  assert.equal(socket(0).readyState, FakeWebSocket.OPEN, 'the open socket stays open');
  assert.equal(lastStatus(), 'connected');
  assert.ok(!seen.includes('disconnected'), `statuses seen: ${seen.join(', ')}`);

  act(() => send({ type: 'chat.send', content: 'hi' }));
  assert.deepEqual(sentTypes(0), ['chat.send'], 'a send right after the refresh goes out at once');

  act(() => socket(0).serverDrops());
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.match(socket(1).url, /token=token-2/, 'the reconnect authenticates with the refreshed token');
});

test('token refreshes during the first handshake do not restart it', () => {
  const view = renderProvider();
  // The first burst of requests after opening the app, each answered with its
  // own refreshed token while the socket is still handshaking.
  for (const token of ['token-2', 'token-3', 'token-4']) {
    AUTH.current = { ...AUTH.current, token };
    rerender(view);
  }
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(socket(0).readyState, FakeWebSocket.CONNECTING);

  act(() => socket(0).serverOpens());
  assert.equal(lastStatus(), 'connected');
});

test('a message sent during the first handshake goes out once the socket opens', () => {
  renderProvider();
  act(() => send({ type: 'chat.send', content: 'first' }));
  assert.deepEqual(socket(0).sent, [], 'nothing reaches a socket that is not open');

  act(() => socket(0).serverOpens());
  assert.deepEqual(socket(0).sent.map((frame) => JSON.parse(frame)), [{ type: 'chat.send', content: 'first' }]);

  act(() => send({ type: 'chat.abort' }));
  assert.deepEqual(sentTypes(0), ['chat.send', 'chat.abort'], 'later sends follow in order, once each');
});

test('messages sent during an outage go out in order before the reconnect signal', () => {
  renderProvider();
  act(() => socket(0).serverOpens());
  act(() => socket(0).serverDrops());

  act(() => send({ type: 'chat.send', content: 'one' }));
  act(() => send({ type: 'chat.permission-response', allow: true }));

  // The reconnect listeners re-subscribe; by then the queued frames are out.
  const sentAtSignal: string[][] = [];
  const unsubscribe = (provided as NonNullable<typeof provided>).subscribe((event) => {
    if (event.kind === 'websocket_reconnected') {
      sentAtSignal.push(sentTypes(FakeWebSocket.instances.length - 1));
    }
  });

  // A failed retry keeps them queued for the next one.
  act(() => { vi.advanceTimersByTime(3000); });
  act(() => socket(1).serverDrops());
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 3);
  act(() => socket(2).serverOpens());
  unsubscribe();

  assert.deepEqual(sentTypes(2), ['chat.send', 'chat.permission-response']);
  assert.deepEqual(sentAtSignal, [['chat.send', 'chat.permission-response']]);
  assert.deepEqual(socket(1).sent, [], 'the failed retry never sent anything');
});

test('signing out discards queued messages, and nothing queues while signed out', () => {
  const view = renderProvider();
  act(() => send({ type: 'chat.send', content: 'from the first sign-in' }));

  signOut();
  rerender(view);
  act(() => send({ type: 'chat.send', content: 'while signed out' }));

  signIn('token-2');
  rerender(view);
  assert.equal(FakeWebSocket.instances.length, 2);
  act(() => socket(1).serverOpens());
  assert.deepEqual(socket(1).sent, [], 'no frame from an earlier sign-in or from signed-out time');
  assert.deepEqual(socket(0).sent, []);
});

test('signing out while the socket is down does not carry the drop into the next sign-in', () => {
  const view = renderProvider();
  act(() => socket(0).serverOpens());
  act(() => socket(0).serverDrops());
  assert.equal(lastStatus(), 'disconnected');

  // The session expires (or the user signs out) during the outage.
  AUTH.current = { user: null, token: null, isLoading: false };
  view.rerender(<WebSocketProvider><RecordStatus /></WebSocketProvider>);
  assert.equal(lastStatus(), 'connecting', 'no connection is lost while nobody is signed in');
  act(() => { vi.advanceTimersByTime(3000); });
  assert.equal(FakeWebSocket.instances.length, 1, 'no reconnect while signed out');

  // Signing in again starts a fresh handshake, which must not read as lost.
  seen = [];
  AUTH.current = { user: AUTH.user, token: 'token-2', isLoading: false };
  view.rerender(<WebSocketProvider><RecordStatus /></WebSocketProvider>);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.ok(!seen.includes('disconnected'), `statuses seen after sign-in: ${seen.join(', ')}`);
  assert.equal(lastStatus(), 'connecting');

  act(() => socket(1).serverOpens());
  assert.equal(lastStatus(), 'connected');
});

test('signing out while connected stops reporting a live connection', () => {
  const view = renderProvider();
  act(() => socket(0).serverOpens());
  assert.equal(isConnected, true);

  AUTH.current = { user: null, token: null, isLoading: false };
  view.rerender(<WebSocketProvider><RecordStatus /></WebSocketProvider>);
  assert.equal(socket(0).readyState, FakeWebSocket.CLOSED, 'the socket was closed on sign-out');
  assert.equal(lastStatus(), 'connecting');
  assert.equal(isConnected, false, 'isConnected no longer reports the closed socket as live');
});

test('reconnect replays only unconfirmed chat sends with stable delivery identifiers', () => {
  renderProvider();
  act(() => socket(0).serverOpens());
  act(() => send({type:'chat.send', sessionId:'session-a', content:'hello'}));
  const frame = socket(0).sent[0];
  const {deliveryId} = JSON.parse(frame);
  assert.ok(deliveryId);
  act(() => socket(0).serverDrops());
  act(() => { vi.advanceTimersByTime(3000); });
  act(() => socket(1).serverOpens());
  assert.deepEqual(socket(1).sent,[frame]);
  act(() => socket(1).onmessage?.({data:JSON.stringify({kind:'chat.received',deliveryId})}));
  act(() => socket(1).serverDrops());
  act(() => { vi.advanceTimersByTime(3000); });
  act(() => socket(2).serverOpens());
  assert.deepEqual(socket(2).sent,[]);
});

test('a long background stay replaces a falsely open socket once and preserves pending sends', () => {
  renderProvider();
  act(() => socket(0).serverOpens());
  const lateClose = socket(0).onclose;
  const lateOpen = socket(0).onopen;
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60000);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
    send({ type: 'chat.send', sessionId: 's', content: 'hello' });
  });
  assert.equal(socket(0).readyState, FakeWebSocket.CLOSED);
  assert.equal(FakeWebSocket.instances.length, 2);
  act(() => { lateClose?.(); lateOpen?.(); socket(1).serverOpens(); });
  assert.equal(lastStatus(), 'connected');
  assert.deepEqual(sentTypes(1), ['chat.send']);
  assert.deepEqual(sentTypes(0), []);
  hidden.mockRestore();
});

test('a socket whose line died without a close is replaced, and listeners are told to catch up', () => {
  renderProvider();
  act(() => socket(0).serverOpens());
  const kinds: string[] = [];
  (provided as NonNullable<typeof provided>).subscribe((event) => { kinds.push(String(event.kind)); });

  act(() => { vi.advanceTimersByTime(60_000); });
  assert.ok(socket(0).pings >= 3, 'a quiet line is asked for a sign of life');
  assert.equal(FakeWebSocket.instances.length, 1, 'an answering server keeps its socket');
  assert.deepEqual(kinds, [], 'the answers are not chat events');

  socket(0).lineWorks = false;
  act(() => { vi.advanceTimersByTime(30_000); });
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(lastStatus(), 'disconnected');
  act(() => socket(1).serverOpens());
  assert.equal(lastStatus(), 'connected');
  assert.deepEqual(kinds, ['websocket_reconnected']);
});

test('a line that delivers events is not asked for a sign of life, nor is one of a hidden page', () => {
  renderProvider();
  act(() => socket(0).serverOpens());
  for (let i = 0; i < 12; i++) {
    act(() => {
      vi.advanceTimersByTime(5000);
      socket(0).onmessage?.({ data: JSON.stringify({ kind: 'status' }) });
    });
  }
  assert.equal(socket(0).pings, 0);

  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  act(() => { vi.advanceTimersByTime(120_000); });
  assert.equal(socket(0).pings, 0);
  assert.equal(FakeWebSocket.instances.length, 1);
  hidden.mockRestore();
});

test('missing receipts force replay with the same id even when close never fires', () => {
  renderProvider();
  act(() => socket(0).serverOpens());
  socket(0).close = vi.fn();
  act(() => send({ type: 'chat.send', sessionId: 's', content: 'hello' }));
  act(() => vi.advanceTimersByTime(10000));
  act(() => socket(1).serverOpens());
  assert.deepEqual(socket(1).sent, socket(0).sent);
  const { deliveryId } = JSON.parse(socket(1).sent[0]);
  act(() => socket(1).onmessage?.({ data: JSON.stringify({ kind: 'chat.received', deliveryId }) }));
  act(() => vi.advanceTimersByTime(30000));
  assert.equal(FakeWebSocket.instances.length, 2);
});

test('online bypasses backoff and cancels abandoned retries, including a stalled handshake', () => {
  const view = renderProvider();
  act(() => { vi.advanceTimersByTime(12000); });
  assert.equal(lastStatus(), 'disconnected');
  act(() => { window.dispatchEvent(new Event('online')); socket(1).serverOpens(); });
  act(() => { vi.advanceTimersByTime(30000); });
  assert.equal(FakeWebSocket.instances.length, 2);
  act(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  assert.equal(FakeWebSocket.instances.length, 3);
  view.unmount();
  act(() => { window.dispatchEvent(new Event('online')); vi.advanceTimersByTime(60000); });
  assert.equal(FakeWebSocket.instances.length, 3);
});
