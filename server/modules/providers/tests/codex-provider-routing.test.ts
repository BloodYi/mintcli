import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { zstdDecompressSync } from 'node:zlib';

import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

function reply(index: number) {
  const item = {
    id: 'msg_' + index, type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'reply ' + index, annotations: [] }],
  };
  const response = {
    id: 'resp_' + index, object: 'response', created_at: 1, status: 'completed', model: 'actual-model',
    output: [item], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
  };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'reply ' + index },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

// Exercise the real protocol, provider checks and disk format. Only the model
// endpoint and credentials are synthetic. Each turn starts a new app server.
async function checkRouting(t: TestContext, kind: 'api' | 'chatgpt') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mintcli-codex-routing-'));
  const home = path.join(root, '.codex');
  const appId = 'test-routing';
  const env = {
    HOME: root, USERPROFILE: root, CODEX_CONNECTIONS_ROOT: root, MINTCLI_EGRESS_ROOT: path.join(root, 'egress'),
  };
  const before = { ...process.env };
  Object.assign(process.env, env);
  t.after(async () => {
    await codexRuntime.abort(appId);
    for (const key of Object.keys(env)) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await mkdir(home);
  const configPath = path.join(home, 'config.toml');
  const config = 'chatgpt_base_url="http://127.0.0.1:1"\n[features]\napps=false\nplugins=false\n';
  const defaultConfig = (provider: string) => `model_provider="${provider}"\n` + config
    + `[model_providers.${provider}]\nname="${provider}"\nbase_url="http://127.0.0.1:1"\nwire_api="responses"\n`;
  const chatgpt = kind === 'chatgpt';
  await writeFile(configPath, chatgpt ? config : defaultConfig('local'));
  const connection = {
    id: chatgpt ? 'default' : 'test-api', kind, name: 'Test connection', home, model: 'gpt-5.4',
    protocol: 'responses', agent: 'codex', apiKey: 'fixture-secret',
    baseUrl: chatgpt ? 'https://chatgpt.com/backend-api/codex' : 'https://1.1.1.1/v1',
  };
  const authPath = path.join(home, 'auth.json');
  let originalAuth: string | undefined;
  if (chatgpt) {
    const claims = Buffer.from(JSON.stringify({
      email: 'test@example.invalid',
      'https://api.openai.com/auth': { chatgpt_account_id: 'test-account', chatgpt_plan_type: 'pro' },
    })).toString('base64url');
    originalAuth = JSON.stringify({
      last_refresh: '2099-01-01T00:00:00Z',
      tokens: {
        id_token: `header.${claims}.signature`, access_token: connection.apiKey,
        refresh_token: 'fixture-refresh', account_id: 'test-account',
      },
    });
    await writeFile(authPath, originalAuth);
  } else {
    await writeFile(path.join(root, 'store.json'), JSON.stringify({ activeId: connection.id, connections: [connection] }));
  }

  const calls: { url: string; auth: string | null; body: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (new URL(url).pathname.endsWith('/models')) return Response.json({ data: [{ id: connection.model }] });
    const headers = new Headers(init?.headers);
    // ChatGPT can compress the native request. Decode only at the fake upstream.
    const bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
    const body = (headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(bytes) : bytes).toString('utf8');
    calls.push({ url, auth: headers.get('authorization'), body });
    return reply(calls.length);
  });
  let threadId: string | null = null;
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => threadId,
    resolveResumeModel: async () => connection.model,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: connection.model }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };
  const created: string[] = [];
  const runTurn = async (prompt: string) => {
    const messages: any[] = [];
    await codexRuntime.run(prompt, { cwd: root, sessionId: appId, connectionId: connection.id }, {
      isWebSocketWriter: true, send: row => messages.push(row), setSessionId: id => created.push(id),
    }, context);
    assert.deepEqual(messages.filter(row => row.kind === 'error'), []);
    assert.deepEqual(messages.filter(row => row.kind === 'complete').map(row => row.exitCode), [0]);
    assert.ok(!JSON.stringify(messages).includes(connection.apiKey));
  };
  await runTurn('first synthetic message');
  assert.equal(created.length, 1);
  threadId = created[0];
  const files = await readdir(path.join(home, 'sessions'), { recursive: true });
  const rollout = files.find(file => file.endsWith(threadId + '.jsonl'));
  assert.ok(rollout);
  const filename = path.join(home, 'sessions', rollout);
  const metadata = (await readFile(filename, 'utf8')).split('\n')[0];
  assert.equal(JSON.parse(metadata).payload.model_provider, 'openai');
  // The user's default may change after the first turn. A resume must still
  // reach the saved provider, including on the bundled 0.160 app server.
  const changedDefault = defaultConfig('other');
  await writeFile(configPath, changedDefault);
  await runTurn('second synthetic message');
  assert.equal(await readFile(configPath, 'utf8'), changedDefault);
  assert.deepEqual(created, [threadId]);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.url === connection.baseUrl + '/responses' && call.auth === 'Bearer ' + connection.apiKey));
  assert.ok(calls[1].body.includes('first synthetic message'));
  assert.ok(calls[1].body.includes('second synthetic message'));
  assert.equal((await readFile(filename, 'utf8')).split('\n')[0], metadata);
  // The stored provider of a past, per-session relay must still work
  // after its original process, port and configuration are gone.
  threadId = '01a02a80-dfb9-7882-8013-00e41955e656';
  const date = '2026-08-22T20:24:44.000Z';
  const legacyDir = path.join(home, 'sessions', '2026', '08', '22');
  await mkdir(legacyDir, { recursive: true });
  const historical = path.join(legacyDir, `rollout-2026-08-22T20-24-44-${threadId}.jsonl`);
  const original = [
    { type: 'session_meta', payload: {
      id: threadId, timestamp: date, cwd: root, originator: chatgpt ? 'mintcli' : 'codex_sdk_ts',
      cli_version: '0.160.1', source: chatgpt ? 'vscode' : 'exec', model_provider: 'workspace_monitor',
    } },
    { type: 'response_item', payload: {
      type: 'message', role: 'user', content: [{ type: 'input_text', text: 'past question' }],
    } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'past question' } },
  ].map(row => JSON.stringify({ timestamp: date, ...row })).join('\n') + '\n';
  await writeFile(historical, original);
  await runTurn('resume existing relay');
  assert.equal(created.length, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].body.includes('past question') && calls[2].body.includes('resume existing relay'));
  assert.equal(calls[2].auth, 'Bearer ' + connection.apiKey);
  assert.ok((await readFile(historical, 'utf8')).startsWith(original));
  if (originalAuth) assert.equal(await readFile(authPath, 'utf8'), originalAuth);

  const records = await readFile(path.join(root, '.mintcli', 'token-monitor', appId + '.jsonl'), 'utf8');
  assert.ok(records.includes('actual-model'));
  assert.ok(!records.includes(connection.apiKey) && !records.includes('synthetic message'));
}

for (const kind of ['api', 'chatgpt'] as const) {
  test(`native Codex resumes through a fresh ${kind} relay with one authorized request per turn`, {
    timeout: 45_000, concurrency: false,
  }, t => checkRouting(t, kind));
}

test('a missing API credential stops both model discovery and the turn', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mintcli-codex-no-key-'));
  const previous = process.env.CODEX_CONNECTIONS_ROOT;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_CONNECTIONS_ROOT;
    else process.env.CODEX_CONNECTIONS_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  });
  process.env.CODEX_CONNECTIONS_ROOT = root;
  const item = {
    id: 'no-key', kind: 'api', name: 'Missing key', home: root, model: 'gpt-5.4',
    protocol: 'responses', agent: 'codex', baseUrl: 'https://1.1.1.1/v1',
  };
  await writeFile(path.join(root, 'store.json'), JSON.stringify({ activeId: item.id, connections: [item] }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const messages: any[] = [];
  await codexRuntime.run('do not send', { sessionId: 'invalid-key', cwd: root }, {
    isWebSocketWriter: true, send: row => messages.push(row),
  }, {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => item.model,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: item.model }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(messages.filter(row => row.kind === 'error').map(row => row.content), ['请先为当前 API 连接配置密钥。']);
  assert.deepEqual(messages.filter(row => row.kind === 'complete').map(row => row.exitCode), [1]);
});
