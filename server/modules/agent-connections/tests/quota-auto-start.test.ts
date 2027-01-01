import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import express from 'express';

import { antigravityBridge } from '@/modules/antigravity/index.js';
import { claudeAccounts } from '@/modules/claude-accounts/index.js';
import { connectionService } from '@/modules/codex-connections/index.js';
import { appConfigDb, closeConnection } from '@/modules/database/index.js';
import type { AnyRecord } from '@/shared/types.js';

import { antigravityQuotaSnapshot } from '../antigravity-quota.service.js';
import { cliAccounts } from '../cli-accounts.service.js';
import { agentConnectionsRoutes } from '../connections.routes.js';
import { agentConnectionsService, quotaAutoStart } from '../connections.service.js';
import { entitlementCheck } from '../entitlement-check.service.js';
import { createQuotaAutoStart } from '../quota-auto-start.service.js';

const FIVE_HOURS = 18_000_000;
const full = { remainingPercent: 100, resetsAt: null };
const codex = { ...full, bucket: 'codex', minutes: 300, usedPercent: 0 };
const claude = { ...full, bucket: '5 小时' };
const gemini = { ...full, model: 'Gemini Models', type: 'five_hour' };
const thirdParty = { ...gemini, model: 'Claude and GPT models' };

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'quota-auto-start-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'test.db');
  t.after(() => {
    quotaAutoStart.close();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    rmSync(root, { force: true, recursive: true });
  });
  const calls: string[] = [];
  t.mock.method(connectionService, 'startQuotaWindow', async (id: string) => { calls.push('codex:' + id); });
  t.mock.method(claudeAccounts, 'startQuotaWindow', async (id: string) => { calls.push('claude:' + id); });
  t.mock.method(antigravityBridge, 'startQuotaWindow', async (id: string, model: string) => { calls.push(id + ':' + model); });
  return calls;
}

function available(id: string, windows: AnyRecord[]) {
  return { connectionId: id, status: 'available', checkedAt: Date.now(), windows };
}

test('official accounts expose independent default-off toggles and enforce boolean, login and provider checks', async t => {
  const calls = setup(t);
  t.mock.method(entitlementCheck, 'claimDaily', () => false);
  t.mock.method(cliAccounts, 'list', async () => ({ accounts: [], isOutdated: false }));
  t.mock.method(connectionService, 'list', () => ({
    activeId: 'aa', apiSelections: {}, connections: [
      { id: 'aa', kind: 'chatgpt', authorized: true },
      { id: 'api', kind: 'api', agent: 'codex', authorized: true },
      { id: 'expired', kind: 'chatgpt', authorized: true, authExpired: true },
    ],
  }));
  t.mock.method(claudeAccounts, 'list', () => ({ accounts: [{ id: 'bb', kind: 'claude', authorized: true }] }));
  t.mock.method(antigravityBridge, 'request', async () => Response.json({
    accounts: [{ id: 'cc' }, { id: 'blocked', verification_required: true, verification_blocked: true }],
  }));
  const app = express();
  app.use(express.json(), agentConnectionsRoutes);
  app.use((err: { statusCode: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.sendStatus(err.statusCode ?? 500);
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  const post = (id: string, enabled: unknown) => fetch('http://127.0.0.1:' + port + '/' + encodeURIComponent(id) + '/quota-auto-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
  });
  const catalog = async () => (await agentConnectionsService.catalog()).connections;
  const rows = await catalog();
  assert.equal(rows.find(item => item.kind === 'api')?.quotaAutoStart, undefined);
  for (const id of ['codex:aa', 'claude:bb', 'antigravity:cc']) {
    assert.deepEqual(rows.find(item => item.id === id)?.quotaAutoStart, { enabled: false });
  }
  for (const id of ['codex:api', 'api:api', 'cursor:default', 'codex:expired', 'claude:unknown', 'antigravity:blocked']) {
    assert.equal((await post(id, true)).status, 400, id);
  }
  assert.equal((await post('codex:aa', 'false')).status, 400);
  const read = t.mock.method(agentConnectionsService, 'quota', async (id: string) => available(id, [codex]));
  quotaAutoStart.start();
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(await (await post('codex:aa', true)).json(), { enabled: true });
  await setImmediate();
  assert.deepEqual(calls, ['codex:aa']);
  assert.equal(read.mock.calls[0].arguments[1], true);
  assert.equal(read.mock.calls[0].arguments[3]?.bypassSavedCache, true);
  const after = await catalog();
  assert.equal(after.find(item => item.id === 'codex:aa')?.quotaAutoStart.lastResult, 'sent');
  assert.equal(after.find(item => item.id === 'claude:bb')?.quotaAutoStart.enabled, false);
  const disabled = await (await post('codex:aa', false)).json() as { enabled: boolean };
  assert.equal(disabled.enabled, false);
});

test('server starts idle groups independently, refreshes after sending and deduplicates across restarts and toggles', async t => {
  const calls = setup(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const read = t.mock.fn(async (id: string) => available(id, id.startsWith('claude:') ? [claude]
    : id.startsWith('codex:') ? [{ ...codex, resetsAt: Math.floor((Date.now() + FIVE_HOURS) / 1000) }]
      : [gemini, thirdParty, { ...gemini, model: 'Gemini 4 Argon', type: 'weekly' }]));
  const first = createQuotaAutoStart(read);
  t.after(() => first.close());
  first.start();
  first.start();
  assert.equal(read.mock.callCount(), 0);
  for (const id of ['codex:a', 'claude:b', 'antigravity:c']) first.configure(id, true);
  first.configure('codex:a', true);
  await setImmediate();
  assert.deepEqual(calls, ['codex:a', 'claude:b', 'c:Gemini Models', 'c:Claude and GPT models']);
  assert.equal(read.mock.callCount(), 3);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(read.mock.callCount(), 6);
  assert.equal(calls.length, 4);
  first.configure('claude:b', false);
  first.configure('codex:a', false);
  first.configure('codex:a', true);
  await setImmediate();
  first.close();
  closeConnection();
  const second = createQuotaAutoStart(read);
  t.after(() => second.close());
  second.start();
  await setImmediate();
  assert.equal(second.forCatalog()('claude:b').enabled, false);
  assert.equal(second.forCatalog()('codex:a').lastResult, 'sent');
  assert.equal(calls.length, 4);
  t.mock.timers.tick(FIVE_HOURS);
  await setImmediate();
  assert.deepEqual(calls.slice(4), ['codex:a', 'c:Gemini Models', 'c:Claude and GPT models']);
});

test('skip stale, active, missing, rounded, blocked or unrelated quotas and protect weekly limits', async t => {
  const calls = setup(t);
  const now = Date.now();
  const cases: [string, AnyRecord[], AnyRecord?][] = [
    ['codex', [codex], { authExpired: true }], ['codex', [codex], { stale: true }],
    ['codex', [codex], { checkedAt: now - 300_000 }], ['codex', [codex], { cached: true }],
    ['codex', [codex], { connectionId: 'codex:other' }], ['codex', [codex], { ordinaryUsageAllowed: false }],
    ['codex', [codex], { spendControlReached: true }], ['codex', [{ ...codex, usedPercent: 0.01 }]],
    ['codex', [{ ...codex, bucket: 'spark' }]], ['codex', [{ ...codex, minutes: 10080 }]],
    ['codex', [codex, { ...codex, minutes: 10080, remainingPercent: 0 }]],
    ['claude', [claude], { status: 'unavailable' }], ['claude', []],
    ['claude', [{ ...claude, remainingPercent: 99.99 }]], ['claude', [{ ...claude, remainingPercent: null }]],
    ['claude', [{ ...claude, resetsAt: now / 1000 + 500 }]],
    ['claude', [claude, { bucket: '7 天 (all models)', remainingPercent: 0 }]],
    ['claude', [claude, { bucket: '7 天 (Claude Haiku 4.5 only)', remainingPercent: 0 }]],
    ['codex', [{ ...codex, limitId: 'other' }]],
    ['antigravity', [gemini], { status: 'managed' }], ['antigravity', [{ ...gemini, payg: true }]],
    ['antigravity', [{ ...gemini, model: 'unrecognized' }]],
    ['antigravity', antigravityQuotaSnapshot({ timestamp: now / 1000, quotas: [
      { ...gemini, percentage: 100, remaining_fraction: 0.9998 },
    ] }).windows],
  ];
  const service = createQuotaAutoStart(async id => {
    const [, windows, extra] = cases[Number(id.split(':')[1])];
    return { ...available(id, windows), ...extra };
  });
  t.after(() => service.close());
  service.start();
  cases.forEach(([provider], i) => service.configure(provider + ':' + i, true));
  await setImmediate();
  assert.deepEqual(calls, []);
  cases.push(['antigravity', [gemini, thirdParty, { ...gemini, type: 'weekly', remainingPercent: 0 }]]);
  service.configure('antigravity:' + (cases.length - 1), true);
  await setImmediate();
  assert.deepEqual(calls, [(cases.length - 1) + ':Claude and GPT models']);
});

test('a late read after disable or shutdown cannot send, and a pending send is aborted', async t => {
  const calls = setup(t);
  const service = createQuotaAutoStart(async id => available(id, [codex]));
  t.after(() => service.close());
  service.start();
  service.configure('codex:a', true);
  service.configure('codex:a', false);
  service.configure('codex:b', true);
  service.close();
  await setImmediate();
  assert.deepEqual(calls, []);
  let aborted = false;
  t.mock.method(connectionService, 'startQuotaWindow', async (_id: string, signal: AbortSignal) =>
    new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('secret')); })));
  service.start();
  await setImmediate();
  assert.equal(service.forCatalog()('codex:b').lastResult, 'pending');
  service.configure('codex:b', false);
  await setImmediate();
  assert.equal(aborted, true);
  assert.equal(service.forCatalog()('codex:b').lastResult, 'failed');
  assert.ok(!JSON.stringify(service.forCatalog()('codex:b')).includes('secret'));
});

test('overlapping pollers and ambiguous send failures keep a single durable claim per window', async t => {
  setup(t);
  const send = t.mock.method(claudeAccounts, 'startQuotaWindow', async () => { throw new Error('dropped response'); });
  const read = async (id: string) => available(id, [claude]);
  const first = createQuotaAutoStart(read);
  const second = createQuotaAutoStart(read);
  t.after(() => { first.close(); second.close(); });
  first.configure('claude:a', true);
  first.start();
  second.start();
  await setImmediate();
  assert.equal(send.mock.callCount(), 1);
  assert.equal(first.forCatalog()('claude:a').lastResult, 'failed');
});

test('corrupted settings and a replaced account never authorize background use', async t => {
  const calls = setup(t);
  const read = t.mock.fn(async (id: string) => available(id, [{ ...codex, limitId: 'codex', bucket: 'ChatGPT' }]));
  const service = createQuotaAutoStart(read, async () => 'new@example.test');
  t.after(() => service.close());
  service.configure('codex:a', true, 'old@example.test');
  service.start();
  await setImmediate();
  assert.equal(service.forCatalog()('codex:a', 'new@example.test').enabled, false);
  assert.deepEqual(calls, []);
  service.configure('codex:a', false);
  service.configure('codex:a', true, 'new@example.test');
  await setImmediate();
  assert.deepEqual(calls, ['codex:a']);
  service.close();
  for (const raw of ['{', 'null', '{"codex:a":{"enabled":true,"identity":""}}']) {
    appConfigDb.set('agent_quota_auto_start_v1', raw);
    service.start();
    assert.equal(service.forCatalog()('codex:a').enabled, false);
    assert.throws(() => service.configure('codex:a', true));
    service.close();
  }
  assert.equal(read.mock.callCount(), 2);
});

test('waits for the reported reset instead of repeatedly polling an active window', async t => {
  const calls = setup(t);
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: started });
  const reset = started + 120 * 60_000;
  const read = t.mock.fn(async (id: string) => available(id,
    [Date.now() < reset ? { ...codex, remainingPercent: 75, resetsAt: reset / 1000 } : codex]));
  const service = createQuotaAutoStart(read);
  t.after(() => service.close());
  service.start();
  service.configure('codex:a', true);
  await setImmediate();
  t.mock.timers.tick(119 * 60_000);
  await setImmediate();
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.deepEqual(calls, ['codex:a']);
});
