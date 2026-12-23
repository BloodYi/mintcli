import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { githubIssuesAndPrService } from '../issues-and-pr.service.js';

test('when the GitHub CLI refuses, the user is told its reason', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'gh-stub-'));
  const previousPath = process.env.PATH;
  await writeFile(path.join(directory, 'gh'), '#!/bin/sh\necho "no git remotes found" >&2\nexit 1\n', { mode: 0o755 });
  process.env.PATH = `${directory}${path.delimiter}${previousPath}`;
  try {
    await assert.rejects(
      githubIssuesAndPrService.listIssues({ projectPath: directory, state: 'open' }),
      { statusCode: 400, message: 'GitHub CLI：no git remotes found' },
    );
  } finally {
    process.env.PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
});
