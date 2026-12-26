import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/** Runs the generator as if this version of systemd were installed, and returns a reader for the settings of a unit. */
function generate(t, systemdVersion) {
  const dir = mkdtempSync(join(tmpdir(), 'mintcli-generator-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'systemctl'), `#!/bin/sh\necho "systemd ${systemdVersion} (${systemdVersion}.9-1)"\necho "+PAM +AUDIT"\n`, { mode: 0o755 });
  execFileSync('sh', [generator, dir], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  return unit => readFileSync(join(dir, unit + '.d', 'zzzzzz-shared-memory.conf'), 'utf8');
}

test('the slice limits everything together, tasks get five sixths of it, and the services are guaranteed the rest', { skip: process.platform !== 'linux' }, t => {
  const read = generate(t, 257);
  const budget = Number(/^MemoryMax=(\d+)M$/m.exec(read('mintcli.slice'))[1]);
  const tasks = Math.floor(budget * 5 / 6);
  const reserve = Math.floor((budget - tasks) / 2);
  for (const unit of ['mintcli', 'mintcli-antigravity', 'mintcli-cli-autoupdate']) {
    const config = read(unit + '.service');
    assert.match(config, /^Slice=mintcli\.slice$/m);
    assert.match(config, /^MemoryMax=infinity$/m);
    assert.match(config, /^MemoryHigh=infinity$/m);
    assert.match(config, /^MemorySwapMax=infinity$/m);
  }
  // These two keep the tasks they start apart from themselves. The updater is a task itself.
  for (const unit of ['mintcli', 'mintcli-antigravity']) {
    const config = read(unit + '.service');
    assert.match(config, new RegExp(`^Environment=MINTCLI_TASK_MEMORY_MAX=${tasks}M$`, 'm'));
    assert.match(config, /^Delegate=memory pids$/m);
    assert.match(config, /^DelegateSubgroup=main$/m);
    assert.match(config, new RegExp(`^MemoryMin=${reserve}M$`, 'm'));
    assert.match(config, new RegExp(`^ExecStartPre=-/bin/sh -c '.*/mintcli\\.slice/%n && .* && echo ${reserve}M >main/memory\\.min'$`, 'm'));
  }
  assert.doesNotMatch(read('mintcli-cli-autoupdate.service'), /Delegate|MemoryMin|ExecStartPre|TASK_MEMORY/);
});

test('before systemd 254 only the slice has a limit', { skip: process.platform !== 'linux' }, t => {
  const read = generate(t, 252);
  assert.match(read('mintcli.slice'), /^MemoryMax=\d+M$/m);
  assert.match(read('mintcli.service'), /^Slice=mintcli\.slice$/m);
  // There the service would not even start with the groups prepared.
  assert.doesNotMatch(read('mintcli.service'), /Delegate|MemoryMin|ExecStartPre|TASK_MEMORY/);
});
