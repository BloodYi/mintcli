import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { hostResourcesService } from '../host-resources.service.js';
import { createSystemRouter } from '../system.routes.js';
import { createSystemUpdateService } from '../system.service.js';

test('summary skips the process walk and keeps reserved filesystem blocks out of used space', context => {
  const readdir = context.mock.method(fs, 'readdirSync');
  context.mock.method(fs, 'statfsSync', () => ({ blocks: 100, bfree: 50, bavail: 40, bsize: 1024 ** 3 }));
  const summary = hostResourcesService.getSnapshot({ includeProcesses: false });
  assert.equal(readdir.mock.calls.some(call => call.arguments[0] === '/proc'), false);
  assert.deepEqual(summary.topProcesses, []);
  assert.equal(summary.disk?.totalGb, 100);
  assert.equal(summary.disk?.usedGb, 50);
  assert.equal(summary.disk?.freeGb, 40);
  assert.equal(summary.disk?.usedPercent, 55.6);
  assert.ok(summary.cpu.cores > 0);
});

test('host resources route returns summaries on request and full process information by default', async context => {
  const snapshot = context.mock.method(hostResourcesService, 'getSnapshot', () => ({ topProcesses: [] }));
  const app = express();
  app.use(createSystemRouter(createSystemUpdateService()));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    for (const search of ['?summary=true', '', '?summary=false']) {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/host-resources${search}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      await response.json();
    }
    assert.deepEqual(snapshot.mock.calls.map(call => call.arguments), [
      [{ includeProcesses: false }], [{ includeProcesses: true }], [{ includeProcesses: true }],
    ]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('detailed snapshots read arguments only for returned rows and mask sensitive flags before truncation', {
  skip: process.platform !== 'linux',
}, context => {
  const uid = process.getuid!();
  const pids = Array.from({ length: 60 }, (_, i) => String(i + 100_000));
  const read = fs.readFileSync;
  const list = fs.readdirSync;
  const link = fs.readlinkSync;
  let commands = 0;
  let directories = 0;
  context.mock.method(fs, 'readdirSync', (file: string) => file === '/proc' ? pids : list(file));
  context.mock.method(fs, 'readlinkSync', (file: string) => {
    if (file.startsWith('/proc/')) { directories++; return '/srv/work'; }
    return link(file);
  });
  context.mock.method(fs, 'readFileSync', (file: string, encoding: BufferEncoding) => {
    const entry = /^\/proc\/(\d+)\/(status|cmdline)$/.exec(file);
    if (!entry) return read(file, encoding);
    if (entry[2] === 'status') return `Name:\tnode\nUid:\t${uid}\nVmRSS:\t${Number(entry[1]) * 1024} kB\n`;
    commands++;
    return ['node', 'server.js', '--token', 'token with spaces', '--api-key=abc123', 'PASSWORD=short',
      'https://user:pass@example.org/path', '--port', '8080', ''].join('\0');
  });
  const result = hostResourcesService.getSnapshot();
  assert.equal(commands, 15);
  assert.equal(directories, 15);
  assert.deepEqual(result.topProcesses.map(p => p.pid), pids.slice(-15).reverse().map(Number));
  for (const item of result.topProcesses) {
    assert.match(item.command, /server\.js .* --port 8080/);
    assert.doesNotMatch(item.command, /token with spaces|abc123|short|user:pass/);
  }
});
