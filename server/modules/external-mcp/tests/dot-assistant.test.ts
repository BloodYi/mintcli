import assert from 'node:assert/strict';
import test from 'node:test';

import {
  dotAssistantService,
  externalMcpService,
  type DotStreamEvent,
} from '../index.js';

// HTTP is mocked below. A TEST-NET address also keeps endpoint validation local
// when the test runner has no DNS or network access.
const TEST_API_URL = 'https://192.0.2.1/v1';

function sseResponse(events: unknown[]): Response {
  const body = events.map((evt) => `data: ${typeof evt === 'string' ? evt : JSON.stringify(evt)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

test('dotAssistantService updates config safely without exposing customApiKey', async () => {
  dotAssistantService._resetForTests();

  const updated = await dotAssistantService.updateConfig({
    name: 'My Dot',
    connectionId: 'custom',
    model: 'gpt-4o-mini',
    customBaseUrl: TEST_API_URL,
    customApiKey: 'sk-test-secret-key-123',
    customProtocol: 'responses',
    maxPermissionMode: 'acceptEdits',
    allowWriteTools: true,
    allowApproveTools: false,
  });

  assert.equal(updated.name, 'My Dot');
  assert.equal(updated.connectionId, 'custom');
  assert.equal(updated.model, 'gpt-4o-mini');
  assert.equal(updated.hasCustomApiKey, true);
  assert.equal('customApiKey' in updated, false);
  assert.equal(updated.maxPermissionMode, 'acceptEdits');
  assert.equal(updated.allowApproveTools, false);

  const state = await dotAssistantService.getState(1, 'https://mintcli.example.com');
  const approveTool = state.tools.find((t) => t.name === 'mintcli_resolve_approval');
  const readTool = state.tools.find((t) => t.name === 'mintcli_list_projects');
  assert.equal(approveTool?.enabled, false);
  assert.equal(readTool?.enabled, true);
});

test('dotAssistantService executes multi-step Responses API tool loop against externalMcpService', async () => {
  dotAssistantService._resetForTests();

  await dotAssistantService.updateConfig({
    connectionId: 'custom',
    model: 'gpt-5.4',
    customBaseUrl: TEST_API_URL,
    customApiKey: 'sk-responses-test',
    customProtocol: 'responses',
  });

  const originalHandleJsonRpc = externalMcpService.handleJsonRpc.bind(externalMcpService);
  let calledToolName = '';
  let calledArgs: Record<string, unknown> = {};
  externalMcpService.handleJsonRpc = (async (msg) => {
    if (msg.method === 'tools/call') {
      calledToolName = String(msg.params?.name || '');
      calledArgs = (msg.params?.arguments as Record<string, unknown>) || {};
      return {
        content: [{ type: 'text', text: JSON.stringify([{ name: 'mintcli', fullPath: '/opt/mintcli' }]) }],
        structuredContent: { items: [{ name: 'mintcli', fullPath: '/opt/mintcli' }] },
      };
    }
    return originalHandleJsonRpc(msg, 1);
  }) as typeof externalMcpService.handleJsonRpc;

  let callCount = 0;
  const capturedBodies: Record<string, unknown>[] = [];
  dotAssistantService._setFetchForTests((async (_input, init) => {
    callCount += 1;
    capturedBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
    if (callCount === 1) {
      return sseResponse([
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { id: 'fc_1', type: 'function_call', call_id: 'call_proj_1', name: 'mintcli_list_projects', arguments: '' },
        },
        {
          type: 'response.function_call_arguments.done',
          item_id: 'fc_1',
          name: 'mintcli_list_projects',
          arguments: '{}',
        },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { id: 'fc_1', type: 'function_call', call_id: 'call_proj_1', name: 'mintcli_list_projects', arguments: '{}' },
        },
        '[DONE]',
      ]);
    }
    return sseResponse([
      { type: 'response.output_text.delta', delta: '当前工作区共有 1 个项目：' },
      { type: 'response.output_text.delta', delta: 'mintcli (/opt/mintcli)。' },
      '[DONE]',
    ]);
  }) as typeof fetch);

  try {
    const events: DotStreamEvent[] = [];
    const reply = await dotAssistantService.streamChat({
      userId: 42,
      message: '帮我列出所有项目',
      context: {
        currentProject: { name: 'mintcli', fullPath: '/opt/mintcli' },
      },
      onEvent: (evt) => events.push(evt),
    });

    assert.equal(callCount, 2);
    assert.equal(calledToolName, 'mintcli_list_projects');
    assert.deepEqual(calledArgs, {});
    assert.equal(reply.content, '当前工作区共有 1 个项目：mintcli (/opt/mintcli)。');
    assert.equal(reply.toolSteps?.length, 1);
    assert.equal(reply.toolSteps?.[0]?.name, 'mintcli_list_projects');
    assert.equal(reply.toolSteps?.[0]?.ok, true);
    assert.match(reply.toolSteps?.[0]?.summary || '', /1 个项目/);

    // Verify second round sent function_call + function_call_output back to Responses API
    const secondInput = capturedBodies[1]?.input as Record<string, unknown>[];
    assert.ok(secondInput.some((item) => item.type === 'function_call' && item.call_id === 'call_proj_1'));
    assert.ok(secondInput.some((item) => item.type === 'function_call_output' && item.call_id === 'call_proj_1'));

    // Verify SSE event sequence and persisted history
    assert.equal(events[0]?.type, 'start');
    assert.ok(events.some((e) => e.type === 'tool_call' && e.name === 'mintcli_list_projects'));
    assert.ok(events.some((e) => e.type === 'tool_result' && e.step.ok));
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(dotAssistantService.listHistory(42).length, 2);

    dotAssistantService.clearHistory(42);
    assert.equal(dotAssistantService.listHistory(42).length, 0);
  } finally {
    externalMcpService.handleJsonRpc = originalHandleJsonRpc;
    dotAssistantService._resetForTests();
  }
});

test('dotAssistantService supports Chat Completions protocol with tool calls', async () => {
  dotAssistantService._resetForTests();

  await dotAssistantService.updateConfig({
    connectionId: 'custom',
    model: 'gpt-4o',
    customBaseUrl: TEST_API_URL,
    customApiKey: 'sk-cc-test',
    customProtocol: 'chat_completions',
  });

  const originalHandleJsonRpc = externalMcpService.handleJsonRpc.bind(externalMcpService);
  externalMcpService.handleJsonRpc = (async (msg) => {
    if (msg.method === 'tools/call') {
      return {
        content: [{ type: 'text', text: JSON.stringify({ sessionId: 'sess-99', provider: 'claude', state: 'running' }) }],
        structuredContent: { sessionId: 'sess-99', provider: 'claude', state: 'running' },
      };
    }
    return originalHandleJsonRpc(msg, 1);
  }) as typeof externalMcpService.handleJsonRpc;

  let round = 0;
  dotAssistantService._setFetchForTests((async () => {
    round += 1;
    if (round === 1) {
      return sseResponse([
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_start_1',
                type: 'function',
                function: { name: 'mintcli_start_thread', arguments: '{"projectPath":"/opt/mintcli","provider":"claude"}' },
              }],
            },
          }],
        },
        '[DONE]',
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: '已为你启动会话 sess-99。' } }] },
      '[DONE]',
    ]);
  }) as typeof fetch);

  try {
    const reply = await dotAssistantService.streamChat({
      userId: 7,
      message: '在当前项目开一个 Claude 会话',
      onEvent: () => undefined,
    });

    assert.equal(round, 2);
    assert.equal(reply.toolSteps?.[0]?.sessionId, 'sess-99');
    assert.equal(reply.content, '已为你启动会话 sess-99。');
  } finally {
    externalMcpService.handleJsonRpc = originalHandleJsonRpc;
    dotAssistantService._resetForTests();
  }
});
