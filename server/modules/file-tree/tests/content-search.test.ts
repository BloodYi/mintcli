import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { searchProjectContent } from '../content-search.service.js';

test('content search keeps matching lines past 25 and only signals actual overflow', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'search-lines-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'lines.ts'), '中文🙂target\n'.repeat(30));
  const exact = await searchProjectContent(root, { query: 'target', maxResults: 30 });
  assert.equal(exact.matches.length, 30);
  assert.equal(exact.truncated, false);
  assert.equal(exact.matches[0].column, 5);
  const limited = await searchProjectContent(root, { query: 'target', maxResults: 29 });
  assert.equal(limited.matches.length, 29);
  assert.equal(limited.truncated, true);
});

test('fallback preserves file filters and exact result counts', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'search-glob-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of ['a.md', 'b.ts', 'c.test.ts']) await writeFile(path.join(root, file), 'target');
  // Lookbehind requires the JavaScript fallback with the default ripgrep engine.
  const result = await searchProjectContent(root, {
    query: '(?<=tar)get', regex: true, glob: '*.ts,!*.test.ts', maxResults: 1,
  });
  assert.deepEqual(result.matches.map(match => match.relativePath), ['b.ts']);
  assert.equal(result.truncated, false);
});
