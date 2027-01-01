import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { connectionService } from '../connections.service.js';

test('Codex uses the requested subscription for a single small stateless completion and never falls back to API keys', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-window-test-'));
  const env = { CODEX_CONNECTIONS_ROOT: root, MINTCLI_EGRESS_ROOT: path.join(root, 'egress') };
  const previous = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'selected');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { account_id: 'workspace', access_token: 'fixture-token' } }));
  fs.writeFileSync(path.join(root, 'store.json'), JSON.stringify({ activeId: 'paid', connections: [
    { id: 'paid', kind: 'api', home, apiKey: 'fixture-key' }, { id: 'selected', kind: 'chatgpt', home },
  ] }));
  const requests: { url: string; init: RequestInit }[] = [];
  let reply = () => new Response('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.includes('/models?')) return Response.json({ models: [
      { slug: 'gpt-test-spark-mini', visibility: 'list' }, { slug: 'gpt-test', visibility: 'list' },
      { slug: 'gpt-test-mini', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'low' }] },
    ] });
    requests.push({ url, init });
    return reply();
  });
  const signal = new AbortController().signal;
  for (const id of ['paid', 'api:paid', 'api:selected', 'missing', '']) {
    await assert.rejects(connectionService.startQuotaWindow(id, signal));
  }
  await assert.rejects(connectionService.startQuotaWindow('selected', AbortSignal.abort()));
  await connectionService.startQuotaWindow('selected', signal);
  assert.equal(connectionService.list().activeId, 'paid');
  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
  assert.equal(init.redirect, 'error');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('Authorization'), 'Bearer fixture-token');
  assert.equal(headers.get('ChatGPT-Account-Id'), 'workspace');
  assert.deepEqual(JSON.parse(String(init.body)), {
    model: 'gpt-test-mini', instructions: 'Reply 1.', store: false, stream: true,
    input: [{ role: 'user', content: [{ type: 'input_text', text: '1' }] }], reasoning: { effort: 'low' },
  });
  for (const response of [
    new Response('fixture-token', { status: 401 }),
    new Response('data: {"type":"response.failed","error":"fixture-token"}\n'),
    new Response('data: {"type":"response.created"}\n'),
  ]) {
    reply = () => response;
    await assert.rejects(connectionService.startQuotaWindow('selected', signal), { message: 'Codex 额度窗口启动失败' });
  }
  assert.equal(requests.length, 4);
});
