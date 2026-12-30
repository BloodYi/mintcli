import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  abortChatRun,
  handleChatConnection,
  queueOrRunDetachedChatTurn,
  runDetachedChatTurn,
} from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { AnyRecord, ProviderRuntimeWriter } from '@/shared/types.js';

type GatewayOptions = {
  deliveryId?: string;
  firstSendAutoContinue?: unknown;
  supportLiveInject?: boolean;
  cleanupDelayMs?: number;
  /** Keeps a completed run's process open, as Claude does for background work, until it is released. */
  holdAfterComplete?: boolean;
  /** Makes every turn fail before it says anything, as a missing account or a stopped bridge does. */
  failWith?: string;
  /** How long an engine needs to start; it cannot be stopped before. */
  startupMs?: number;
  /** Race the runtime's settlement against the stop acknowledgement. */
  settleDuringAbort?: 'complete' | 'silent';
};

async function withGateway(
  options: GatewayOptions,
  check: (context: {
    send: (type: string, content?: string) => Promise<void>;
    calls: string[];
    injected: string[];
    aborts: number[];
    frames: AnyRecord[];
    finishes: Array<() => void>;
    startDetached: (content: string, returnOnAdmission?: boolean) => Promise<unknown>;
    queueDetached: (content: string) => Promise<{ started: boolean; queued: boolean; error: string | null }>;
    abort: () => Promise<boolean | null>;
  }) => Promise<void>,
) {
  const oldPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'send-now-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  const socket = new EventEmitter();
  const frames: AnyRecord[] = [];
  Object.assign(socket, { readyState: 1, send: (value: string) => frames.push(JSON.parse(value)) });
  const calls: string[] = [];
  const injected: string[] = [];
  const aborts: number[] = [];
  const finishes: Array<() => void> = [];
  let stop: (() => void) | undefined;
  let holding = options.holdAfterComplete === true;
  let releaseHeld: (() => void) | undefined;
  const cleanupDelayMs = options.cleanupDelayMs ?? 20;
  try {
    sessionsDb.createAppSession('s1', 'claude', directory);
    const dependencies = {
      runtime: {
        hasRuntime: () => true,
        run: async (_provider: string, content: string, _options: AnyRecord, writer: ProviderRuntimeWriter) => {
          calls.push(content);
          if (options.failWith) throw new Error(options.failWith);
          if (options.startupMs) await delay(options.startupMs);
          const index = calls.length;
          await new Promise<void>((resolve) => {
            stop = () => {
              if (options.settleDuringAbort === 'complete') {
                writer.send({ kind: 'complete', provider: 'claude', sessionId: 's1', exitCode: 0, success: true });
              }
              setTimeout(() => {
                calls.push(`aborted-close-${index}`);
                resolve();
              }, cleanupDelayMs);
            };
            finishes.push(() => {
              writer.send({ kind: 'complete', provider: 'claude', sessionId: 's1', exitCode: 0 });
              // Cleanup can finish after `complete` has already been emitted.
              const close = () => setTimeout(() => {
                calls.push(`closed-${index}`);
                resolve();
              }, cleanupDelayMs);
              if (holding) releaseHeld = close;
              else close();
            });
          });
        },
        injectMessage: options.supportLiveInject
          ? async (_provider: string, _sessionId: string, content: string) => {
              injected.push(content);
              return true;
            }
          : async () => false,
        abort: async () => {
          if (options.startupMs && !stop) return false;
          aborts.push(Date.now());
          stop?.();
          if (options.settleDuringAbort) await delay(50);
          return true;
        },
        hasBackgroundWork: () => Boolean(releaseHeld),
        releaseHeldSession: () => {
          const release = releaseHeld;
          releaseHeld = undefined;
          release?.();
          return Boolean(release);
        },
      } as never,
    };
    handleChatConnection(socket as never, { user: { id: 1 } } as never, dependencies);
    const startDetached = (content: string, returnOnAdmission?: boolean) =>
      runDetachedChatTurn({ sessionId: 's1', userId: 1, content, returnOnAdmission }, dependencies);
    const queueDetached = (content: string) => queueOrRunDetachedChatTurn({ sessionId: 's1', userId: 1, content }, dependencies);
    const abort = () => abortChatRun('s1', dependencies);
    const send = async (type: string, content?: string) => {
      const listener = socket.listeners('message')[0] as (raw: string) => Promise<void>;
      await listener(JSON.stringify(
        content === undefined ? { type, sessionId: 's1' } : {
          type, sessionId: 's1', content, deliveryId: options.deliveryId, enableQuotaAutoContinue: options.firstSendAutoContinue,
        },
      ));
    };
    await check({ send, calls, injected, aborts, frames, finishes, startDetached, queueDetached, abort });
  } finally {
    holding = false;
    releaseHeld?.();
    finishes.forEach((finish) => finish());
    await delay(50);
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (oldPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = oldPath;
    await rm(directory, { recursive: true, force: true });
  }
}

async function until(predicate: () => boolean) {
  for (let count = 0; count < 100 && !predicate(); count++) await delay(10);
  assert.ok(predicate());
}

test('only a boolean opt-in on a new chat reaches the first turn hook before the provider runs', async () => {
  const previous = chatRunRegistry.getTurnHooks();
  try {
    for (const optIn of [true, false, 'true', undefined]) {
      await withGateway({ firstSendAutoContinue: optIn }, async ({ send, calls }) => {
        const starts: boolean[] = [];
        chatRunRegistry.setTurnHooks({
          onTurnStart: input => { starts.push(input.enableQuotaAutoContinue === true && calls.length === 0); },
        });
        await send('chat.send', 'first');
        await until(() => calls.length === 1);
        assert.deepEqual(starts, [optIn === true]);
      });
    }
  } finally {
    chatRunRegistry.setTurnHooks(previous);
  }
});

test('quota recovery returns after admission and never interrupts a busy turn', async () => {
  await withGateway({}, async ({ startDetached, calls, aborts }) => {
    let result: unknown;
    void startDetached('resume', true).then(value => { result = value; });
    await until(() => calls.length === 1);
    assert.deepEqual(result, { started: true, error: null });
    assert.equal(chatRunRegistry.isProcessing('s1'), true);
    assert.deepEqual(await startDetached('duplicate', true), {
      started: false, error: 'A run was already in progress for this session.',
    });
    assert.deepEqual(calls, ['resume']);
    assert.deepEqual(aborts, []);
  });
});

test('chat.send injects live into an active run without aborting or interrupting it', async () => {
  await withGateway({ supportLiveInject: true }, async ({ send, calls, injected, aborts, frames }) => {
    void send('chat.send', 'original task');
    await until(() => calls.length === 1);

    await send('chat.send', 'new constraint');
    await send('chat.send-now', 'second constraint');

    assert.deepEqual(calls, ['original task']);
    assert.deepEqual(injected, ['new constraint', 'second constraint']);
    assert.equal(aborts.length, 0);
    assert.equal(frames.filter((frame) => frame.kind === 'complete' && frame.aborted).length, 0);
    assert.equal(chatRunRegistry.isProcessing('s1'), true);
  });
});

test('turn-based providers queue follow-ups without aborting and run them in order after settlement', async () => {
  await withGateway({ supportLiveInject: false, cleanupDelayMs: 25 }, async ({ send, calls, aborts, frames, finishes }) => {
    void send('chat.send', 'turn A');
    await until(() => calls.length === 1);

    await Promise.all([send('chat.send', 'follow-up B'), send('chat.send', 'follow-up C')]);

    // Turn A must keep running untouched until it finishes on its own.
    assert.deepEqual(calls, ['turn A']);
    assert.equal(aborts.length, 0);
    assert.equal(frames.filter((frame) => frame.kind === 'complete' && frame.aborted).length, 0);

    // Finish turn A: follow-up B should start only after turn A's cleanup closes.
    finishes[0]();
    await until(() => calls.length === 3);
    assert.deepEqual(calls, ['turn A', 'closed-1', 'follow-up B']);
    assert.equal(chatRunRegistry.isProcessing('s1'), true);
    assert.ok(frames.some((frame) => frame.kind === 'status' && frame.sessionId === 's1'));

    // Finish follow-up B: follow-up C runs next after B closes.
    finishes[1]();
    await until(() => calls.length === 5);
    assert.deepEqual(calls, ['turn A', 'closed-1', 'follow-up B', 'closed-3', 'follow-up C']);
    assert.equal(aborts.length, 0);
    // Intermediate completes while follow-ups remain queued are tagged `continuing: true`
    // so clients keep thinking uninterrupted without flashing idle.
    const completeFrames = frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completeFrames.length, 2);
    assert.equal(completeFrames[0].continuing, true);
    assert.equal(completeFrames[1].continuing, true);
    finishes[2]();
    await until(() => frames.filter((frame) => frame.kind === 'complete').length === 3);
    assert.equal(frames.filter((frame) => frame.kind === 'complete')[2].continuing, undefined);
  });
});

test('a follow-up arriving between complete and process cleanup waits for cleanup before starting', async () => {
  await withGateway({ supportLiveInject: false, cleanupDelayMs: 40 }, async ({ send, calls, finishes }) => {
    void send('chat.send', 'turn A');
    await until(() => calls.length === 1);
    await send('chat.send', 'follow-up B');

    // Emit `complete` for turn A, then immediately send follow-up C before A's 40ms cleanup resolves.
    finishes[0]();
    await send('chat.send', 'follow-up C');

    await until(() => calls.length === 3);
    assert.deepEqual(calls, ['turn A', 'closed-1', 'follow-up B']);

    finishes[1]();
    await until(() => calls.length === 5);
    assert.deepEqual(calls, ['turn A', 'closed-1', 'follow-up B', 'closed-3', 'follow-up C']);
  });
});

test('chat.abort cancels the active run and drops any queued follow-ups', async () => {
  await withGateway({ supportLiveInject: false }, async ({ send, calls, aborts, frames }) => {
    void send('chat.send', 'turn A');
    await until(() => calls.length === 1);
    await send('chat.send', 'follow-up B');

    await send('chat.abort');
    await delay(50);

    assert.equal(aborts.length, 1);
    assert.deepEqual(calls, ['turn A', 'aborted-close-1']);
    assert.equal(frames.filter((frame) => frame.kind === 'complete' && frame.aborted).length, 1);
    assert.equal(chatRunRegistry.isProcessing('s1'), false);
  });
});

for (const settleDuringAbort of ['complete', 'silent'] as const) {
  test(`a runtime settling during stop (${settleDuringAbort}) emits one aborted completion`, async () => {
    await withGateway({ settleDuringAbort, cleanupDelayMs: 0 }, async ({ send, calls, frames }) => {
      void send('chat.send', 'turn A');
      await until(() => calls.length === 1);
      await send('chat.abort');
      await until(() => calls.includes('aborted-close-1'));
      const terminal = frames.filter(frame => frame.kind === 'complete');
      assert.equal(terminal.length, 1);
      assert.equal(terminal[0]?.aborted, true);
      assert.equal(terminal[0]?.success, false);
    });
  });
}

test('empty follow-up while running leaves the current run untouched', async () => {
  await withGateway({ supportLiveInject: true }, async ({ send, calls, injected, frames }) => {
    void send('chat.send', 'A');
    await until(() => calls.length === 1);
    await send('chat.send', '   ');
    assert.deepEqual(calls, ['A']);
    assert.deepEqual(injected, []);
    assert.equal(frames.at(-1)?.code, 'CONTENT_REQUIRED');
    assert.equal(chatRunRegistry.isProcessing('s1'), true);
  });
});

test('legacy chat.send-now also starts a turn normally when idle', async () => {
  await withGateway({ supportLiveInject: true }, async ({ send, calls }) => {
    await send('chat.send-now', 'hello');
    await until(() => calls.length === 1);
    assert.deepEqual(calls, ['hello']);
  });
});

test('replayed chat messages acknowledge each delivery but start one turn', async () => {
  await withGateway({deliveryId:'example-replay-123',supportLiveInject:true}, async ({send, calls, injected, frames}) => {
    void send('chat.send','once');
    await until(() => calls.length === 1);
    await send('chat.send','once');
    assert.equal(frames.filter(frame => frame.kind === 'chat.received').length,2);
    assert.deepEqual(injected,[]);
    assert.deepEqual(calls,['once']);
  });
});

test('a message sent while the last turn is held open for background work starts the next turn', async () => {
  await withGateway({ holdAfterComplete: true }, async ({ send, calls, frames, finishes }) => {
    void send('chat.send', 'start a watcher');
    await until(() => calls.length === 1);
    finishes[0]();
    assert.equal(chatRunRegistry.isProcessing('s1'), false);

    // Nothing but the next turn lets the held process go, so waiting for it to
    // close on its own would refuse every message until the work ends.
    void send('chat.send', 'next question');
    await until(() => calls.length === 3);

    assert.deepEqual(calls, ['start a watcher', 'closed-1', 'next question']);
    assert.equal(frames.some((frame) => frame.kind === 'protocol_error'), false);
  });
});

test('queued follow-ups move to a run that took the session over before they were sent', async () => {
  await withGateway({ cleanupDelayMs: 60 }, async ({ send, calls, finishes, startDetached }) => {
    void send('chat.send', 'turn A');
    await until(() => calls.length === 1);
    await send('chat.send', 'follow-up B');

    // A timer fires between turn A's `complete` and its process closing.
    finishes[0]();
    void startDetached('scheduled');
    await until(() => calls.includes('scheduled') && calls.includes('closed-1'));
    assert.equal(calls.includes('follow-up B'), false);

    finishes[1]();
    await until(() => calls.includes('follow-up B'));
  });
});

test('stopping a run from the server ends it as the Stop button does', async () => {
  await withGateway({}, async ({ send, abort, calls, aborts, frames }) => {
    assert.equal(await abort(), null);

    void send('chat.send', 'turn A');
    await until(() => calls.length === 1);
    await send('chat.send', 'follow-up B');
    assert.equal(await abort(), true);
    await delay(50);

    assert.equal(aborts.length, 1);
    assert.deepEqual(calls, ['turn A', 'aborted-close-1']);
    assert.equal(frames.filter((frame) => frame.kind === 'complete' && frame.aborted).length, 1);
  });
});

test('a turn stopped while its engine is starting is stopped as soon as it runs', async () => {
  await withGateway({ startupMs: 250 }, async ({ send, calls, aborts, frames, abort }) => {
    void send('chat.send', 'typo');
    await until(() => calls.length === 1);

    assert.equal(await abort(), false);
    assert.equal(frames.filter((frame) => frame.kind === 'complete' && frame.aborted).length, 1);
    await until(() => calls.includes('aborted-close-1'));
    assert.equal(aborts.length, 1);

    await send('chat.send', 'corrected');
    await until(() => calls.at(-1) === 'corrected');
    assert.equal(frames.some((frame) => frame.kind === 'protocol_error'), false);
  });
});

test('a turn stopped during its preparations never reaches the engine', async () => {
  await withGateway({}, async ({ send, calls, abort }) => {
    const hooks = chatRunRegistry.getTurnHooks();
    let finishPreparing!: () => void;
    let isPreparing = false;
    const ended: unknown[] = [];
    chatRunRegistry.setTurnHooks({
      onTurnStart: () => new Promise<void>((resolve) => { isPreparing = true; finishPreparing = resolve; }),
      onTurnEnd: ({ aborted }) => { ended.push(aborted); },
    });
    try {
      void send('chat.send', 'typo');
      await until(() => isPreparing);
      await abort();
      finishPreparing();
      await until(() => ended.length === 1);

      assert.deepEqual(ended, [true]);
      assert.deepEqual(calls, []);
    } finally {
      chatRunRegistry.setTurnHooks(hooks);
    }
  });
});

test('a turn that fails before it replies says why in the chat', async () => {
  await withGateway({ failWith: 'No account is selected.' }, async ({ send, frames }) => {
    await send('chat.send', 'hello');
    await until(() => frames.some((frame) => frame.kind === 'complete'));

    const live = frames.filter((frame) => typeof frame.seq === 'number');
    assert.deepEqual(live.map((frame) => frame.kind), ['error', 'complete']);
    assert.equal(live[0].content, 'No account is selected.');
    assert.equal(live[1].exitCode, 1);
  });
});

test('queueOrRunDetachedChatTurn injects live into an active run when supported without aborting it', async () => {
  await withGateway({ supportLiveInject: true }, async ({ send, calls, injected, aborts, queueDetached }) => {
    void send('chat.send', 'primary task');
    await until(() => calls.length === 1);

    const outcome = await queueDetached('subagent finished with finding X');
    assert.deepEqual(outcome, { started: false, queued: true, error: null });
    assert.deepEqual(calls, ['primary task']);
    assert.deepEqual(injected, ['subagent finished with finding X']);
    assert.equal(aborts.length, 0);
  });
});

test('live injected messages are mirrored to sibling open tabs watching the session', async () => {
  await withGateway({ supportLiveInject: true }, async ({ send, calls, injected }) => {
    const siblingFrames: AnyRecord[] = [];
    const siblingSocket = { readyState: 1, send: (raw: string) => siblingFrames.push(JSON.parse(raw)) };
    chatRunRegistry.setShownSessions(siblingSocket as never, ['s1']);

    void send('chat.send', 'primary task');
    await until(() => calls.length === 1);

    await send('chat.send', 'steer live now');
    assert.deepEqual(injected, ['steer live now']);
    assert.ok(siblingFrames.some((frame) => frame.kind === 'text' && frame.role === 'user' && frame.content === 'steer live now'));
  });
});
