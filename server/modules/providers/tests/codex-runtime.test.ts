import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import type {
  CodexAppServerExitInfo,
  CodexAppServerNotification,
  CodexAppServerSession,
  CodexAppServerSessionOptions,
  ProviderRuntimeContext,
} from '@/shared/types.js';

type FakeSessionCall = { method: string; params: unknown };

function createFakeAppServerSession(
  onCall: (
    method: string,
    params: unknown,
    controls: {
      emit: (method: string, params?: unknown) => void;
      exit: (info?: Partial<CodexAppServerExitInfo>) => void;
    },
  ) => Promise<unknown> | unknown,
) {
  const calls: FakeSessionCall[] = [];
  const notifHandlers = new Set<(notification: CodexAppServerNotification) => void>();
  const exitHandlers = new Set<(info: CodexAppServerExitInfo) => void>();
  let closed = false;

  const controls = {
    emit(method: string, params?: unknown) {
      for (const handler of Array.from(notifHandlers)) {
        handler({ method, params });
      }
    },
    exit(info: Partial<CodexAppServerExitInfo> = {}) {
      closed = true;
      for (const handler of Array.from(exitHandlers)) {
        handler({ code: info.code ?? 1, signal: info.signal ?? null, stderr: info.stderr ?? '', error: info.error });
      }
    },
  };

  const session: CodexAppServerSession = {
    async call(method, params) {
      calls.push({ method, params });
      return await onCall(method, params, controls);
    },
    onNotification(handler) {
      notifHandlers.add(handler);
      return () => notifHandlers.delete(handler);
    },
    onExit(handler) {
      exitHandlers.add(handler);
      return () => exitHandlers.delete(handler);
    },
    close() {
      closed = true;
    },
    getStderr: () => '',
    isClosed: () => closed,
  };

  return { session, calls, ...controls };
}

const runtimeContext = (threadId: string | null): ProviderRuntimeContext => ({
  resolveProviderSessionId: () => threadId,
  resolveResumeModel: async () => 'test-model',
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
  normalizeMessage: () => [],
  isProviderInstalled: async () => true,
});

for (const [action, saved, originator] of [
  ['start', null, 'mintcli'],
  ['resume', 'openai', 'codex_exec'],
  ['resume', 'openai', 'mintcli'],
  ['resume', 'project_monitor', 'mintcli'],
  ['resume', 'workspace_monitor', 'codex_sdk_ts'],
  ['resume', 'corporate', 'codex_cli_rs'],
  ['resume', 'external_monitor', 'codex_cli_rs'],
  ['resume', 'configured_monitor', 'mintcli'],
] as const) {
  test(`Codex ${action} keeps ${saved ?? 'the native provider'} for ${originator} without changing a thread's provider`, async t => {
    const threadId = 'original-thread';
    const messages: any[] = [];
    let openOptions: CodexAppServerSessionOptions | undefined;
    const fake = createFakeAppServerSession((method, params, controls) => {
      if (method === 'thread/read') {
        assert.deepEqual(params, { threadId, includeTurns: false });
        return { thread: { id: threadId, originator, modelProvider: saved } };
      }
      if (method === 'config/read') {
        return { config: { model_providers: { configured_monitor: { name: 'User configured' } } } };
      }
      if (method === 'thread/start' || method === 'thread/resume') {
        const input = params as Record<string, unknown>;
        if (input.modelProvider && input.modelProvider !== saved) {
          throw new Error("Cannot change this thread's model provider on resume.");
        }
        return { thread: { id: threadId, modelProvider: saved ?? 'openai' } };
      }
      if (method === 'turn/start') {
        controls.emit('turn/completed', { threadId, turn: { id: 'one', status: 'completed' } });
        return { turn: { id: 'one' } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });
    t.mock.method(codexAppServer, 'openSession', async (options: CodexAppServerSessionOptions) => {
      openOptions = options;
      return fake.session;
    });

    await codexRuntime.run('one prompt', {
      sessionId: 'app-thread', cwd: process.cwd(), fastMode: true, extraMcpServers: { tools: { command: 'tools' } },
    }, { isWebSocketWriter: true, send: row => messages.push(row) }, runtimeContext(saved ? threadId : null));

    assert.deepEqual(messages.filter(m => m.kind === 'error'), []);
    assert.deepEqual(fake.calls.map(c => c.method).filter(method => method !== 'config/read'), saved
      ? ['thread/read', 'thread/resume', 'turn/start']
      : ['thread/start', 'turn/start']);
    assert.equal(fake.session.isClosed(), true);
    assert.equal(messages.filter(m => m.kind === 'complete' && m.exitCode === 0).length, 1);
    const launch = openOptions!.config!;
    assert.match(String(launch.openai_base_url), /^http:\/\/127\.0\.0\.1:\d+\//);
    assert.equal(launch.model_providers, undefined);
    assert.equal(launch.model_provider, undefined);
    assert.equal(launch.service_tier, 'fast');
    assert.deepEqual(launch.mcp_servers, { tools: { command: 'tools' } });

    const args = fake.calls.find(c => c.method === 'thread/' + action)!.params as Record<string, any>;
    assert.equal(Object.hasOwn(args, 'modelProvider'), false);
    assert.equal(args.threadId, saved ? threadId : undefined);
    assert.equal((fake.calls.at(-1)!.params as { threadId: string }).threadId, threadId);
    if (!saved) {
      assert.equal(args.config, undefined);
    } else {
      assert.equal(args.config.model_provider, saved);
      if (saved === 'openai' || originator === 'codex_cli_rs' || saved === 'configured_monitor') {
        assert.equal(args.config.model_providers, undefined);
      } else {
        assert.deepEqual(Object.keys(args.config.model_providers), [saved]);
        const route = args.config.model_providers[saved];
        assert.equal(route.base_url, launch.openai_base_url);
        assert.equal(route.requires_openai_auth, true);
        assert.equal(route.supports_websockets, false);
        assert.equal(route.env_key, undefined);
      }
    }
  });
}

test('Codex never replaces a failed resume with a fresh conversation or sends the prompt twice', async t => {
  for (const failAt of ['thread/read', 'thread/resume']) {
    const fake = createFakeAppServerSession((method) => {
      if (method === failAt) throw new Error('test provider unavailable');
      if (method === 'thread/read') return { thread: { id: 'original', modelProvider: 'openai' } };
      throw new Error('Unexpected follow-up RPC');
    });
    const open = t.mock.method(codexAppServer, 'openSession', async () => fake.session);
    const messages: any[] = [];
    await codexRuntime.run('preserve me', { sessionId: 'stable-app-id', cwd: process.cwd() },
      { isWebSocketWriter: true, send: row => messages.push(row) }, runtimeContext('original'));
    assert.equal(open.mock.callCount(), 1);
    open.mock.restore();
    assert.deepEqual(fake.calls.map(c => c.method), failAt === 'thread/read'
      ? ['thread/read'] : ['thread/read', 'thread/resume']);
    assert.equal(fake.session.isClosed(), true);
    assert.deepEqual(messages.filter(m => m.kind === 'error').map(m => m.content), ['test provider unavailable']);
    assert.deepEqual(messages.filter(m => m.kind === 'complete').map(m => m.exitCode), [1]);
    assert.ok(!messages.some(m => m.kind === 'session_created'));
  }
});

for (const accepted of [false, true]) {
  test(`Codex ${accepted ? 'persists an accepted' : 'does not persist a rejected'} first-turn thread id`, async (t) => {
    const messages: any[] = [];
    const ids: string[] = [];
    const fake = createFakeAppServerSession((method, _params, controls) => {
      if (method === 'thread/start') {
        return { thread: { id: 'allocated-id' } };
      }
      if (method === 'turn/start') {
        if (!accepted) {
          throw new Error('Input exceeds the maximum length of 1048576 characters');
        }
        queueMicrotask(() => {
          controls.emit('item/completed', {
            threadId: 'allocated-id',
            turnId: 'turn-1',
            item: { id: 'reply', type: 'agentMessage', text: 'ok' },
          });
          controls.emit('turn/completed', {
            threadId: 'allocated-id',
            turn: { id: 'turn-1', status: 'completed' },
          });
        });
        return { turn: { id: 'turn-1', status: 'inProgress' } };
      }
      return {};
    });

    t.mock.method(codexAppServer, 'openSession', async () => fake.session);
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'test-model',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
    };

    await codexRuntime.run('hello', { cwd: process.cwd() }, {
      isWebSocketWriter: true,
      send: (value) => messages.push(value),
      setSessionId: (id) => ids.push(id),
    }, context);

    assert.deepEqual(ids, accepted ? ['allocated-id'] : []);
    assert.equal(messages.filter((value) => value.kind === 'session_created').length, accepted ? 1 : 0);
    assert.ok(messages.some((value) => value.kind === 'complete' && value.exitCode === (accepted ? 0 : 1)));
  });
}

for (const resumed of [false, true]) {
  for (const permissionMode of [undefined, 'default', 'unknown', 'acceptEdits', 'bypassPermissions']) {
    test(`Codex ${resumed ? 'resumes' : 'starts'} with supported permissions (${permissionMode ?? 'omitted'})`, async (t) => {
      let capturedThreadParams: Record<string, unknown> | undefined;
      let capturedTurnParams: Record<string, unknown> | undefined;
      const messages: unknown[] = [];

      const fake = createFakeAppServerSession((method, params, controls) => {
        if (method === 'thread/read') return { thread: { id: 'native-thread', modelProvider: 'openai' } };
        if (method === 'thread/start' || method === 'thread/resume') {
          capturedThreadParams = params as Record<string, unknown>;
          return { thread: { id: 'native-thread' } };
        }
        if (method === 'turn/start') {
          capturedTurnParams = params as Record<string, unknown>;
          queueMicrotask(() => {
            controls.emit('turn/completed', {
              threadId: 'native-thread',
              turn: { id: 'turn-1', status: 'completed' },
            });
          });
          return { turn: { id: 'turn-1', status: 'inProgress' } };
        }
        return {};
      });

      t.mock.method(codexAppServer, 'openSession', async () => fake.session);
      const context: ProviderRuntimeContext = {
        resolveProviderSessionId: () => (resumed ? 'native-thread' : null),
        resolveResumeModel: async () => 'test-model',
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      };

      await codexRuntime.run('hey there', {
        sessionId: resumed ? 'app-session' : undefined,
        permissionMode,
        cwd: process.cwd(),
      }, { isWebSocketWriter: true, send: (message) => messages.push(message) }, context);

      assert.equal(fake.calls.filter((entry) => entry.method === 'thread/start').length, resumed ? 0 : 1);
      assert.equal(fake.calls.filter((entry) => entry.method === 'thread/resume').length, resumed ? 1 : 0);
      if (resumed) {
        assert.equal(capturedThreadParams?.threadId, 'native-thread');
      }
      assert.deepEqual(capturedTurnParams?.input, [{ type: 'text', text: 'hey there', text_elements: [] }]);
      assert.equal(capturedThreadParams?.sandbox, 'danger-full-access');
      assert.equal(capturedThreadParams?.approvalPolicy, 'never');
      assert.equal(capturedTurnParams?.approvalPolicy, 'never');
      assert.ok(messages.some((message: any) => message.kind === 'complete' && message.exitCode === 0));
      assert.ok(!messages.some((message: any) => message.kind === 'error'));
    });
  }
}

for (const command of ['', '  \n\t']) {
  test(`Codex supplies a prompt for an image-only turn (${JSON.stringify(command)})`, async (t) => {
    let capturedInput: unknown;
    const imagePath = path.join(process.cwd(), 'public', 'favicon.png');

    const fake = createFakeAppServerSession((method, params, controls) => {
      if (method === 'thread/start') {
        return { thread: { id: 'native-thread' } };
      }
      if (method === 'turn/start') {
        capturedInput = (params as Record<string, unknown>).input;
        queueMicrotask(() => {
          controls.emit('turn/completed', {
            threadId: 'native-thread',
            turn: { id: 'turn-1', status: 'completed' },
          });
        });
        return { turn: { id: 'turn-1', status: 'inProgress' } };
      }
      return {};
    });

    t.mock.method(codexAppServer, 'openSession', async () => fake.session);
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'test-model',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
    };

    await codexRuntime.run(command, {
      cwd: process.cwd(),
      images: [{ path: imagePath, mimeType: 'image/png' }],
    }, { isWebSocketWriter: true, send: () => {} }, context);

    assert.deepEqual(capturedInput, [
      { type: 'text', text: 'Please analyze the attached image(s).', text_elements: [] },
      { type: 'localImage', path: imagePath },
    ]);
  });
}

for (const resumed of [false, true]) {
  for (const fastMode of [true, false, undefined]) {
    test(`Codex ${resumed ? 'resume' : 'start'} passes explicit speed and independent effort (${fastMode})`, async (t) => {
      let capturedOpenOptions: CodexAppServerSessionOptions | undefined;
      let capturedTurnParams: Record<string, unknown> | undefined;

      const fake = createFakeAppServerSession((method, params, controls) => {
        if (method === 'thread/read') return { thread: { id: 'native-thread', modelProvider: 'openai' } };
        if (method === 'thread/start' || method === 'thread/resume') {
          return { thread: { id: 'native-thread' } };
        }
        if (method === 'turn/start') {
          capturedTurnParams = params as Record<string, unknown>;
          queueMicrotask(() => {
            controls.emit('turn/completed', {
              threadId: 'native-thread',
              turn: { id: 'turn-1', status: 'completed' },
            });
          });
          return { turn: { id: 'turn-1', status: 'inProgress' } };
        }
        return {};
      });

      t.mock.method(codexAppServer, 'openSession', async (opts?: CodexAppServerSessionOptions) => {
        capturedOpenOptions = opts;
        return fake.session;
      });
      const context: ProviderRuntimeContext = {
        resolveProviderSessionId: () => (resumed ? 'native-thread' : null),
        resolveResumeModel: async () => 'test-model',
        getProviderModels: async () => ({
          OPTIONS: [{ value: 'test-model', label: 'Test', effort: { values: [{ value: 'xhigh' }] } }],
          DEFAULT: 'test-model',
        }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      };

      await codexRuntime.run('hello', { cwd: process.cwd(), fastMode, effort: 'xhigh' }, { isWebSocketWriter: true, send: () => {} }, context);
      assert.equal(capturedOpenOptions?.config?.service_tier, fastMode === true ? 'fast' : 'default');
      assert.deepEqual(capturedOpenOptions?.config?.features, { fast_mode: fastMode === true });
      assert.equal(capturedTurnParams?.effort, 'xhigh');
    });
  }
}

test('codexRuntime.injectMessage steers an active turn via turn/steer without interrupting it', async (t) => {
  const sessionsProvider = new CodexSessionsProvider();
  const messages: any[] = [];
  let releaseTurn!: () => void;
  let turnStarted!: () => void;
  const turnReady = new Promise<void>((resolve) => { turnStarted = resolve; });

  const fake = createFakeAppServerSession((method, _params, controls) => {
    if (method === 'thread/start') {
      return { thread: { id: 'codex-thread-live' } };
    }
    if (method === 'turn/start') {
      queueMicrotask(() => {
        controls.emit('turn/started', { threadId: 'codex-thread-live', turn: { id: 'turn-live-1', status: 'inProgress' } });
        controls.emit('item/started', {
          threadId: 'codex-thread-live',
          turnId: 'turn-live-1',
          item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', status: 'inProgress', aggregatedOutput: '' },
        });
        turnStarted();
      });
      releaseTurn = () => {
        controls.emit('item/completed', {
          threadId: 'codex-thread-live',
          turnId: 'turn-live-1',
          item: { id: 'reply-1', type: 'agentMessage', text: 'Combined result with extra check' },
        });
        controls.emit('turn/completed', {
          threadId: 'codex-thread-live',
          turn: { id: 'turn-live-1', status: 'completed' },
        });
      };
      return { turn: { id: 'turn-live-1', status: 'inProgress' } };
    }
    if (method === 'turn/steer') {
      return { turnId: 'turn-live-1' };
    }
    return {};
  });

  t.mock.method(codexAppServer, 'openSession', async () => fake.session);
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };

  const runPromise = codexRuntime.run(
    'run tests',
    { sessionId: 'app-codex-steer', cwd: process.cwd() },
    { isWebSocketWriter: true, send: (value) => messages.push(value) },
    context,
  );

  await turnReady;

  const accepted = await codexRuntime.injectMessage('app-codex-steer', 'also check lint warnings', { cwd: process.cwd() });
  assert.equal(accepted, true);

  const steerCalls = fake.calls.filter((entry) => entry.method === 'turn/steer');
  assert.equal(steerCalls.length, 1);
  assert.deepEqual(steerCalls[0].params, {
    threadId: 'codex-thread-live',
    expectedTurnId: 'turn-live-1',
    input: [{ type: 'text', text: 'also check lint warnings', text_elements: [] }],
  });
  assert.equal(fake.calls.some((entry) => entry.method === 'turn/interrupt'), false);

  releaseTurn();
  await runPromise;

  assert.ok(messages.some((msg) => msg.kind === 'text' && msg.content === 'Combined result with extra check'));
  assert.equal(messages.filter((msg) => msg.kind === 'complete').length, 1);
  assert.equal(messages.find((msg) => msg.kind === 'complete')?.exitCode, 0);
  assert.equal(await codexRuntime.injectMessage('app-codex-steer', 'after complete', {}), false);
});

test('codexRuntime.injectMessage buffers messages sent during startup and steers as soon as turn/start returns', async (t) => {
  let releaseOpen!: () => void;
  const openGate = new Promise<void>((resolve) => { releaseOpen = resolve; });
  let releaseTurn!: () => void;
  let steerSeen!: () => void;
  const steerDone = new Promise<void>((resolve) => { steerSeen = resolve; });

  const fake = createFakeAppServerSession((method, _params, controls) => {
    if (method === 'thread/start') {
      return { thread: { id: 'codex-thread-early' } };
    }
    if (method === 'turn/start') {
      releaseTurn = () => {
        controls.emit('turn/completed', {
          threadId: 'codex-thread-early',
          turn: { id: 'turn-early-1', status: 'completed' },
        });
      };
      return { turn: { id: 'turn-early-1', status: 'inProgress' } };
    }
    if (method === 'turn/steer') {
      steerSeen();
      return { turnId: 'turn-early-1' };
    }
    return {};
  });

  t.mock.method(codexAppServer, 'openSession', async () => {
    await openGate;
    return fake.session;
  });

  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };

  const runPromise = codexRuntime.run(
    'start work',
    { sessionId: 'app-codex-early', cwd: process.cwd() },
    { isWebSocketWriter: true, send: () => {} },
    context,
  );

  const accepted = await codexRuntime.injectMessage('app-codex-early', 'early constraint', { cwd: process.cwd() });
  assert.equal(accepted, true);

  releaseOpen();
  await steerDone;

  const steerCalls = fake.calls.filter((entry) => entry.method === 'turn/steer');
  assert.equal(steerCalls.length, 1);
  assert.deepEqual(steerCalls[0].params, {
    threadId: 'codex-thread-early',
    expectedTurnId: 'turn-early-1',
    input: [{ type: 'text', text: 'early constraint', text_elements: [] }],
  });

  releaseTurn();
  await runPromise;
});

test('a late thread ID and cleanup from an older turn cannot take over a newer turn', { timeout: 5000 }, async t => {
  const appId = 'app-turn-ownership';
  let releaseOlder!: () => void;
  let olderWaiting!: () => void;
  const waiting = new Promise<void>(resolve => { olderWaiting = resolve; });
  const blocked = new Promise<void>(resolve => { releaseOlder = resolve; });
  let newerStarted!: () => void;
  const ready = new Promise<void>(resolve => { newerStarted = resolve; });
  const older = createFakeAppServerSession(async (method, _, controls) => {
    if (method === 'thread/start') {
      olderWaiting();
      await blocked;
      return { thread: { id: 'older' } };
    }
    if (method === 'turn/start') {
      controls.emit('turn/completed', { threadId: 'older', turn: { id: 'turn1', status: 'completed' } });
      return { turn: { id: 'turn1' } };
    }
    return {};
  });
  const newer = createFakeAppServerSession(method => {
    if (method === 'thread/start') return { thread: { id: 'newer' } };
    if (method === 'turn/start') {
      newerStarted();
      return { turn: { id: 'turn2' } };
    }
    return {};
  });
  let opened = 0;
  t.mock.method(codexAppServer, 'openSession', async () => ++opened === 1 ? older.session : newer.session);
  const run = () => codexRuntime.run('check', { sessionId: appId, cwd: process.cwd() }, {
    isWebSocketWriter: true, send: () => {},
  }, {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });

  const previous = run();
  await waiting;
  const current = run();
  await ready;
  releaseOlder();
  await previous;
  try {
    assert.equal(older.session.isClosed(), true);
    assert.equal(await codexRuntime.injectMessage(appId, 'keep testing', {}), true);
    assert.equal(newer.calls.filter(call => call.method === 'turn/steer').length, 1);
    assert.equal(newer.calls.some(call => call.method === 'turn/interrupt'), false);
  } finally {
    newer.emit('turn/completed', { threadId: 'newer', turn: { id: 'turn2', status: 'completed' } });
    await current;
  }
  assert.equal(newer.session.isClosed(), true);
  assert.equal(await codexRuntime.abort(appId), false);
  assert.equal(await codexRuntime.injectMessage(appId, 'too late', {}), false);
});

test('app-server exit during turn/start reports one failure and leaves no unhandled rejection', async t => {
  const fake = createFakeAppServerSession((method, _, controls) => {
    if (method === 'thread/start') return { thread: { id: 'early-exit' } };
    if (method === 'turn/start') {
      controls.exit({ code: 1 });
      throw new Error('test app-server closed');
    }
    return {};
  });
  t.mock.method(codexAppServer, 'openSession', async () => fake.session);
  const messages: unknown[] = [];
  await codexRuntime.run('hello', { sessionId: 'app-early-exit', cwd: process.cwd() }, {
    isWebSocketWriter: true, send: event => messages.push(event),
  }, {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  const complete = messages.filter((event): event is { kind: string; exitCode: number } =>
    typeof event === 'object' && event !== null && 'kind' in event && event.kind === 'complete');
  assert.equal(complete.length, 1);
  assert.equal(complete[0].exitCode, 1);
  assert.equal(await codexRuntime.abort('app-early-exit'), false);
});

/** Runs one Codex turn that reports `events` and returns what the runtime sent on. */
async function sentDuringTurn(
  t: { mock: typeof import('node:test').mock },
  events: Array<[method: string, params: Record<string, unknown>]>,
  writer: { acceptsPartialRows?: boolean } = { acceptsPartialRows: true },
): Promise<any[]> {
  const sent: any[] = [];
  const fake = createFakeAppServerSession((method, _params, controls) => {
    if (method === 'thread/start') return { thread: { id: 'thread-1' } };
    if (method === 'turn/start') {
      queueMicrotask(() => {
        for (const [name, params] of events) controls.emit(name, { threadId: 'thread-1', turnId: 'turn-1', ...params });
        controls.emit('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
      });
      return { turn: { id: 'turn-1', status: 'inProgress' } };
    }
    return {};
  });
  t.mock.method(codexAppServer, 'openSession', async () => fake.session);
  const sessions = new CodexSessionsProvider();
  await codexRuntime.run('hello', { cwd: process.cwd() }, {
    isWebSocketWriter: true,
    ...writer,
    send: (value) => sent.push(value),
  }, {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  });
  return sent.filter((value) => value.kind !== 'session_created' && value.kind !== 'complete');
}

// Recorded from codex-cli 0.180.0.
const WRITTEN_TURN: Array<[string, Record<string, unknown>]> = [
  ['item/started', { item: { type: 'reasoning', id: 'rs_1', summary: [], content: [] } }],
  ['item/reasoning/summaryPartAdded', { itemId: 'rs_1', summaryIndex: 0 }],
  ['item/reasoning/summaryTextDelta', { itemId: 'rs_1', summaryIndex: 0, delta: 'Let me ' }],
  ['item/reasoning/summaryTextDelta', { itemId: 'rs_1', summaryIndex: 0, delta: 'think.' }],
  ['item/completed', { item: { type: 'reasoning', id: 'rs_1', summary: ['Let me think.'], content: [] } }],
  ['item/started', { item: { type: 'agentMessage', id: 'msg_1', text: '' } }],
  ['item/agentMessage/delta', { itemId: 'msg_1', delta: 'Hello ' }],
  ['item/agentMessage/delta', { itemId: 'msg_1', delta: 'there.' }],
  ['item/completed', { item: { type: 'agentMessage', id: 'msg_1', text: 'Hello there.' } }],
];

test('Codex text grows in one row per item, and reasoning is not a reply', async (t) => {
  const sent = await sentDuringTurn(t, WRITTEN_TURN);

  assert.deepEqual(sent.map((row) => [row.kind, row.content, row.isStreaming ?? false]), [
    ['thinking', 'Let me ', true],
    ['thinking', 'Let me think.', true],
    ['thinking', 'Let me think.', false],
    ['text', 'Hello ', true],
    ['text', 'Hello there.', true],
    ['text', 'Hello there.', false],
  ]);
  assert.equal(new Set(sent.slice(0, 3).map((row) => row.id)).size, 1);
  assert.equal(new Set(sent.slice(3).map((row) => row.id)).size, 1);
  assert.notEqual(sent[0].id, sent[3].id);
});

test('a writer that collects text gets each Codex row once', async (t) => {
  const sent = await sentDuringTurn(t, WRITTEN_TURN, {});
  assert.deepEqual(sent.map((row) => [row.kind, row.content]), [['thinking', 'Let me think.'], ['text', 'Hello there.']]);
});

test('what Codex was writing when its connection broke is taken back', async (t) => {
  const sent = await sentDuringTurn(t, [
    ['item/started', { item: { type: 'agentMessage', id: 'msg_1', text: '' } }],
    ['item/agentMessage/delta', { itemId: 'msg_1', delta: 'Hello th' }],
    ['error', { willRetry: true, error: { message: 'Reconnecting... 1/5' } }],
    ['item/started', { item: { type: 'agentMessage', id: 'msg_2', text: '' } }],
    ['item/agentMessage/delta', { itemId: 'msg_2', delta: 'Hello' }],
    ['item/completed', { item: { type: 'agentMessage', id: 'msg_2', text: 'Hello there.' } }],
  ]);

  const rows = Object.fromEntries(sent.map((row) => [row.id, row.content]));
  assert.deepEqual(Object.values(rows), ['', 'Hello there.']);
  assert.ok(sent.every((row) => row.kind === 'text'), 'a retry is not an error to show');
});

test('a Codex plan is not shown as markup while it is written', async (t) => {
  const sent = await sentDuringTurn(t, [
    ['item/agentMessage/delta', { itemId: 'msg_1', delta: '<propo' }],
    ['item/agentMessage/delta', { itemId: 'msg_1', delta: 'sed_plan>\n# Plan' }],
    ['item/completed', { item: { type: 'agentMessage', id: 'msg_1', text: '<proposed_plan>\n# Plan\n</proposed_plan>' } }],
  ]);

  assert.deepEqual(sent.map((row) => [row.kind, row.content ?? row.toolInput.plan]), [['text', ''], ['text', ''], ['tool_use', '# Plan']]);
  assert.equal(new Set(sent.map((row) => row.id)).size, 1);
});

test('the output of a running command is reported at intervals, and its end only when it is long', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: any[] = [];
  let emit: (method: string, params: Record<string, unknown>) => void = () => undefined;
  const fake = createFakeAppServerSession((method, _params, controls) => {
    if (method === 'thread/start') return { thread: { id: 'thread-1' } };
    if (method === 'turn/start') {
      emit = (name, params) => controls.emit(name, { threadId: 'thread-1', ...params });
      return { turn: { id: 'turn-1', status: 'inProgress' } };
    }
    return {};
  });
  t.mock.method(codexAppServer, 'openSession', async () => fake.session);
  const sessions = new CodexSessionsProvider();
  const run = codexRuntime.run('hello', { cwd: process.cwd() }, {
    isWebSocketWriter: true, acceptsPartialRows: true, send: (value) => sent.push(value),
  }, {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  });
  while (!fake.calls.some((call) => call.method === 'turn/start')) await new Promise((resolve) => setImmediate(resolve));

  const command = { type: 'commandExecution', id: 'call_1', command: 'make', status: 'inProgress' };
  emit('item/started', { item: command });
  const outputs = () => sent.filter((row) => row.kind === 'tool_result').map((row) => String(row.content));
  for (let line = 0; line < 50; line += 1) emit('item/commandExecution/outputDelta', { itemId: 'call_1', delta: `line ${line}\n` });
  assert.deepEqual(outputs(), ['line 0\n']);
  t.mock.timers.tick(1_000);
  assert.equal(outputs().length, 2);
  assert.match(outputs()[1], /^line 0\n[\s\S]*line 49\n$/);
  t.mock.timers.tick(5_000);
  assert.equal(outputs().length, 2, 'a silent command is not reported again');

  const long = Array.from({ length: 5_000 }, (_, line) => `row ${line}\n`).join('');
  emit('item/commandExecution/outputDelta', { itemId: 'call_1', delta: long });
  assert.ok(outputs()[2].length <= 16_000 && outputs()[2].startsWith('row ') && outputs()[2].endsWith('row 4999\n'));
  emit('item/completed', { item: { ...command, status: 'completed', aggregatedOutput: `start\n${long}`, exitCode: 0 } });
  assert.equal(outputs()[3], `start\n${long}`);
  t.mock.timers.tick(5_000);
  assert.equal(outputs().length, 4);

  emit('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await run;
});

test('aborting while Codex reads provider metadata prevents resume and clears buffered steers', { timeout: 5000 }, async t => {
  let startRead!: () => void;
  let finishRead!: () => void;
  const reading = new Promise<void>(resolve => { startRead = resolve; });
  const release = new Promise<void>(resolve => { finishRead = resolve; });
  const fake = createFakeAppServerSession(async method => {
    assert.equal(method, 'thread/read');
    startRead();
    await release;
    return { thread: { id: 'existing', modelProvider: 'openai' } };
  });
  t.mock.method(codexAppServer, 'openSession', async () => fake.session);
  const messages: unknown[] = [];
  const sessionId = 'cancel-during-provider-read';
  const task = codexRuntime.run('hello', { sessionId }, {
    isWebSocketWriter: true, send: row => messages.push(row),
  }, runtimeContext('existing'));
  await reading;
  assert.equal(await codexRuntime.injectMessage(sessionId, 'more'), true);
  assert.equal(await codexRuntime.abort(sessionId), true);
  finishRead();
  await task;
  assert.deepEqual(fake.calls.map(call => call.method), ['thread/read']);
  assert.ok(fake.session.isClosed());
  assert.equal(await codexRuntime.injectMessage(sessionId, 'late'), false);
  assert.deepEqual(messages, []);
});

for (const stage of ['read', 'resume', 'missing id', 'missing provider', 'thread provider', 'effective provider']) {
  test(`Codex rejects invalid resume metadata (${stage}) before sending any input`, async t => {
    const fake = createFakeAppServerSession(method => {
      if (method === 'thread/read') {
        return { thread: {
          id: stage === 'read' ? 'wrong' : 'existing',
          modelProvider: stage === 'missing provider' ? undefined : 'openai',
        } };
      }
      if (method === 'thread/resume') {
        return {
          thread: {
            id: stage === 'resume' ? 'wrong' : stage === 'missing id' ? undefined : 'existing',
            modelProvider: stage === 'thread provider' ? 'wrong' : 'openai',
          },
          modelProvider: stage === 'effective provider' ? 'wrong' : 'openai',
        };
      }
      throw new Error('Unexpected follow-up RPC');
    });
    t.mock.method(codexAppServer, 'openSession', async () => fake.session);
    const messages: any[] = [];
    await codexRuntime.run('do not send', { sessionId: 'original' }, {
      isWebSocketWriter: true, send: row => messages.push(row),
    }, runtimeContext('existing'));
    assert.deepEqual(fake.calls.map(c => c.method), stage === 'read' || stage === 'missing provider'
      ? ['thread/read'] : ['thread/read', 'thread/resume']);
    assert.equal(messages.filter(m => m.kind === 'error').length, 1);
    assert.equal(messages.at(-1).exitCode, 1);
  });
}
