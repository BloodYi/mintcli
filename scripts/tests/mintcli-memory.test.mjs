import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const generator = fileURLToPath(new URL('../../docs/systemd/mintcli-memory-generator', import.meta.url));

test('VPS sizing uses guest RAM and keeps the 16 GiB deployment at 12 GiB', { skip: process.platform !== 'linux' }, () => {
  for (const [kib, mib] of [[1048576, 768], [2097152, 1536], [4194304, 3072], [8388608, 6144], [16383276, 12288], [33554432, 24576]]) {
    assert.equal(Number(execFileSync('sh', [generator, '--budget-kib', String(kib)])), mib);
  }
});

test('only the parent slice imposes a memory limit', { skip: process.platform !== 'linux' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'mintcli-generator-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('sh', [generator, dir]);
  const read = unit => readFileSync(join(dir, unit + '.d', 'zzzzzz-shared-memory.conf'), 'utf8');
  assert.match(read('mintcli.slice'), /^MemoryMax=\d+M$/m);
  for (const unit of ['mintcli', 'mintcli-antigravity', 'mintcli-cli-autoupdate']) {
    const config = read(unit + '.service');
    assert.match(config, /^Slice=mintcli\.slice$/m);
    assert.match(config, /^MemoryMax=infinity$/m);
    assert.match(config, /^MemoryHigh=infinity$/m);
    assert.match(config, /^MemorySwapMax=infinity$/m);
  }
});
