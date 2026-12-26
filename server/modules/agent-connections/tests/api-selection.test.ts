import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { agentConnectionsService } from '../connections.service.js';
import { cliAccounts, type Freshness } from '../cli-accounts.service.js';
import { antigravityBridge } from '@/modules/antigravity/index.js';
import { connectionService } from '@/modules/codex-connections/index.js';
import { sessionsService } from '@/modules/providers/index.js';

/** Three API accounts in files of their own, no agy account, and no CLI that is asked for its login. */
function setup(context: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-api-selection-'));
  const previous = { CODEX_CONNECTIONS_ROOT: process.env.CODEX_CONNECTIONS_ROOT, CLAUDE_ACCOUNTS_ROOT: process.env.CLAUDE_ACCOUNTS_ROOT, AGENT_CONNECTIONS_ROOT: process.env.AGENT_CONNECTIONS_ROOT };
  process.env.CODEX_CONNECTIONS_ROOT = root;
  process.env.CLAUDE_ACCOUNTS_ROOT = path.join(root, 'claude');
  process.env.AGENT_CONNECTIONS_ROOT = path.join(root, 'selection');
  fs.writeFileSync(path.join(root, 'store.json'), JSON.stringify({ activeId: 'codex', connections: ['codex', 'claude', 'antigravity'].map(agent => ({
    id: agent, kind: 'api', name: agent, agent, protocol: 'chat_completions', model: agent + '-model', baseUrl: 'https://1.1.1.1/v1', apiKey: 'private-' + agent, home: root,
  })) }));
  const calls = { nativeSwitches: 0, switched: [] as string[] };
  context.mock.method(antigravityBridge, 'request', async () => Response.json({ accounts: [] }));
  context.mock.method(antigravityBridge, 'switchAccount', async () => { calls.nativeSwitches++; return Response.json({ ok: true }); });
  context.mock.method(cliAccounts, 'list', async () => ({ accounts: [], isOutdated: false }));
  context.mock.method(sessionsService, 'switchSessionProvider', async (_id: string, provider: string, select: () => Promise<void>) => { calls.switched.push(provider); await select(); });
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return calls;
}

test('selecting an API dispatches the chosen engine and keeps API quota separate from native subscriptions', async context => {
  const calls = setup(context);
  for (const agent of ['codex', 'claude', 'antigravity']) {
    const result = await agentConnectionsService.select('api:' + agent, 'chat-id');
    const row = result.connections.find(item => item.id === 'api:' + agent);
    assert.equal(row?.provider, agent); assert.equal(row?.accountId, 'api:' + agent);
    assert.equal(result.activeId, 'api:' + agent);
    assert.ok(!JSON.stringify(result).includes('private-'));
    const quota = await agentConnectionsService.quota('api:' + agent, false);
    assert.ok('status' in quota && 'windows' in quota);
    assert.equal(quota.status, 'unavailable'); assert.deepEqual(quota.windows, []);
  }
  assert.deepEqual(calls.switched, ['codex', 'claude', 'antigravity']);
  assert.equal(calls.nativeSwitches, 0);
  await agentConnectionsService.select('codex:claude', 'chat-id');
  assert.equal(calls.switched.at(-1), 'claude', 'old account links resolve the actual configured engine');
  assert.equal(connectionService.apiForAgent('claude')?.id, 'claude');
});

test('only a list that asks for it can be outdated; a choice is answered with the current one, read once', async context => {
  setup(context);
  const asked: Array<Freshness | undefined> = [];
  const cursor = { id: 'cursor:default', accountId: 'default', provider: 'cursor' as const, kind: 'cursor' as const, name: 'Cursor', authorized: true, installed: true, email: undefined, current: true };
  // What was last known, and what a check finds: the login has ended or, the other way round, just begun.
  let known = [cursor], current: typeof known = [];
  context.mock.method(cliAccounts, 'list', async (freshness?: Freshness) => {
    asked.push(freshness);
    return freshness === 'known' ? { accounts: known, isOutdated: true } : { accounts: current, isOutdated: false };
  });

  const signedOut = await agentConnectionsService.select('cursor:default');
  assert.equal(signedOut.isOutdated, false);
  assert.equal(signedOut.connections.some(row => row.id === 'cursor:default'), false);
  assert.equal(signedOut.activeId, 'api:codex');
  [known, current] = [[], [cursor]];
  assert.equal((await agentConnectionsService.select('cursor:default')).activeId, 'cursor:default');
  assert.equal((await agentConnectionsService.select('api:claude')).activeId, 'api:claude');
  assert.equal((await agentConnectionsService.catalog()).isOutdated, false);
  assert.ok(asked.length === 4 && !asked.includes('known'), String(asked));

  const shown = await agentConnectionsService.catalog('known');
  assert.equal(shown.isOutdated, true);
  assert.equal(shown.connections.some(row => row.id === 'cursor:default'), false);
});
