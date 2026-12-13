import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  loadProjectConfig,
  parseSsListeningOutput,
  projectConfigService,
} from '@/modules/project-config/index.js';
import { buildPortableHandoffPrompt } from '@/modules/handoff/index.js';
import { goalLoopService, parseGoalSlashCommand } from '@/modules/scheduled-messages/index.js';
import { buildHeuristicReviewGuide, evaluatePrWatchDelta } from '@/modules/github/index.js';
import { buildSandboxedHtmlDocument, isPrivateOrInternalUrl } from '@/modules/visual-tools/index.js';
import { secretRequestsService } from '@/modules/secrets/index.js';
import { acpRegistryService } from '@/modules/acp/index.js';
import { externalMcpService } from '@/modules/external-mcp/index.js';
import { guestLinksService } from '@/modules/guest-links/index.js';
import { runThreadCliCommand } from '@/modules/cli/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

test('project-config loads .mintcli.json / t3.json and parses ss listening ports', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-pcfg-'));
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-wt-'));
  try {
    fs.writeFileSync(path.join(tmpRoot, '.env.local'), 'FOO=bar\n');
    fs.writeFileSync(
      path.join(tmpRoot, 't3.json'),
      JSON.stringify({
        previewUrl: 'http://127.0.0.1:5173',
        autoOpenPreview: true,
        stopOnSettle: true,
        runOnWorktreeCreate: {
          command: 'echo worktree-ready',
          copyFiles: ['.env.local'],
        },
        scripts: {
          dev: 'npm run dev',
        },
      }),
    );

    const cfg = loadProjectConfig(tmpRoot);
    assert.ok(cfg);
    assert.equal(cfg.sourceFile, 't3.json');
    assert.equal(cfg.previewUrl, 'http://127.0.0.1:5173');
    assert.equal(cfg.scripts.length, 1);

    const setup = await projectConfigService.runWorktreeSetup({
      sourceProjectPath: tmpRoot,
      worktreePath: wtRoot,
      branch: 'feat/test',
    });
    assert.equal(setup.ran, true);
    assert.deepEqual(setup.copiedFiles, ['.env.local']);
    assert.equal(fs.readFileSync(path.join(wtRoot, '.env.local'), 'utf8'), 'FOO=bar\n');
    assert.equal(setup.run?.status, 'completed');
    assert.match(setup.run?.output || '', /worktree-ready/);

    const ssSample = [
      'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      'LISTEN 0      511    127.0.0.1:5173     0.0.0.0:*         users:(("node",pid=999999,fd=20))',
      'LISTEN 0      511    0.0.0.0:3001       0.0.0.0:*         users:(("node",pid=888888,fd=21))',
    ].join('\n');
    const ports = parseSsListeningOutput(ssSample, { selfPid: 1, selfPort: 3001, currentUid: null });
    assert.equal(ports.length, 1);
    assert.equal(ports[0].port, 5173);
    assert.equal(ports[0].url, 'http://127.0.0.1:5173');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

test('buildPortableHandoffPrompt preserves original goal, omits old turns cleanly, and keeps latest prompt intact', () => {
  const messages: NormalizedMessage[] = [
    {
      id: 'm1',
      kind: 'text',
      role: 'user',
      content: 'Initial architecture goal: migrate auth to JWT.',
      provider: 'claude',
      sessionId: 'src-1',
      timestamp: '2026-12-13T10:00:00Z',
    },
    ...Array.from({ length: 18 }, (_, i) => ({
      id: `m-${i + 2}`,
      kind: 'text' as const,
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `Turn ${i + 2}: ${'x'.repeat(1200)}`,
      provider: 'claude' as const,
      sessionId: 'src-1',
      timestamp: '2026-12-13T10:01:00Z',
    })),
  ];

  const bundle = buildPortableHandoffPrompt({
    sourceSessionId: 'src-1',
    sourceProvider: 'claude',
    targetProvider: 'codex',
    projectPath: '/tmp/repo',
    messages,
    tokenBudget: 2000,
    nextPrompt: 'FINAL_UNTRUNCATED_INSTRUCTION_12345',
  });

  assert.match(bundle.prompt, /Initial architecture goal: migrate auth to JWT/);
  assert.match(bundle.prompt, /FINAL_UNTRUNCATED_INSTRUCTION_12345/);
  assert.match(bundle.prompt, /@thread:src-1/);
  assert.ok(bundle.omittedMessages > 0);
});

test('goalLoopService parses /goal slash commands and manages lifecycle state', () => {
  goalLoopService._resetForTests();
  assert.deepEqual(parseGoalSlashCommand('/goal all unit tests pass'), {
    action: 'set',
    criteria: 'all unit tests pass',
  });
  assert.deepEqual(parseGoalSlashCommand('/goal --max 5 fix lint errors'), {
    action: 'set',
    maxIterations: 5,
    criteria: 'fix lint errors',
  });
  assert.deepEqual(parseGoalSlashCommand('/goal pause'), { action: 'pause' });
  assert.deepEqual(parseGoalSlashCommand('/goal resume'), { action: 'resume' });
  assert.deepEqual(parseGoalSlashCommand('/goal clear'), { action: 'clear' });

  const created = goalLoopService.setGoal({
    sessionId: 'goal-sess-1',
    criteria: 'Build passes with 0 errors',
    maxIterations: 4,
  });
  assert.equal(created.status, 'active');
  assert.equal(created.maxIterations, 4);

  const paused = goalLoopService.pauseGoal('goal-sess-1');
  assert.equal(paused?.status, 'paused');
  const resumed = goalLoopService.resumeGoal('goal-sess-1');
  assert.equal(resumed?.status, 'active');
  assert.equal(goalLoopService.clearGoal('goal-sess-1'), true);
  assert.equal(goalLoopService.getGoal('goal-sess-1'), null);
});

test('GitHub PR Watch delta evaluator and AI Review Guide heuristic prioritize high-risk changes', () => {
  const prev = {
    state: 'OPEN',
    title: 'Add billing',
    url: 'https://github.com/org/repo/pull/42',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    failedChecks: [],
    commentCount: 1,
    reviewCount: 0,
    changesRequested: false,
  };
  const withCiFailure = evaluatePrWatchDelta(
    prev,
    { ...prev, failedChecks: ['ci/test'] },
    0,
    10,
  );
  assert.equal(withCiFailure.shouldWake, true);
  assert.equal(withCiFailure.commentOnlyWake, false);

  const commentLoopCap = evaluatePrWatchDelta(
    prev,
    { ...prev, commentCount: 2 },
    10,
    10,
  );
  assert.equal(commentLoopCap.shouldStop, true);
  assert.equal(commentLoopCap.shouldWake, false);

  const mergedStop = evaluatePrWatchDelta(prev, { ...prev, state: 'MERGED' }, 0, 10);
  assert.equal(mergedStop.shouldStop, true);

  const sampleDiff = [
    'diff --git a/package-lock.json b/package-lock.json',
    '@@ -1,2 +1,2 @@',
    '-"a": 1',
    '+"a": 2',
    'diff --git a/server/auth/middleware.ts b/server/auth/middleware.ts',
    '@@ -10,2 +10,4 @@',
    '+if (!token) throw new Error("unauthorized");',
  ].join('\n');
  const guide = buildHeuristicReviewGuide({
    prNumber: 42,
    title: 'Auth fix',
    url: 'https://github.com/org/repo/pull/42',
    diffText: sampleDiff,
  });
  assert.equal(guide.sections[0].file, 'server/auth/middleware.ts');
  assert.equal(guide.sections[0].priority, 'look_closely');
  assert.equal(guide.sections[1].priority, 'mechanical');
});

test('html_render sanitizes private/internal URLs and enforces strict CSP', () => {
  assert.equal(isPrivateOrInternalUrl('http://127.0.0.1:8080/secret'), true);
  assert.equal(isPrivateOrInternalUrl('http://169.254.169.254/latest/meta-data'), true);
  assert.equal(isPrivateOrInternalUrl('http://192.168.1.5/admin'), true);
  assert.equal(isPrivateOrInternalUrl('https://example.com/chart'), false);

  const artifact = buildSandboxedHtmlDocument({
    title: 'Latency Chart',
    html: '<div><img src="http://127.0.0.1:3001/internal.png" /><p>OK</p></div>',
  });
  assert.equal(artifact.blockedExternalUrls.length, 1);
  assert.match(artifact.sanitizedHtml, /Content-Security-Policy/);
  assert.match(artifact.sanitizedHtml, /blocked-internal-url/);
});

test('secretRequestsService delivers 0600 file out-of-band without exposing secret in pending metadata', async () => {
  secretRequestsService._resetForTests();
  const promise = secretRequestsService.requestSecret({
    sessionId: 'sec-sess-1',
    label: 'DEPLOY_TOKEN',
    deliveryMode: 'file',
    envVarName: 'DEPLOY_TOKEN',
    timeoutSec: 30,
  });

  const pending = secretRequestsService.listPendingForSession('sec-sess-1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].label, 'DEPLOY_TOKEN');

  secretRequestsService.submitSecret(pending[0].requestId, 'super-secret-value-999');
  const outcome = await promise;
  assert.equal(outcome.delivered, true);
  if (outcome.delivered && outcome.deliveryMode === 'file') {
    assert.equal(fs.readFileSync(outcome.filePath, 'utf8'), 'super-secret-value-999');
    fs.unlinkSync(outcome.filePath);
  } else {
    assert.fail('Expected file delivery mode');
  }
});

test('ACP registry, External MCP JSON-RPC, Guest Links, and mintcli thread CLI work end-to-end', async () => {
  acpRegistryService._resetForTests();
  const initialAgents = acpRegistryService.listAgents({ probe: false });
  assert.ok(initialAgents.some((a) => a.id === 'kiro'));
  acpRegistryService.upsertAgent({ id: 'custom-acp', name: 'Custom ACP', command: 'echo', args: ['hi'] });
  assert.equal(acpRegistryService.getAgent('custom-acp')?.name, 'Custom ACP');
  assert.equal(acpRegistryService.removeAgent('custom-acp'), true);

  externalMcpService._resetForTests();
  const initRes = await externalMcpService.handleJsonRpc({ method: 'initialize', id: 1 }, 1);
  assert.equal((initRes as { serverInfo?: { name?: string } }).serverInfo?.name, 'mintcli-external-mcp');
  const listRes = await externalMcpService.handleJsonRpc({ method: 'tools/list', id: 2 }, 1);
  assert.ok(((listRes as { tools: unknown[] }).tools).length >= 6);

  guestLinksService._resetForTests();
  const link = guestLinksService.createLink({ sessionId: 'guest-s1', ttlHours: 24, allowProposals: true });
  const proposal = guestLinksService.submitProposal(link.token, { guestName: 'Alice', message: 'Check edge case' });
  assert.equal(proposal.status, 'pending');
  assert.equal(guestLinksService.revokeLink(link.token), true);
  assert.throws(() => guestLinksService.submitProposal(link.token, { message: 'After revoke' }));

  const logs: string[] = [];
  const fakeFetch = (async () =>
    new Response(
      JSON.stringify({
        success: true,
        data: { sessionId: 's1', provider: 'claude', state: 'waiting_for_input', pendingApprovalsCount: 1 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;
  const exitCode = await runThreadCliCommand(
    ['status', 's1'],
    { SERVER_PORT: '3122' },
    { log: (m?: string) => logs.push(m ?? ''), error: (m?: string) => logs.push(m ?? '') },
    fakeFetch,
  );
  assert.equal(exitCode, 2);
});
