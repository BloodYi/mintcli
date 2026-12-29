import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { appVersion } from '../app-version.mjs';

test('every changed build gets the next version, and an unchanged one keeps it', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-version-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const build = () => {
    const { version, server } = appVersion(root, { advance: true });
    return [version, server];
  };
  write('server/version.json', '{"version":"1.0.8","server":"1.0.8"}');
  write('server/index.ts', 'one');
  write('src/main.tsx', 'one');

  assert.equal(appVersion(root).version, '1.0.8');
  assert.deepEqual(build(), ['1.0.9', '1.0.9']);
  assert.deepEqual(build(), ['1.0.9', '1.0.9']);

  // A client change needs no restart, so the server version stays behind.
  write('src/main.tsx', 'two');
  assert.deepEqual(build(), ['1.0.10', '1.0.9']);
  write('server/index.ts', 'two');
  assert.deepEqual(build(), ['1.0.11', '1.0.11']);

  write('src/tests/main.test.tsx', 'test');
  write('native/antigravity-bridge/scratch/state.json', '{}');
  write('server/README.md', 'text');
  assert.deepEqual(build(), ['1.0.11', '1.0.11']);
  // Without `advance`, a changed checkout keeps the published version.
  write('src/main.tsx', 'three');
  assert.equal(appVersion(root).version, '1.0.11');

  // v1.99 is followed by v2.00.
  write('server/version.json', '{"version":"1.0.98","server":"1.0.98"}');
  assert.deepEqual(build(), ['1.0.99', '1.0.99']);
  write('src/main.tsx', 'four');
  assert.deepEqual(build(), ['2.0.0', '1.0.99']);
  write('server/index.ts', 'three');
  assert.deepEqual(build(), ['2.0.1', '2.0.1']);
});
