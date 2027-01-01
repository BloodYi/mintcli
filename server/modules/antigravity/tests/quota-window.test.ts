import test from 'node:test';
import assert from 'node:assert/strict';

import { createAntigravityBridge } from '../antigravity.service.js';

test('background quota requests stay on the specified AGY account without switching or creating a chat', async () => {
  const calls: string[] = [];
  const { signal } = new AbortController();
  const bridge = createAntigravityBridge({ credentialsFile: '/not-present', fetch: async (url, init) => {
    const { pathname, search } = new URL(String(url));
    if (pathname === '/api/login') return new Response('{}', { headers: { 'set-cookie': 'agy_session=fixture' } });
    calls.push(pathname + search);
    assert.equal(init?.signal, signal);
    assert.equal(new Headers(init?.headers).get('Cookie'), 'agy_session=fixture');
    if (init?.method === 'GET') return Response.json({ account_id: 'other' });
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body, { account_id: 'other', group: 'Claude and GPT models' });
    return Response.json({ ok: true, ...body });
  } });
  await bridge.quotaForAccount('other', true, { includeCredits: false, signal });
  await bridge.startQuotaWindow('other', 'Claude and GPT models', signal);
  await assert.rejects(bridge.request('POST', '/api/internal/quota-window'), { code: 'INVALID_ANTIGRAVITY_PATH' });
  assert.deepEqual(calls, ['/api/accounts/other/quota?force=true&credits=false', '/api/internal/quota-window']);
});

test('rejects invalid groups, cancellations, unconfirmed sends and upstream account mismatches', async () => {
  const responses = [
    Response.json({ ok: true, account_id: 'wrong', group: 'Gemini Models' }),
    Response.json({ ok: true, account_id: 'a', group: 'Claude and GPT models' }),
    new Response('sensitive sample upstream failure', { status: 500 }),
    new Response('sensitive invalid JSON'),
  ];
  let sent = 0;
  const bridge = createAntigravityBridge({ credentialsFile: '/not-present', fetch: async url => {
    if (String(url).endsWith('/api/login')) return new Response('{}', { headers: { 'set-cookie': 'agy_session=fixture' } });
    return responses[sent++];
  } });
  const { signal } = new AbortController();
  await assert.rejects(bridge.startQuotaWindow('../bad', 'Gemini Models', signal));
  await assert.rejects(bridge.startQuotaWindow('a', 'Gemini 4 Argon', signal));
  await assert.rejects(bridge.startQuotaWindow('a', 'Gemini Models', AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(sent, 0);
  for (let i = 0; i < responses.length; ++i) {
    await assert.rejects(bridge.startQuotaWindow('a', 'Gemini Models', signal), {
      code: 'AGY_QUOTA_WINDOW_FAILED', message: 'Antigravity 未确认启动额度窗口。',
    });
  }
  assert.equal(sent, responses.length);
});
