import assert from 'node:assert/strict';
import test from 'node:test';

import { antigravityBridge } from '@/modules/antigravity/index.js';
import { connectionService } from '@/modules/codex-connections/index.js';
import { sessionsDb } from '@/modules/database/index.js';
import {
  AntigravityProvider,
  applyAgyStreamEvent,
  normalizeAgy,
} from '@/modules/providers/list/antigravity/antigravity.provider.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

function sseStream(events: AnyRecord[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
}

test('applyAgyStreamEvent and normalizeAgy interleave thinking, tools, tool results, and text in order', () => {
  const state = { stepSeq: 0 };
  let message: AnyRecord = { id: 'msg-1', role: 'assistant', content: '', status: 'streaming', steps: [] };

  message = applyAgyStreamEvent(message, { event: 'thinking', thinking: 'Let me inspect the repo', step_id: 'msg-1:thinking:1' }, state);
  let rows = normalizeAgy(message, 'app-1', { streaming: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'thinking');
  assert.equal(rows[0].id, 'msg-1:thinking:1');
  assert.equal(rows[0].isStreaming, true);

  message = applyAgyStreamEvent(message, {
    event: 'tool',
    step_id: 'msg-1:tool:tool-1',
    tool_id: 'tool-1',
    tool_name: 'Read',
    tool: 'Read: /src/app.ts',
    tool_input: { file_path: '/src/app.ts' },
    status: 'running',
  }, state);
  rows = normalizeAgy(message, 'app-1', { streaming: true });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].isStreaming, undefined);
  assert.equal(rows[1].kind, 'tool_use');
  assert.equal(rows[1].toolId, 'tool-1');
  assert.equal(rows[1].toolName, 'Read');
  assert.equal(rows[1].status, 'in_progress');
  assert.deepEqual(rows[1].toolInput, { file_path: '/src/app.ts' });

  // Partial update with generic tool name must keep the original specific toolName
  message = applyAgyStreamEvent(message, {
    event: 'tool',
    tool_id: 'tool-1',
    tool: 'tool',
    tool_name: 'tool',
    status: 'completed',
    tool_output: 'const x = 1;',
  }, state);
  rows = normalizeAgy(message, 'app-1', { streaming: true });
  assert.equal(rows[1].toolName, 'Read');
  assert.equal(rows[1].status, 'completed');
  assert.deepEqual(rows[1].toolResult, { content: 'const x = 1;', isError: false });

  message = applyAgyStreamEvent(message, { event: 'delta', delta: 'Done checking.', step_id: 'msg-1:text:2' }, state);
  rows = normalizeAgy(message, 'app-1', { streaming: true });
  assert.equal(rows.length, 3);
  assert.equal(rows[2].kind, 'text');
  assert.equal(rows[2].role, 'assistant');
  assert.equal(rows[2].content, 'Done checking.');
  assert.equal(rows[2].isStreaming, true);

  message = applyAgyStreamEvent(message, { event: 'done', status: 'complete' }, state);
  rows = normalizeAgy(message, 'app-1', { streaming: false });
  assert.equal(rows[2].isStreaming, undefined);
});

test('applyAgyStreamEvent segment_reset clears trailing text after the last tool while preserving prior steps', () => {
  const state = { stepSeq: 0 };
  let message: AnyRecord = { id: 'msg-sr', role: 'assistant', content: '', status: 'streaming', steps: [] };
  message = applyAgyStreamEvent(message, { event: 'delta', delta: 'Kept intro.', step_id: 'msg-sr:text:1' }, state);
  message = applyAgyStreamEvent(message, { event: 'tool', step_id: 'msg-sr:tool:1', tool_id: 't1', tool_name: 'Read', status: 'completed' }, state);
  message = applyAgyStreamEvent(message, { event: 'delta', delta: 'Discarded fragment', step_id: 'msg-sr:text:2' }, state);
  assert.equal(normalizeAgy(message, 'app-1', { streaming: true }).length, 3);

  message = applyAgyStreamEvent(message, { event: 'segment_reset' }, state);
  const rows = normalizeAgy(message, 'app-1', { streaming: true });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].content, 'Kept intro.');
  assert.equal(rows[1].kind, 'tool_use');
  assert.equal(message.content, 'Kept intro.');
});

test('AntigravityProvider.runtime.run streams thinking, tools, and text inline without status-bar tool events or redundant resends', async () => {
  const provider = new AntigravityProvider();
  const originalApiForAgent = connectionService.apiForAgent;
  const originalStartChat = antigravityBridge.startChatForAccount;
  const originalGetSession = sessionsDb.getSessionById;
  const originalCreateSession = sessionsDb.createSession;

  const sent: NormalizedMessage[] = [];
  const promptId = 'c0d0e0f0-1234-4321-8765-123456789abc';
  let persistedPrompt: AnyRecord | undefined;
  const events: AnyRecord[] = [
    {
      cursor: 1,
      event: 'snapshot',
      conversation_id: 'conv-live-1',
      message: { id: 'asst-1', role: 'assistant', content: '', status: 'streaming', requestedModel: 'gemini-4-neon-high', steps: [] },
    },
    { cursor: 2, event: 'thinking', thinking: 'Checking ', step_id: 'asst-1:thinking:1' },
    { cursor: 3, event: 'thinking', thinking: 'files...', step_id: 'asst-1:thinking:1' },
    {
      cursor: 4,
      event: 'tool',
      step_id: 'asst-1:tool:call-1',
      tool_id: 'call-1',
      tool_name: 'Bash',
      tool: 'Bash: ls -la',
      tool_input: { command: 'ls -la', description: 'List files' },
      status: 'running',
    },
    {
      cursor: 5,
      event: 'tool_result',
      step_id: 'asst-1:tool:call-1',
      tool_id: 'call-1',
      content: 'README.md\nsrc/',
      is_error: false,
    },
    { cursor: 6, event: 'delta', delta: 'Found ', step_id: 'asst-1:text:2' },
    { cursor: 7, event: 'delta', delta: 'the files.', step_id: 'asst-1:text:2' },
    { cursor: 8, event: 'done', status: 'complete' },
  ];

  connectionService.apiForAgent = () => null;
  antigravityBridge.startChatForAccount = async (_account, payload) => {
    persistedPrompt = (payload as AnyRecord).message_snapshot.at(-1);
    return new Response(sseStream(events), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  sessionsDb.getSessionById = () => null;
  sessionsDb.createSession = (() => 'app-session-1') as typeof sessionsDb.createSession;

  try {
    await provider.runtime.run(
      'check files',
      { sessionId: 'app-session-1', model: 'gemini-4-neon-high', useClaudeAgy: true, cwd: '/tmp', clientMessageId: promptId },
      { send: (msg) => sent.push(msg as NormalizedMessage), setSessionId: () => undefined },
      {
        resolveProviderSessionId: () => null,
        resolveResumeModel: async () => undefined,
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      },
    );

    // No composer status-bar hijacking for tools
    assert.equal(sent.filter((m) => m.kind === 'status').length, 0);

    // Thinking streamed live, then settled when tool started (not re-emitted on later deltas)
    const thinkingRows = sent.filter((m) => m.kind === 'thinking');
    assert.equal(thinkingRows.length, 3);
    assert.equal(thinkingRows[0].content, 'Checking ');
    assert.equal(thinkingRows[0].isStreaming, true);
    assert.equal(thinkingRows[1].content, 'Checking files...');
    assert.equal(thinkingRows[1].isStreaming, true);
    assert.equal(thinkingRows[2].content, 'Checking files...');
    assert.equal(thinkingRows[2].isStreaming, undefined);

    // Tool call emitted once as in_progress, then updated once as completed with output
    const toolRows = sent.filter((m) => m.kind === 'tool_use');
    assert.equal(toolRows.length, 2);
    assert.equal(toolRows[0].id, 'asst-1:tool:call-1');
    assert.equal(toolRows[0].toolName, 'Bash');
    assert.equal(toolRows[0].status, 'in_progress');
    assert.equal(toolRows[1].id, 'asst-1:tool:call-1');
    assert.equal(toolRows[1].status, 'completed');
    assert.deepEqual(toolRows[1].toolResult, { content: 'README.md\nsrc/', isError: false });

    // Assistant text streamed incrementally, then finalized on done
    const userRow = sent[0];
    assert.equal(userRow.role, 'user');
    assert.equal(userRow.id, promptId);
    assert.equal(userRow.transcriptAnchorId, promptId);
    assert.equal(persistedPrompt?.id, promptId);
    assert.equal(persistedPrompt?.timestamp, userRow.timestamp);
    const textRows = sent.filter((m) => m.kind === 'text' && m.role === 'assistant');
    assert.equal(textRows.length, 3);
    assert.equal(textRows[0].content, 'Found ');
    assert.equal(textRows[0].isStreaming, true);
    assert.equal(textRows[1].content, 'Found the files.');
    assert.equal(textRows[1].isStreaming, true);
    assert.equal(textRows[2].content, 'Found the files.');
    assert.equal(textRows[2].isStreaming, undefined);

    // Complete emitted at the end
    assert.equal(sent.at(-1)?.kind, 'complete');
  } finally {
    connectionService.apiForAgent = originalApiForAgent;
    antigravityBridge.startChatForAccount = originalStartChat;
    sessionsDb.getSessionById = originalGetSession;
    sessionsDb.createSession = originalCreateSession;
  }
});

test('AntigravityProvider.runtime.injectMessage injects mid-turn and transitions into new thinking without completing early', async () => {
  const provider = new AntigravityProvider();
  const originalApiForAgent = connectionService.apiForAgent;
  const originalStartChat = antigravityBridge.startChatForAccount;
  const originalRequest = antigravityBridge.request;
  const originalGetSession = sessionsDb.getSessionById;
  const originalCreateSession = sessionsDb.createSession;

  const sent: NormalizedMessage[] = [];
  const encoder = new TextEncoder();
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const pushEvent = (event: AnyRecord) => {
    streamController.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  };
  const liveStream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });

  const injectedRequests: Array<{ target: string; body: AnyRecord }> = [];
  const followUpId = 'f0e0d0c0-1234-4321-8765-123456789abc';
  const followUpTimestamp = '2026-01-01T10:01:00.000Z';
  connectionService.apiForAgent = () => null;
  antigravityBridge.startChatForAccount = async () =>
    new Response(liveStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  antigravityBridge.request = async (method, target, body) => {
    if (method === 'POST' && target.endsWith('/messages')) {
      injectedRequests.push({ target, body: body as AnyRecord });
      return Response.json({ ok: true, message_id: (body as AnyRecord).message_id, timestamp: followUpTimestamp });
    }
    return Response.json({ messages: [], revision: null });
  };
  sessionsDb.getSessionById = () => null;
  sessionsDb.createSession = (() => 'app-session-inject') as typeof sessionsDb.createSession;

  try {
    const runPromise = provider.runtime.run(
      'first prompt',
      { sessionId: 'app-session-inject', model: 'gemini-4-neon-xhigh', useClaudeAgy: true, cwd: '/tmp' },
      { send: (msg) => sent.push(msg as NormalizedMessage), setSessionId: () => undefined },
      {
        resolveProviderSessionId: () => null,
        resolveResumeModel: async () => undefined,
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      },
    );

    pushEvent({
      cursor: 1,
      event: 'snapshot',
      conversation_id: 'conv-live-inject',
      message: { id: 'asst-1', role: 'assistant', content: '', status: 'streaming', requestedModel: 'gemini-4-neon-xhigh', steps: [] },
    });
    pushEvent({ cursor: 2, event: 'thinking', thinking: 'Initial thinking...', step_id: 'asst-1:thinking:1' });
    pushEvent({
      cursor: 3,
      event: 'tool',
      step_id: 'asst-1:tool:call-1',
      tool_id: 'call-1',
      tool_name: 'Read',
      tool: 'Read: app.py',
      tool_input: { file_path: 'app.py' },
      status: 'running',
    });

    const accepted = await provider.runtime.injectMessage!('app-session-inject', 'also check tests', { clientMessageId: followUpId });
    assert.equal(accepted, true);
    assert.equal(injectedRequests.length, 1);
    assert.equal(injectedRequests[0].body.content, 'also check tests');
    assert.equal(injectedRequests[0].body.message_id, followUpId);
    assert.ok(!sent.some((row) => row.role === 'user' && row.content === 'first prompt'));
    const followUp = sent.find((row) => row.id === followUpId);
    assert.equal(followUp?.timestamp, followUpTimestamp);
    assert.equal(followUp?.content, 'also check tests');

    // Bridge announces segment switch, then tool from asst-1 completes, then new thinking streams on asst-2.
    pushEvent({
      cursor: 4,
      event: 'user_message_applied',
      user_message_id: injectedRequests[0].body.message_id,
      previous_assistant_id: 'asst-1',
      assistant: { id: 'asst-2', role: 'assistant', content: '', status: 'streaming', requestedModel: 'gemini-4-neon-xhigh', steps: [] },
    });
    pushEvent({
      cursor: 5,
      event: 'tool_result',
      assistant_id: 'asst-1',
      step_id: 'asst-1:tool:call-1',
      tool_id: 'call-1',
      content: 'ok',
      is_error: false,
    });
    pushEvent({ cursor: 6, event: 'thinking', thinking: 'New thinking after follow-up...', step_id: 'asst-2:thinking:1' });
    pushEvent({ cursor: 7, event: 'delta', delta: 'Checked tests too.', step_id: 'asst-2:text:2' });
    pushEvent({ cursor: 8, event: 'done', status: 'complete' });
    streamController.close();

    await runPromise;

    assert.equal(sent.filter((m) => m.kind === 'complete').length, 1);
    const thinkingIds = [...new Set(sent.filter((m) => m.kind === 'thinking').map((m) => m.id))];
    assert.deepEqual(thinkingIds, ['asst-1:thinking:1', 'asst-2:thinking:1']);
    const completedTool = sent.filter((m) => m.kind === 'tool_use' && m.toolId === 'call-1').at(-1);
    assert.equal(completedTool?.status, 'completed');
    assert.deepEqual(completedTool?.toolResult, { content: 'ok', isError: false });
    const finalText = sent.filter((m) => m.kind === 'text').at(-1);
    assert.equal(finalText?.id, 'asst-2:text:2');
    assert.equal(finalText?.content, 'Checked tests too.');
  } finally {
    connectionService.apiForAgent = originalApiForAgent;
    antigravityBridge.startChatForAccount = originalStartChat;
    antigravityBridge.request = originalRequest;
    sessionsDb.getSessionById = originalGetSession;
    sessionsDb.createSession = originalCreateSession;
  }
});

test('a failed reply shows its reason once, below what was said, live and from the saved conversation', () => {
  const steps = [
    { id: 'a1:tool:1', type: 'tool_use', toolId: 'call-1', toolName: 'Read', status: 'completed', timestamp: '2026-01-01T10:00:01.000Z' },
    { id: 'a1:text:2', type: 'text', content: 'Half an answer', timestamp: '2026-01-01T10:00:02.000Z' },
  ];
  const reply = { id: 'a1', role: 'assistant', status: 'error', created_at: Date.parse('2026-01-01T10:00:00.000Z') / 1000 };
  const notes = '\n\n_Error: Quota used up_';
  const live = normalizeAgy({ ...reply, content: 'Half an answer' + notes, errorText: notes, steps }, 'app-1');
  // The bridge does not save `errorText`; only the end of `content` still tells.
  const saved = normalizeAgy({ ...reply, content: 'Half an answer' + notes, steps }, 'app-1');

  for (const rows of [live, saved]) {
    assert.deepEqual(rows.map((row) => [row.kind, row.id, row.content]), [
      ['tool_use', 'a1:tool:1', undefined],
      ['text', 'a1:text:2', 'Half an answer'],
      ['error', 'a1:error', 'Quota used up'],
    ]);
    assert.equal(rows[2].timestamp, '2026-01-01T10:00:02.000Z');
  }

  // The bridge gives a reply without any text one step that holds the notes.
  const onlyNotes = '\n\n_Error: first_\n\n_Error: second_';
  for (const steps of [[], [{ id: 'a1:text:1', type: 'text', content: onlyNotes }]]) {
    const nothingSaid = normalizeAgy({ ...reply, content: onlyNotes, steps }, 'app-1');
    assert.deepEqual(nothingSaid.map((row) => [row.kind, row.content]), [['error', 'first\n\nsecond']]);
  }

  const quoted = normalizeAgy({ ...reply, status: 'complete', content: 'It printed\n\n_Error: x_', steps: [] }, 'app-1');
  assert.deepEqual(quoted.map((row) => [row.kind, row.content]), [['text', 'It printed\n\n_Error: x_']]);
});

test('a reply the user stopped is marked as interrupted, not as an error', () => {
  const note = '\n\n_Stopped: Response cancelled_';
  const reply = { id: 'a1', role: 'assistant', status: 'stopped', content: 'Half' + note };
  const steps = [{ id: 'a1:text:1', type: 'text', content: 'Half' }];
  for (const message of [{ ...reply, steps, errorText: note }, { ...reply, steps }, { ...reply, steps: [] }]) {
    const rows = normalizeAgy(message, 'app-1');
    assert.deepEqual(rows.map((row) => [row.kind, row.content ?? row.summary]), [['text', 'Half'], ['task_notification', 'Turn interrupted']]);
    assert.equal(rows[1].status, 'info');
  }
});

const CONVERSATION = 'conv-kept-going';

/** Runs one turn against a scripted bridge and returns what reached the chat and the requests the bridge got. */
async function runAgainstBridge(input: {
  options?: AnyRecord;
  respond: (method: string, target: string) => Response | undefined;
  whileRunning?: (provider: AntigravityProvider) => Promise<void>;
}) {
  const provider = new AntigravityProvider();
  const original = {
    apiForAgent: connectionService.apiForAgent,
    startChat: antigravityBridge.startChatForAccount,
    request: antigravityBridge.request,
    getSession: sessionsDb.getSessionById,
    createSession: sessionsDb.createSession,
  };
  const sent: NormalizedMessage[] = [];
  const requests: Array<{ method: string; target: string; body?: AnyRecord }> = [];
  connectionService.apiForAgent = () => null;
  antigravityBridge.request = async (method, target, body, signal) => {
    requests.push({ method, target, body: body as AnyRecord });
    signal?.throwIfAborted();
    return input.respond(method, target) ?? Response.json({ detail: 'unexpected request' }, { status: 500 });
  };
  antigravityBridge.startChatForAccount = (_account, payload, signal) =>
    antigravityBridge.request('POST', '/api/chat', payload, signal);
  sessionsDb.getSessionById = () => null;
  sessionsDb.createSession = (() => 'app-resume') as typeof sessionsDb.createSession;

  let failure: unknown = null;
  try {
    const run = provider.runtime.run(
      'please continue',
      { sessionId: 'app-resume', cwd: '/tmp', ...input.options },
      { send: (msg) => sent.push(msg as NormalizedMessage), setSessionId: () => undefined },
      {
        resolveProviderSessionId: () => CONVERSATION,
        resolveResumeModel: async () => undefined,
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      },
    ).catch((error: unknown) => { failure = error; });
    await input.whileRunning?.(provider);
    await run;
  } finally {
    connectionService.apiForAgent = original.apiForAgent;
    antigravityBridge.startChatForAccount = original.startChat;
    antigravityBridge.request = original.request;
    sessionsDb.getSessionById = original.getSession;
    sessionsDb.createSession = original.createSession;
  }
  return { sent, requests, failure: failure as Error | null };
}

const historyPath = `/api/conversations/${CONVERSATION}/messages`;
const RUN_STARTED = '2026-01-01T10:00:00.000Z';
const secondsAfterStart = (seconds: number) => Date.parse(RUN_STARTED) / 1000 + seconds;

const sse = (events: AnyRecord[]) => new Response(sseStream(events), { headers: { 'Content-Type': 'text/event-stream' } });

/** The history of a turn the bridge is generating: one segment is done, a second one is being written. */
const generating = () => Response.json({
  revision: 'r1',
  active_turn: { id: 'turn-kept-going', status: 'running' },
  messages: [
    { id: 'u1', role: 'user', content: 'refactor it', created_at: secondsAfterStart(0), turnId: 'turn-kept-going' },
    { id: 'a1', role: 'assistant', content: 'Looking.', status: 'streaming', created_at: secondsAfterStart(1), turnId: 'turn-kept-going',
      steps: [{ id: 'a1:tool:1', type: 'tool_use', toolId: 'call-1', toolName: 'Read', status: 'running' }] },
    { id: 'a2', role: 'assistant', content: 'Half', status: 'streaming', created_at: secondsAfterStart(2), turnId: 'turn-kept-going', steps: [] },
  ],
});

const restOfTurn = () => sse([
  { event: 'start', turn_id: 'turn-kept-going', cursor: 0 },
  { event: 'snapshot', cursor: 41, message: { id: 'a2', role: 'assistant', content: 'Half', status: 'streaming',
    steps: [{ id: 'a2:text:1', type: 'text', content: 'Half' }] } },
  { event: 'tool_result', cursor: 42, tool_id: 'call-1', content: 'file text' },
  { event: 'delta', cursor: 43, step_id: 'a2:text:1', delta: ' done.' },
  { event: 'done', cursor: 44, status: 'complete' },
]);

test('a turn resumed after a restart follows the one the bridge kept generating instead of sending a prompt', async () => {
  const { sent, requests, failure } = await runAgainstBridge({
    options: { interruptedRunStartedAt: RUN_STARTED },
    respond: (_method, target) => target === historyPath ? generating() : target.endsWith('/events?cursor=0') ? restOfTurn() : undefined,
  });

  assert.equal(failure, null);
  assert.deepEqual(requests.map(({ method, target }) => `${method} ${target}`), [
    `GET ${historyPath}`,
    'GET /api/turns/turn-kept-going/events?cursor=0',
  ]);
  assert.equal(sent.some((row) => row.role === 'user'), false);
  assert.equal(sent.filter((row) => row.id === 'a2:text:1').at(-1)?.content, 'Half done.');
  // The tool call belongs to the segment written before the restart.
  const tool = sent.filter((row) => row.toolId === 'call-1').at(-1);
  assert.equal(tool?.id, 'a1:tool:1');
  assert.deepEqual(tool?.toolResult, { content: 'file text', isError: false });
  assert.equal(sent.at(-1)?.kind, 'complete');
  assert.equal(sent.at(-1)?.exitCode, 0);
});

test('a turn that finished by itself during the restart is not prompted to continue', async () => {
  const finished = (createdAt: number) => Response.json({
    revision: 'r2',
    active_turn: null,
    messages: [{ id: 'a1', role: 'assistant', content: 'All done.', status: 'complete', created_at: createdAt }],
  });
  const during = await runAgainstBridge({
    options: { interruptedRunStartedAt: RUN_STARTED },
    respond: () => finished(secondsAfterStart(5)),
  });
  assert.deepEqual(during.requests.map((request) => request.method), ['GET']);
  assert.deepEqual(during.sent.map((row) => [row.kind, row.exitCode]), [['complete', 0]]);

  // An older reply says nothing about the turn that was cut off.
  const before = await runAgainstBridge({
    options: { interruptedRunStartedAt: RUN_STARTED },
    respond: (method) => method === 'GET' ? finished(secondsAfterStart(-60)) : sse([{ event: 'done', cursor: 1, status: 'complete' }]),
  });
  assert.equal(before.requests.at(-1)?.target, '/api/chat');
  assert.equal(before.requests.at(-1)?.body?.messages[0].content, 'please continue');
});

test('a resumed turn waits for a bridge that is still starting, unless it is stopped', async () => {
  let attempts = 0;
  const starting = () => {
    attempts += 1;
    throw new AppError('Antigravity 服务暂时无法连接，请稍后重试。', { code: 'ANTIGRAVITY_UNAVAILABLE', statusCode: 502 });
  };
  const resumed = await runAgainstBridge({
    options: { interruptedRunStartedAt: RUN_STARTED },
    respond: (_method, target) => {
      if (target !== historyPath) return restOfTurn();
      return attempts < 1 ? starting() : generating();
    },
  });
  assert.equal(resumed.failure, null);
  assert.equal(resumed.sent.at(-1)?.exitCode, 0);

  const stopped = await runAgainstBridge({
    options: { interruptedRunStartedAt: RUN_STARTED },
    respond: starting,
    whileRunning: async (provider) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      // The bridge is not up to confirm the stop.
      await assert.rejects(async () => provider.runtime.abort('app-resume'));
    },
  });
  assert.equal(stopped.requests.some((request) => request.target === '/api/chat'), false);
  assert.equal(stopped.sent.at(-1)?.aborted, true);

  // Anything else the user sends meanwhile fails at once, with the reason.
  const ordinary = await runAgainstBridge({ respond: starting });
  assert.equal(ordinary.requests.length, 1);
  assert.deepEqual(ordinary.sent.map((row) => row.kind), ['error', 'complete']);
  assert.equal(ordinary.sent[0].content, 'Antigravity 服务暂时无法连接，请稍后重试。');
});

test('a message sent while the bridge is generating a turn mintcli lost track of joins that turn', async () => {
  const clientMessageId = 'a0b0c0d0-1234-4321-8765-123456789abc';
  const joined = await runAgainstBridge({
    options: { clientMessageId },
    respond: (method, target) => {
      if (target === historyPath) return generating();
      return method === 'POST' ? Response.json({ ok: true }) : restOfTurn();
    },
  });
  assert.equal(joined.failure, null);
  assert.equal(joined.requests[1].target, '/api/turns/turn-kept-going/messages');
  assert.equal(joined.requests[1].body?.content, 'please continue');
  assert.equal(joined.sent[0].id, clientMessageId);
  assert.equal(joined.sent.filter((row) => row.id === 'a2:text:1').at(-1)?.content, 'Half done.');

  const refused = await runAgainstBridge({
    respond: (_method, target) => target === historyPath ? generating() : Response.json({ detail: 'no' }, { status: 409 }),
  });
  assert.equal(refused.sent[0].kind, 'error');
  assert.match(String(refused.sent[0].content), /仍在生成/);
  assert.equal(refused.sent.at(-1)?.exitCode, 1);
});
