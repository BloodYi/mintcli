import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, promises, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { spawnTerminal } from '@/shared/terminal.js';

import { startTaskIsolation } from '../task-isolation.service.js';

/** Plain files in place of the kernel's: what the server writes there can be read back. */
function fakeKernel(t: TestContext, group: string, pids: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'task-isolation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cgroupRoot = path.join(root, 'cgroup');
  const procRoot = path.join(root, 'proc');
  mkdirSync(path.join(cgroupRoot, group), { recursive: true });
  mkdirSync(path.join(procRoot, 'self'), { recursive: true });
  writeFileSync(path.join(procRoot, 'self/cgroup'), `0::${group}\n`);
  writeFileSync(path.join(cgroupRoot, group, 'cgroup.procs'), `${pids.join('\n')}\n`);
  for (const pid of pids) {
    mkdirSync(path.join(procRoot, pid));
    writeFileSync(path.join(procRoot, pid, 'oom_score_adj'), '0');
  }
  return { cgroupRoot, procRoot, unit: path.join(cgroupRoot, path.dirname(group)) };
}

test('processes the server started move to a group with a limit, the server stays', { skip: process.platform !== 'linux' }, async t => {
  const own = String(process.pid);
  const kernel = fakeKernel(t, '/mintcli.slice/mintcli.service/main', [own, '41']);
  const stop = await startTaskIsolation({ ...kernel, memoryMax: '10240M' });
  assert.ok(stop);
  t.after(stop);

  assert.equal(readFileSync(path.join(kernel.unit, 'cgroup.subtree_control'), 'utf8'), '+memory +pids');
  assert.equal(readFileSync(path.join(kernel.unit, 'tasks/memory.max'), 'utf8'), '10240M');
  assert.equal(readFileSync(path.join(kernel.unit, 'tasks/cgroup.procs'), 'utf8'), '41');
  assert.equal(readFileSync(path.join(kernel.procRoot, '41/oom_score_adj'), 'utf8'), '1000');
  assert.equal(readFileSync(path.join(kernel.procRoot, own, 'oom_score_adj'), 'utf8'), '0');
});

const waysToStart = {
  'a process': () => once(spawn(process.execPath, ['-e', '']), 'exit'),
  'a terminal': () => new Promise(resolve => { spawnTerminal(process.execPath, ['-e', ''], {}).onExit(resolve); }),
};
for (const [name, start] of Object.entries(waysToStart)) {
  test(`${name} started later is moved at once, without waiting for the timer`, { skip: process.platform !== 'linux' }, async t => {
    const kernel = fakeKernel(t, '/mintcli.slice/mintcli.service/main', [String(process.pid)]);
    const stop = await startTaskIsolation({ ...kernel, memoryMax: '1G' });
    assert.ok(stop);
    t.after(stop);
    const warn = t.mock.method(console, 'warn', () => undefined);
    const moved = path.join(kernel.unit, 'tasks/cgroup.procs');
    assert.equal(existsSync(moved), false);

    // A process that has ended is still in the list when the server reads it: nothing may go wrong.
    writeFileSync(path.join(kernel.unit, 'main/cgroup.procs'), `${process.pid}\n42\n43\n`);
    mkdirSync(path.join(kernel.procRoot, '43'));
    writeFileSync(path.join(kernel.procRoot, '43/oom_score_adj'), '0');
    await start();
    assert.equal(readFileSync(path.join(kernel.procRoot, '43/oom_score_adj'), 'utf8'), '1000');
    assert.equal(readFileSync(moved, 'utf8'), '43');
    assert.equal(warn.mock.callCount(), 0);
  });
}

/** Lets a test decide what happens when a process joins the group for tasks. */
function onJoin(t: TestContext, kernel: ReturnType<typeof fakeKernel>, joins: (pid: string) => void) {
  const write = promises.writeFile;
  t.mock.method(promises, 'writeFile', async (...args: Parameters<typeof write>) => {
    if (args[0] === path.join(kernel.unit, 'tasks/cgroup.procs')) joins(String(args[1]));
    return write(...args);
  });
}

test('a process that another one starts before it is moved does not stay behind', { skip: process.platform !== 'linux' }, async t => {
  const kernel = fakeKernel(t, '/mintcli.slice/mintcli.service/main', ['41', '42']);
  const listed = path.join(kernel.unit, 'main/cgroup.procs');
  writeFileSync(listed, '41\n');
  const joined: string[] = [];
  onJoin(t, kernel, pid => {
    joined.push(pid);
    writeFileSync(listed, pid === '41' ? '42\n' : '');
  });
  const stop = await startTaskIsolation({ ...kernel, memoryMax: '1G' });
  assert.ok(stop);
  t.after(stop);
  assert.deepEqual(joined, ['41', '42']);
  assert.equal(readFileSync(path.join(kernel.procRoot, '42/oom_score_adj'), 'utf8'), '1000');
});

test('a process that systemd puts into a group of its own is left to systemd', { skip: process.platform !== 'linux' }, async t => {
  const kernel = fakeKernel(t, '/mintcli.slice/mintcli.service/main', ['41', '42']);
  writeFileSync(path.join(kernel.procRoot, '41/comm'), 'node\n');
  writeFileSync(path.join(kernel.procRoot, '42/comm'), 'systemd-run\n');
  const joined: string[] = [];
  onJoin(t, kernel, pid => { joined.push(pid); });
  const stop = await startTaskIsolation({ ...kernel, memoryMax: '1G' });
  assert.ok(stop);
  t.after(stop);
  assert.deepEqual(joined, ['41']);
  assert.equal(readFileSync(path.join(kernel.procRoot, '42/oom_score_adj'), 'utf8'), '1000');
});

test('processes that cannot be moved are reported once, and the others still move', { skip: process.platform !== 'linux' }, async t => {
  const kernel = fakeKernel(t, '/mintcli.slice/mintcli.service/main', ['41', '42', '43']);
  onJoin(t, kernel, pid => {
    if (pid !== '43') throw Object.assign(new Error('EBUSY: resource busy or locked, write'), { code: 'EBUSY' });
  });
  const warn = t.mock.method(console, 'warn', () => undefined);
  const stop = await startTaskIsolation({ ...kernel, memoryMax: '1G' });
  assert.ok(stop);
  t.after(stop);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[WARN] A task shares the memory limit of the server:', 'EBUSY: resource busy or locked, write'],
  ]);
  assert.equal(readFileSync(path.join(kernel.unit, 'tasks/cgroup.procs'), 'utf8'), '43');
});

test('without the systemd setup nothing is written', { skip: process.platform !== 'linux' }, async t => {
  const delegated = fakeKernel(t, '/mintcli.slice/mintcli.service/main', ['41']);
  assert.equal(await startTaskIsolation({ ...delegated, memoryMax: '' }), null);
  // systemd before 254 ignores DelegateSubgroup, so the server runs directly in the service's group.
  const old = fakeKernel(t, '/mintcli.slice/mintcli.service', ['41']);
  t.mock.method(console, 'warn', () => undefined);
  assert.equal(await startTaskIsolation({ ...old, memoryMax: '10240M' }), null);
  for (const kernel of [delegated, old]) {
    assert.equal(readFileSync(path.join(kernel.procRoot, '41/oom_score_adj'), 'utf8'), '0');
    assert.equal(existsSync(path.join(kernel.unit, 'tasks')), false);
    assert.equal(existsSync(path.join(kernel.unit, 'cgroup.subtree_control')), false);
  }
});
