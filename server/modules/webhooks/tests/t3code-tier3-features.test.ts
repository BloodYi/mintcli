import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { searchProjectContent, readBinaryPreviewChunk } from '@/modules/file-tree/index.js';
import { checkSharedCheckoutGuard, turnCheckpointsService } from '@/modules/git/index.js';
import { githubIssuesAndPrService } from '@/modules/github/index.js';
import { resolveProjectFavicon } from '@/modules/projects/index.js';
import {
  backgroundCompactionService,
  buildDeterministicCompactionDigest,
  evaluateRestartContinuationCandidate,
  restartContinuationService,
} from '@/modules/scheduled-messages/index.js';
import { evaluateHostPressure, hostResourcesService } from '@/modules/system/index.js';
import { taskFoldersService } from '@/modules/worktrees/index.js';

import {
  evaluateWebhookFilters,
  readDotPath,
  renderWebhookTemplate,
  verifyWebhookSignature,
  webhooksService,
} from '../webhooks.service.js';

function createTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mintcli.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MintCLI Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'initial content\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('Tier 1–3 merged backend features', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    webhooksService.resetForTests();
    restartContinuationService.resetForTests();
    backgroundCompactionService.resetForTests();
    taskFoldersService.resetForTests();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifies HMAC signatures, filter rules, and template rendering for inbound webhooks', () => {
    const body = JSON.stringify({ event: 'workflow_run', action: 'completed', workflow_run: { conclusion: 'failure' } });
    const secret = 'whsec_test_12345';
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;

    assert.equal(verifyWebhookSignature(body, secret, { 'x-hub-signature-256': sig }), true);
    assert.equal(verifyWebhookSignature(body, secret, { 'x-hub-signature-256': 'sha256=deadbeef' }), false);

    const payload = JSON.parse(body);
    assert.equal(
      evaluateWebhookFilters(payload, [{ path: 'workflow_run.conclusion', operator: 'equals', value: 'failure' }]).matched,
      true,
    );
    assert.equal(
      evaluateWebhookFilters(payload, [{ path: 'workflow_run.conclusion', operator: 'equals', value: 'success' }]).matched,
      false,
    );

    const rendered = renderWebhookTemplate('Event {{event}}: {{payload.workflow_run.conclusion}} / {{payload_json}}', {
      payload,
      event: 'workflow_run',
      deliveryId: 'd-1',
      webhookName: 'CI Watcher',
    });
    assert.match(rendered, /Event workflow_run: failure/);
    assert.match(rendered, /"conclusion": "failure"/);
  });

  it('guards restart continuation candidates against loops, archived/snoozed sessions, and stale runs', () => {
    const config = restartContinuationService.getConfig();
    const now = new Date().toISOString();
    const baseRecord = {
      sessionId: 'sess-1',
      provider: 'claude' as const,
      userId: 1,
      projectPath: '/tmp/proj',
      lastCommandPreview: 'npm test',
      status: 'running' as const,
      autoResumeCount: 0,
      lastResumeAt: null,
      reason: null,
      startedAt: now,
      updatedAt: now,
    };

    assert.equal(evaluateRestartContinuationCandidate(baseRecord, config, {}).eligible, true);
    assert.equal(evaluateRestartContinuationCandidate(baseRecord, config, { isArchived: true }).eligible, false);
    assert.equal(evaluateRestartContinuationCandidate(baseRecord, config, { isSnoozed: true }).eligible, false);
    assert.equal(evaluateRestartContinuationCandidate(baseRecord, config, { hasPendingSecret: true }).eligible, false);
    assert.equal(
      evaluateRestartContinuationCandidate(
        { ...baseRecord, autoResumeCount: config.maxResumesInWindow, lastResumeAt: now },
        config,
        {},
      ).eligible,
      false,
    );
  });

  it('captures turn checkpoints and safely rolls back modified files', async () => {
    const repo = createTempGitRepo('mintcli-rollback-');
    tempDirs.push(repo);

    const handle = await turnCheckpointsService.captureTurnStart('sess-rb', repo);
    assert.ok(handle, 'Expected turn start handle');
    fs.writeFileSync(path.join(repo, 'README.md'), 'mutated by agent\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'extra.txt'), 'brand new file\n', 'utf8');
    const summary = await turnCheckpointsService.captureTurnEnd(handle);
    assert.ok(summary, 'Expected turn checkpoint summary');
    assert.ok(summary.files.some((f) => f.path === 'README.md'));

    const safety = await turnCheckpointsService.assessRollbackSafety(repo, summary.id);
    assert.ok(safety, 'Expected rollback safety assessment');
    assert.equal(safety.isLinkedWorktree, false);
    assert.equal(safety.level, 'caution');

    const rolled = await turnCheckpointsService.rollbackTurn(repo, summary.id, { force: true });
    assert.equal(rolled.restoredFiles.includes('README.md'), true);
    assert.equal(rolled.removedFiles.includes('extra.txt'), true);
    assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'initial content\n');
    assert.equal(fs.existsSync(path.join(repo, 'extra.txt')), false);
  });

  it('checks shared checkout guard cleanly on idle git repository', async () => {
    const repo = createTempGitRepo('mintcli-guard-');
    tempDirs.push(repo);
    const guard = await checkSharedCheckoutGuard(repo);
    assert.equal(guard.busy, false);
    assert.equal(guard.isLinkedWorktree, false);
  });

  it('searches project content and reads binary hex preview chunks safely', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-search-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'hello.ts'), 'export const MAGIC_NEEDLE = 42;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'sample.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));

    const searchRes = await searchProjectContent(dir, { query: 'MAGIC_NEEDLE' });
    assert.equal(searchRes.totalMatches, 1);
    assert.equal(searchRes.matches[0].relativePath, 'hello.ts');
    assert.equal(searchRes.matches[0].line, 1);

    const binRes = await readBinaryPreviewChunk(dir, 'sample.bin', 1024);
    assert.equal(binRes.size, 6);
    assert.equal(Buffer.from(binRes.base64, 'base64')[0], 0x89);
    await assert.rejects(() => readBinaryPreviewChunk(dir, '../etc/passwd', 64));
  });

  it('evaluates host resource pressure and refuses killing protected PIDs', () => {
    const normal = evaluateHostPressure({ memoryUsedPercent: 40, diskUsedPercent: 50, load1m: 1, cores: 4 });
    assert.equal(normal.pressure, 'normal');

    const critical = evaluateHostPressure({ memoryUsedPercent: 94, diskUsedPercent: 95, load1m: 10, cores: 4 });
    assert.equal(critical.pressure, 'critical');
    assert.ok(critical.warnings.length >= 2);

    const snap = hostResourcesService.getSnapshot();
    assert.ok(snap.cpu.cores >= 1);
    assert.ok(snap.memory.totalMb > 0);
    assert.throws(() => hostResourcesService.killProcess(process.pid));
    assert.throws(() => hostResourcesService.killProcess(1));
  });

  it('computes deterministic background compaction digest and resolves project favicons', () => {
    const digest = buildDeterministicCompactionDigest([
      { id: 'm1', sessionId: 's1', provider: 'claude', kind: 'text', role: 'user', content: 'Refactor auth middleware cleanly', timestamp: '2026-12-13T00:00:00Z' },
      { id: 'm2', sessionId: 's1', provider: 'claude', kind: 'text', role: 'assistant', content: 'Updated auth.ts and verified tests pass.', timestamp: '2026-12-13T00:01:00Z' },
    ]);
    assert.match(digest, /Refactor auth middleware cleanly/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-fav-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'public', 'favicon.svg'), '<svg></svg>', 'utf8');
    const resolved = resolveProjectFavicon(dir);
    assert.ok(resolved);
    assert.equal(resolved.mimeType, 'image/svg+xml');
  });

  it('creates, lists, and removes multi-repo task folders with isolated worktrees', async () => {
    const repoA = createTempGitRepo('mintcli-tf-a-');
    const repoB = createTempGitRepo('mintcli-tf-b-');
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-tf-out-'));
    tempDirs.push(repoA, repoB, baseDir);

    const { taskFolder } = await taskFoldersService.create({
      name: 'Cross Repo Sync',
      branch: 'task/cross-sync',
      projects: [{ projectPath: repoA }, { projectPath: repoB }],
      baseDir,
    });
    assert.equal(taskFolder.repos.length, 2);
    assert.equal(fs.existsSync(path.join(taskFolder.folderPath, 'TASK_WORKSPACE.md')), true);
    assert.equal(taskFoldersService.list().some((item) => item.id === taskFolder.id), true);

    const removed = await taskFoldersService.remove(taskFolder.id);
    assert.equal(removed.deleted, true);
    assert.equal(fs.existsSync(taskFolder.folderPath), false);
  });

  it('enforces webhook empty-secret rejection, prototype guard, symlink bounds, and SSRF/git-ref checks', async () => {
    // Empty webhook secret must fail closed
    assert.equal(verifyWebhookSignature('{"ok":true}', '', {}), false);
    // Prototype-chain keys must not resolve in readDotPath
    assert.equal(readDotPath({ a: 1 }, '__proto__.polluted'), undefined);
    assert.equal(readDotPath({ a: 1 }, 'constructor.name'), undefined);

    // Binary preview & favicon must block symlink escapes outside project root
    const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-sym-proj-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-sym-out-'));
    tempDirs.push(projDir, outsideDir);
    const outsideSecret = path.join(outsideDir, 'secret.svg');
    fs.writeFileSync(outsideSecret, '<svg>secret</svg>', 'utf8');
    fs.mkdirSync(path.join(projDir, 'public'), { recursive: true });
    fs.symlinkSync(outsideSecret, path.join(projDir, 'public', 'favicon.svg'));
    fs.symlinkSync(outsideSecret, path.join(projDir, 'escape.bin'));

    assert.equal(resolveProjectFavicon(projDir), null);
    await assert.rejects(() => readBinaryPreviewChunk(projDir, 'escape.bin', 128), /escapes project root/);

    // Task folder creation must reject option-injection branch/baseRef names
    const repo = createTempGitRepo('mintcli-tf-sec-');
    const outBase = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-tf-sec-out-'));
    tempDirs.push(repo, outBase);
    await assert.rejects(
      () => taskFoldersService.create({
        name: 'Bad Ref',
        branch: '--orphan',
        projects: [{ projectPath: repo }],
        baseDir: outBase,
      }),
      /Invalid branch name/,
    );

    // External tracker config must reject loopback / metadata Jira URLs (SSRF)
    assert.throws(
      () => githubIssuesAndPrService.updateExternalTrackerConfig({ jiraBaseUrl: 'http://127.0.0.1:3131' }),
      /INVALID_JIRA_URL|本机或内网/,
    );
    assert.throws(
      () => githubIssuesAndPrService.updateExternalTrackerConfig({ jiraBaseUrl: 'http://169.254.169.254' }),
      /INVALID_JIRA_URL|本机或内网/,
    );
    githubIssuesAndPrService.resetForTests();
  });
});
