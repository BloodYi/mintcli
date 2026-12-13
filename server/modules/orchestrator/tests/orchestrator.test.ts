import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  buildDelegatedTaskPrompt,
  buildParentWakeupPrompt,
  buildWorktreeBranchName,
  extractAssistantSummaryFromMessages,
  normalizeOrchestratorConfig,
  orchestratorMcpRoutes,
  orchestratorService,
  resolveChildPermissionMode,
  type DelegatedTaskRecord,
} from '@/modules/orchestrator/index.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

test('resolveChildPermissionMode enforces parent ceiling and safe step-down', () => {
  // Refuses escalation beyond parent ceiling
  assert.throws(
    () => resolveChildPermissionMode({
      parentMode: 'default',
      requestedMode: 'bypassPermissions',
      supportedModes: ['default', 'acceptEdits', 'bypassPermissions'],
      targetProvider: 'codex',
    }),
    /broader than parent/i,
  );

  // Refuses escalation from plan -> default
  assert.throws(
    () => resolveChildPermissionMode({
      parentMode: 'plan',
      requestedMode: 'default',
      supportedModes: ['default', 'plan'],
      targetProvider: 'claude',
    }),
    /broader than parent/i,
  );

  // Inherit steps down when target lacks exact mode (auto -> acceptEdits on codex)
  assert.equal(
    resolveChildPermissionMode({
      parentMode: 'auto',
      requestedMode: 'inherit',
      supportedModes: ['bypassPermissions', 'acceptEdits', 'default'],
      targetProvider: 'codex',
    }),
    'acceptEdits',
  );

  // Inherit steps down bypassPermissions -> default on antigravity
  assert.equal(
    resolveChildPermissionMode({
      parentMode: 'bypassPermissions',
      requestedMode: undefined,
      supportedModes: ['default'],
      targetProvider: 'antigravity',
    }),
    'default',
  );

  // Refuses plan parent inheriting onto a provider with no plan mode
  assert.throws(
    () => resolveChildPermissionMode({
      parentMode: 'plan',
      requestedMode: 'inherit',
      supportedModes: ['bypassPermissions', 'acceptEdits', 'default'],
      targetProvider: 'codex',
    }),
    /ceiling/i,
  );

  // Explicit supported mode within ceiling succeeds
  assert.equal(
    resolveChildPermissionMode({
      parentMode: 'bypassPermissions',
      requestedMode: 'plan',
      supportedModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
      targetProvider: 'claude',
    }),
    'plan',
  );
});

test('orchestrator prompt builders, branch names, and assistant summary extraction', () => {
  const branch = buildWorktreeBranchName('Fix OAuth / Token Refresh!', 'task_1234567890ab');
  assert.equal(branch, 'subagent/fix-oauth-token-refresh-task1234');

  const prompt = buildDelegatedTaskPrompt({
    task: 'Audit auth middleware for race conditions.',
    role: 'review',
    title: 'Auth Audit',
    worktreePath: '/tmp/repo-worktrees/subagent-auth',
    branchName: branch,
  });
  assert.match(prompt, /review sub-agent/i);
  assert.match(prompt, /isolated git worktree/i);
  assert.match(prompt, /Audit auth middleware/);

  const base = { sessionId: 'child-1', timestamp: '2026-12-13T10:00:00.000Z', provider: 'claude' as const };
  const messages: NormalizedMessage[] = [
    { ...base, id: 'm1', kind: 'text', role: 'user', content: 'First prompt' },
    { ...base, id: 'm2', kind: 'text', role: 'assistant', content: 'Old reply' },
    { ...base, id: 'm3', kind: 'text', role: 'user', content: 'Follow-up prompt' },
    { ...base, id: 'm4', kind: 'text', role: 'assistant', content: 'Verified fix in auth.ts' },
    { ...base, id: 'm5', kind: 'text', role: 'assistant', content: 'All 12 tests passed.' },
  ];
  assert.equal(
    extractAssistantSummaryFromMessages(messages),
    'Verified fix in auth.ts\n\nAll 12 tests passed.',
  );

  const sampleRecord: DelegatedTaskRecord = {
    id: 'task_abc123',
    parentSessionId: 'parent-1',
    childSessionId: 'child-1',
    rootSessionId: 'parent-1',
    provider: 'codex',
    connectionId: null,
    connectionName: null,
    model: 'gpt-5.4',
    effort: 'high',
    role: 'implementation',
    title: 'Implement parser',
    taskPrompt: 'Implement parser',
    isolation: 'worktree',
    worktreePath: '/repo-wt/parser',
    branchName: 'subagent/implement-parser-taskabc1',
    permissionMode: 'acceptEdits',
    mode: 'async',
    status: 'completed',
    depth: 1,
    resultSummary: 'Parser implemented and tested.',
    error: null,
    wakeupSent: true,
    createdAt: '2026-12-13T10:00:00.000Z',
    updatedAt: '2026-12-13T10:01:00.000Z',
    completedAt: '2026-12-13T10:01:00.000Z',
  };
  const wakeup = buildParentWakeupPrompt(sampleRecord);
  assert.match(wakeup, /\[Sub-agent COMPLETED\]/);
  assert.match(wakeup, /codex \(gpt-5\.4\)/);
  assert.match(wakeup, /Parser implemented and tested\./);
});

test('normalizeOrchestratorConfig clamps bounds safely', () => {
  const cfg = normalizeOrchestratorConfig({
    enabled: false,
    maxConcurrencyPerParent: 99,
    maxDepth: 0,
    defaultWaitTimeoutSec: 5,
    autoCleanupWorktrees: true,
  });
  assert.deepEqual(cfg, {
    enabled: false,
    maxConcurrencyPerParent: 12,
    maxDepth: 1,
    defaultWaitTimeoutSec: 15,
    autoCleanupWorktrees: true,
    autoWakeParentOnQuestion: true,
  });
});

test('Phase 2 helpers: question tool detection, answer formatting, and Antigravity fallback scope', async () => {
  const {
    isInteractiveQuestionTool,
    buildQuestionAnswersInput,
    buildParentQuestionWakeupPrompt,
  } = await import('../orchestrator-policy.js');
  assert.equal(isInteractiveQuestionTool('AskUserQuestion'), true);
  assert.equal(isInteractiveQuestionTool('Bash'), false);

  const built = buildQuestionAnswersInput(
    { questions: [{ question: 'Use TypeScript?' }] },
    undefined,
    'Yes, TypeScript',
  );
  assert.deepEqual(built.answers, { 'Use TypeScript?': 'Yes, TypeScript' });

  const prompt = buildParentQuestionWakeupPrompt({
    task: {
      id: 'task-q1',
      parentSessionId: 'parent-1',
      childSessionId: 'child-1',
      rootSessionId: 'parent-1',
      provider: 'claude',
      connectionId: null,
      connectionName: null,
      model: 'claude-sonnet-4-5',
      effort: null,
      role: 'implementation',
      title: 'Add auth',
      taskPrompt: 'Implement auth',
      isolation: 'shared',
      worktreePath: null,
      branchName: null,
      permissionMode: 'acceptEdits',
      mode: 'async',
      status: 'running',
      depth: 1,
      resultSummary: null,
      error: null,
      wakeupSent: false,
      createdAt: '2026-12-13T10:00:00.000Z',
      updatedAt: '2026-12-13T10:00:00.000Z',
      completedAt: null,
    },
    requestId: 'req-q1',
    toolName: 'AskUserQuestion',
    toolInput: { questions: [{ question: 'Use JWT or cookie?' }] },
  });
  assert.match(prompt, /task_answer_question/);
  assert.match(prompt, /Use JWT or cookie\?/);

  orchestratorService._resetForTests();
  orchestratorService.prepareRunForSession({
    sessionId: 'agy-parent-1',
    provider: 'antigravity',
    userId: 1,
    permissionMode: 'acceptEdits',
    projectPath: '/tmp/agy-proj',
  });
  const fallback = orchestratorService.resolveAntigravityFallbackScope();
  assert.equal(fallback?.parentSessionId, 'agy-parent-1');
  assert.equal(fallback?.provider, 'antigravity');
  orchestratorService._resetForTests();
});

test('prepareRunForSession issues reusable per-session MCP token and respects enabled toggle', () => {
  orchestratorService._resetForTests();

  const first = orchestratorService.prepareRunForSession({
    sessionId: 'parent-session-1',
    provider: 'claude',
    userId: 1,
    permissionMode: 'acceptEdits',
    projectPath: '/tmp/project',
  });
  assert.ok(first);
  assert.equal(first.orchestratorAutoAllow, true);
  assert.ok(first.extraMcpServers?.mintcli_orchestrator);
  const token1 = first.extraEnv?.MINTCLI_ORCHESTRATOR_TOKEN;
  assert.ok(token1 && token1.length >= 32);

  const scope = orchestratorService.resolveSessionToken(token1);
  assert.equal(scope?.parentSessionId, 'parent-session-1');
  assert.equal(scope?.permissionMode, 'acceptEdits');
  assert.equal(scope?.depth, 0);

  // Subsequent turn updates scope and reuses the same session token
  const second = orchestratorService.prepareRunForSession({
    sessionId: 'parent-session-1',
    provider: 'claude',
    userId: 1,
    permissionMode: 'bypassPermissions',
    projectPath: '/tmp/project',
  });
  assert.equal(second?.extraEnv?.MINTCLI_ORCHESTRATOR_TOKEN, token1);
  assert.equal(orchestratorService.resolveSessionToken(token1)?.permissionMode, 'bypassPermissions');

  // Turning off in settings immediately disables injection
  orchestratorService.updateConfig({ enabled: false });
  const disabled = orchestratorService.prepareRunForSession({
    sessionId: 'parent-session-1',
    provider: 'claude',
    userId: 1,
    permissionMode: 'default',
    projectPath: '/tmp/project',
  });
  assert.equal(disabled, null);

  orchestratorService._resetForTests();
});

test('orchestrator handles permission events safely for unrelated sessions', () => {
  orchestratorService._resetForTests();
  const sent: string[] = [];
  const fakeSocket = {
    readyState: WS_OPEN_STATE,
    send(payload: string) {
      sent.push(payload);
    },
  };
  connectedClients.add(fakeSocket as never);
  try {
    orchestratorService.handlePermissionEvent({
      sessionId: 'not-a-child-session',
      provider: 'claude',
      kind: 'permission_request',
      requestId: 'req-1',
      toolName: 'Bash',
      input: { command: 'ls' },
    });
    assert.equal(sent.length, 0);
  } finally {
    connectedClients.delete(fakeSocket as never);
  }
});

test('orchestrator-mcp HTTP bridge enforces ephemeral session bearer token and serves capabilities', async () => {
  orchestratorService._resetForTests();

  const app = express();
  app.use(express.json());
  app.use('/api/orchestrator-mcp', orchestratorMcpRoutes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/api/orchestrator-mcp`;

  try {
    const unauthorized = await fetch(`${baseUrl}/tools/orchestrator_capabilities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthorized.status, 401);

    const prepared = orchestratorService.prepareRunForSession({
      sessionId: 'parent-http-1',
      provider: 'claude',
      userId: 1,
      permissionMode: 'acceptEdits',
      projectPath: '/tmp/project',
    });
    const token = prepared?.extraEnv?.MINTCLI_ORCHESTRATOR_TOKEN;
    assert.ok(token);

    const authorized = await fetch(`${baseUrl}/tools/orchestrator_capabilities`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(authorized.status, 200);
    const body = (await authorized.json()) as {
      success: boolean;
      data: { enabled: boolean; limits: { canDelegate: boolean }; providers: Array<{ provider: string }> };
    };
    assert.equal(body.success, true);
    assert.equal(body.data.enabled, true);
    assert.equal(body.data.limits.canDelegate, true);
    assert.equal(body.data.providers.length, 5);
    assert.ok(Array.isArray((body.data as { apiConnections?: unknown[] }).apiConnections));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    orchestratorService._resetForTests();
  }
});

test('orchestrator surfaces configured third-party APIs and validates connectionId targets', async () => {
  orchestratorService._resetForTests();
  const prevRoot = process.env.CODEX_CONNECTIONS_ROOT;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-orch-api-'));
  try {
    process.env.CODEX_CONNECTIONS_ROOT = tempRoot;
    fs.writeFileSync(
      path.join(tempRoot, 'store.json'),
      JSON.stringify({
        activeId: '',
        connections: [
          {
            id: 'openrouter-claude',
            name: 'OpenRouter Claude',
            kind: 'api',
            home: path.join(tempRoot, 'accounts', 'openrouter-claude'),
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKey: 'sk-test-placeholder',
            model: 'anthropic/claude-sonnet-4',
            protocol: 'anthropic',
            agent: 'claude',
          },
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            kind: 'api',
            home: path.join(tempRoot, 'accounts', 'deepseek-chat'),
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'sk-test-placeholder-2',
            model: 'deepseek-chat',
            protocol: 'chat_completions',
            agent: 'chat',
          },
        ],
      }),
      'utf8',
    );

    const caps = await orchestratorService.getCapabilities();
    assert.equal(caps.apiConnections.length, 2);
    const claudeApi = caps.apiConnections.find((item) => item.id === 'openrouter-claude');
    assert.ok(claudeApi);
    assert.equal(claudeApi.connectionId, 'api:openrouter-claude');
    assert.equal(claudeApi.provider, 'claude');
    assert.equal(claudeApi.supportsTools, true);
    assert.equal(claudeApi.defaultModel, 'anthropic/claude-sonnet-4');

    const chatApi = caps.apiConnections.find((item) => item.id === 'deepseek-chat');
    assert.ok(chatApi);
    assert.equal(chatApi.provider, 'codex');
    assert.equal(chatApi.supportsTools, false);

    const scope = {
      token: 'test',
      parentSessionId: 'parent-api-1',
      rootSessionId: 'parent-api-1',
      provider: 'claude' as const,
      permissionMode: 'default',
      userId: 1,
      projectPath: '/tmp/project',
      depth: 0,
      updatedAt: Date.now(),
    };

    await assert.rejects(
      () => orchestratorService.delegateTask(scope, {
        provider: 'api',
        connectionId: 'api:does-not-exist',
        task: 'Check files',
      }),
      /not found/i,
    );

    await assert.rejects(
      () => orchestratorService.delegateTask(scope, {
        provider: 'codex',
        connectionId: 'api:openrouter-claude',
        task: 'Mismatch test',
      }),
      /does not match|not "codex"/i,
    );

    const wakeupWithApi = buildParentWakeupPrompt({
      id: 'task_api01',
      parentSessionId: 'parent-1',
      childSessionId: 'child-api-1',
      rootSessionId: 'parent-1',
      provider: 'claude',
      connectionId: 'api:openrouter-claude',
      connectionName: 'OpenRouter Claude',
      model: 'anthropic/claude-sonnet-4',
      effort: null,
      role: 'review',
      title: 'Review PR',
      taskPrompt: 'Review PR',
      isolation: 'shared',
      worktreePath: null,
      branchName: null,
      permissionMode: 'default',
      mode: 'async',
      status: 'completed',
      depth: 1,
      resultSummary: 'Looks good.',
      error: null,
      wakeupSent: true,
      createdAt: '2026-12-13T10:00:00.000Z',
      updatedAt: '2026-12-13T10:01:00.000Z',
      completedAt: '2026-12-13T10:01:00.000Z',
    });
    assert.match(wakeupWithApi, /claude \[OpenRouter Claude\] \(anthropic\/claude-sonnet-4\)/);
  } finally {
    if (prevRoot === undefined) {
      delete process.env.CODEX_CONNECTIONS_ROOT;
    } else {
      process.env.CODEX_CONNECTIONS_ROOT = prevRoot;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
    orchestratorService._resetForTests();
  }
});
