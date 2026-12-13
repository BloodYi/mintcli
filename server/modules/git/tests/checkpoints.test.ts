import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkpoint } from '../checkpoints.service.js';

test('tracked checkpoints preserve edits and only restore into a clean original base', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'checkpoint-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const file = path.join(cwd, 'example');
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    await writeFile(file, 'base');
    git('add', 'example');
    git('commit', '-qm', 'base');
    await writeFile(file, 'saved');
    const saved = await checkpoint(cwd, 'save');
    const id = saved.entries?.[0]?.id;
    assert.ok(id);
    assert.equal(await readFile(file, 'utf8'), 'saved');
    assert.match((await checkpoint(cwd, 'diff', id)).diff ?? '', /example/);
    await assert.rejects(checkpoint(cwd, 'restore', id));
    git('restore', 'example');
    await checkpoint(cwd, 'restore', id);
    assert.equal(await readFile(file, 'utf8'), 'saved');
    assert.equal(git('stash', 'list'), '');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
