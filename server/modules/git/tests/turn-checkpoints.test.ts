import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, it } from 'node:test';

import {
  parseGitNumstat,
  splitUnifiedDiffByFile,
  turnCheckpointsService,
} from '../turn-checkpoints.service.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  return (await execFileAsync('git', args, { cwd })).stdout.trim();
}

describe('turnCheckpointsService', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    turnCheckpointsService.resetForTests();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('captures tracked and untracked changes per turn without touching real git index or stash', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mintcli-turn-cp-'));
    tempDirs.push(repoDir);

    await git(repoDir, 'init');
    await git(repoDir, 'config', 'user.email', 'test@example.com');
    await git(repoDir, 'config', 'user.name', 'Test User');

    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
    await git(repoDir, 'add', 'app.ts');
    await git(repoDir, 'commit', '-m', 'init');

    // Stage one unrelated edit in real index to ensure turn capture does not corrupt it.
    await fs.writeFile(path.join(repoDir, 'staged.txt'), 'keep staged\n', 'utf8');
    await git(repoDir, 'add', 'staged.txt');

    const startHandle = await turnCheckpointsService.captureTurnStart('sess-turn-1', repoDir);
    assert.ok(startHandle, 'expected start snapshot handle');

    // Simulate agent modifying a tracked file and adding an untracked file during the turn.
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const v = 2;\nexport const extra = true;\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'notes.md'), '# hello\nworld\n', 'utf8');

    const summary = await turnCheckpointsService.captureTurnEnd(startHandle);
    assert.ok(summary, 'expected turn summary');
    assert.equal(summary.turnIndex, 1);
    assert.equal(summary.files.length, 2);
    assert.ok(summary.files.some((file) => file.path === 'app.ts' && file.additions === 2 && file.deletions === 1));
    assert.ok(summary.files.some((file) => file.path === 'notes.md' && file.additions === 2));

    // Real git index & stash remain completely untouched!
    const stagedList = await git(repoDir, 'diff', '--cached', '--name-only');
    assert.equal(stagedList, 'staged.txt');
    const stashList = await git(repoDir, 'stash', 'list');
    assert.equal(stashList, '');

    // Reading the turn diff returns per-file unified diffs cleanly.
    const diffPayload = await turnCheckpointsService.readTurnDiff(repoDir, summary.id);
    assert.ok(diffPayload);
    assert.ok(diffPayload.diffs['app.ts']?.includes('+export const v = 2;'));
    assert.ok(diffPayload.diffs['notes.md']?.includes('+# hello'));
  });

  it('skips recording turns with no file modifications', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mintcli-turn-noop-'));
    tempDirs.push(repoDir);

    await git(repoDir, 'init');
    await git(repoDir, 'config', 'user.email', 'test@example.com');
    await git(repoDir, 'config', 'user.name', 'Test User');
    await fs.writeFile(path.join(repoDir, 'a.txt'), 'same\n', 'utf8');
    await git(repoDir, 'add', '.');
    await git(repoDir, 'commit', '-m', 'init');

    const handle = await turnCheckpointsService.captureTurnStart('sess-noop', repoDir);
    const summary = await turnCheckpointsService.captureTurnEnd(handle);
    assert.equal(summary, null);
  });

  it('parses numstat and splits multi-file unified diffs', () => {
    const parsed = parseGitNumstat('10\t2\tsrc/a.ts\n-\t-\timg.png\n');
    assert.deepEqual(parsed, [
      { path: 'src/a.ts', additions: 10, deletions: 2 },
      { path: 'img.png', additions: 0, deletions: 0, binary: true },
    ]);

    const split = splitUnifiedDiffByFile(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-1\n+2\n',
    );
    assert.deepEqual(Object.keys(split), ['a.ts', 'b.ts']);
  });
});
