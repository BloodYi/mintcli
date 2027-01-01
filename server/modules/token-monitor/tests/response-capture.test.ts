import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { startResponseCapture, readResponseCapture } from '../response-capture.service.js';

test('relay forwards GET models and its query while rejecting other routes and methods', async () => {
  const calls: string[] = [];
  const upstream = createServer((req, res) => {
    calls.push(req.url!);
    assert.equal(req.headers.authorization, 'Bearer test-model-auth');
    res.setHeader('content-type', 'application/json');
    res.end('{"models":[{"slug":"test-model"}]}');
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const capture = await startResponseCapture(`http://127.0.0.1:${(upstream.address() as { port: number }).port}/backend`, undefined);
  try {
    const response = await fetch(capture.baseUrl + '/models?client_version=0.160.1', { headers: { Authorization: 'Bearer test-model-auth' } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { models: [{ slug: 'test-model' }] });
    for (const suffix of ['/models/other', '/models-elsewhere', '/unrelated']) {
      assert.equal((await fetch(capture.baseUrl + suffix)).status, 404);
    }
    assert.equal((await fetch(capture.baseUrl + '/models', { method: 'POST' })).status, 404);
    assert.deepEqual(calls, ['/backend/models?client_version=0.160.1']);
  } finally {
    await capture.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

test('relay forwards Codex image POSTs with their credentials and bytes without recording image results', async () => {
  const sessionId = randomUUID();
  const input = JSON.stringify({ model: 'gpt-image-2', prompt: 'private prompt' });
  const output = JSON.stringify({ object: 'response', id: 'image-not-a-chat-response', data: [{ b64_json: 'image-bytes' }] });
  const calls: string[] = [];
  const upstream = createServer(async (req, res) => {
    calls.push(req.url!);
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, 'Bearer image-test-auth');
    assert.equal(req.headers['chatgpt-account-id'], 'test-workspace');
    assert.equal(req.headers['x-codex-image-turn-id'], 'test-turn');
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.equal(body, input);
    res.writeHead(200, { 'content-type': 'application/json', 'x-codex-imagegen-request-id': 'test-request' });
    res.end(output);
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const capture = await startResponseCapture(`http://127.0.0.1:${(upstream.address() as { port: number }).port}/backend`, sessionId);
  try {
    const request = {
      method: 'POST',
      headers: {
        authorization: 'Bearer image-test-auth',
        'chatgpt-account-id': 'test-workspace',
        'x-codex-image-turn-id': 'test-turn',
        'content-type': 'application/json',
      },
      body: input,
    };
    for (const suffix of ['/images/generations', '/images/edits?client=test']) {
      const response = await fetch(capture.baseUrl + suffix, request);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-codex-imagegen-request-id'), 'test-request');
      assert.equal(await response.text(), output);
    }
    assert.equal((await fetch(capture.baseUrl + '/images/generations')).status, 404);
    assert.equal((await fetch(capture.baseUrl + '/images/edits/extra', request)).status, 404);
    assert.deepEqual(calls, ['/backend/images/generations', '/backend/images/edits?client=test']);
    assert.deepEqual((await readResponseCapture(sessionId)).map(record => record.kind), ['turn']);
  } finally {
    await capture.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(path.join(os.homedir(), '.mintcli/token-monitor', sessionId + '.jsonl'), { force: true });
  }
});

test('Responses relay preserves split SSE bytes and auth while recording only response metadata', async () => {
  const sessionId = randomUUID();
  const events = [
    { type: 'response.created', response: { id: 'resp1', model: 'actual-model', private: 'must-not-store' } },
    { type: 'response.output_text.delta', delta: '你好' },
    { type: 'response.completed', response: { id: 'resp1', output: [{ id: 'msg1', content: 'must-not-store' }] } },
  ].map(value => 'data: ' + JSON.stringify(value) + '\r\n\r\n').join('');
  const upstream = createServer(async (req, res) => {
    assert.ok(['/v1/responses', '/v1/responses/compact', '/v1/responses/input_tokens'].includes(req.url!));
    assert.equal(req.headers.authorization, 'Bearer private-key');
    let body = ''; for await (const chunk of req) body += chunk;
    assert.equal(JSON.parse(body).model, 'requested-alias');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const bytes = Buffer.from(events);
    for (let index = 0; index < bytes.length; index += 7) res.write(bytes.subarray(index, index + 7));
    res.end();
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const address = upstream.address() as { port: number };
  const capture = await startResponseCapture(`http://127.0.0.1:${address.port}/v1`, sessionId);
  try {
    const result = await fetch(capture.baseUrl + '/responses', { method: 'POST', headers: { Authorization: 'Bearer private-key' }, body: JSON.stringify({ model: 'requested-alias' }) });
    assert.equal(await result.text(), events);
    const records = await readResponseCapture(sessionId);
    assert.equal(records.at(-1)?.model, 'actual-model');
    assert.deepEqual(records.at(-1)?.itemIds, ['msg1']);
    assert.ok(!JSON.stringify(records).includes('private-key'));
    assert.ok(!JSON.stringify(records).includes('must-not-store'));
    for (const suffix of ['/responses/compact', '/responses/input_tokens']) {
      const compact = await fetch(capture.baseUrl + suffix, { method: 'POST', headers: { Authorization: 'Bearer private-key' }, body: JSON.stringify({ model: 'requested-alias' }) });
      assert.equal(await compact.text(), events);
    }
    assert.equal((await fetch(capture.baseUrl + '/elsewhere')).status, 404);
    assert.equal((await fetch(capture.baseUrl.replace(/\/[^/]+$/, '/wrong') + '/responses')).status, 404);
  } finally {
    await capture.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(path.join(os.homedir(), '.mintcli/token-monitor', sessionId + '.jsonl'), { force: true });
  }
});

test('capture joins actual HTTP model to native reply and clears older model on an unreported response', async () => {
  const { createTokenMonitorService } = await import('../token-monitor.service.js');
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-capture-'));
  const sessionId = randomUUID();
  const upstream = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ object: 'response', id: 'resp', model: 'real-returned', output: [{ id: 'msg' }] })); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const capture = await startResponseCapture(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`, sessionId);
  const file = path.join(directory, 'session.jsonl');
  try {
    await (await fetch(capture.baseUrl + '/responses', { method: 'POST', body: '{}' })).text();
    await writeFile(file, JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { role: 'assistant', id: 'msg', content: 'reply' } }));
    const service = createTokenMonitorService({ getSession: () => ({ provider: 'codex', jsonl_path: file, model: 'alias' }) as any });
    const snapshot = await service.snapshot(sessionId);
    assert.equal(snapshot.returnedModel, 'real-returned');
    assert.equal(snapshot.replies[0].model, 'real-returned');
    assert.equal(snapshot.replies[0].raw.model, 'real-returned');
    await new Promise(resolve => setTimeout(resolve, 5));
    const next = await startResponseCapture('http://127.0.0.1:1', sessionId);
    await next.close();
    assert.equal((await service.snapshot(sessionId)).returnedModel, null);
  } finally {
    await capture.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    await rm(path.join(os.homedir(), '.mintcli/token-monitor', sessionId + '.jsonl'), { force: true });
  }
});


test('a later compatible reply without model never inherits a completed native turn label', async () => {
  const { createTokenMonitorService } = await import('../token-monitor.service.js');
  const { mkdtemp, writeFile, mkdir } = await import('node:fs/promises');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-switch-'));
  const sessionId = randomUUID();
  const metadata = path.join(os.homedir(), '.mintcli/token-monitor', sessionId + '.jsonl');
  const file = path.join(directory, 'session.jsonl');
  try {
    await mkdir(path.dirname(metadata), { recursive: true });
    await writeFile(metadata, [
      { kind: 'response', timestamp: '2026-10-30T12:00:00Z', model: 'native-model', itemIds: ['native-message'] },
      { kind: 'end', timestamp: '2026-10-30T12:00:02Z', model: null },
    ].map(value => JSON.stringify(value)).join('\n'));
    await writeFile(file, JSON.stringify({ timestamp: '2026-10-30T12:00:03Z', type: 'response_item', payload: { role: 'assistant', content: 'compatible reply without model' } }));
    const service = createTokenMonitorService({ getSession: () => ({ provider: 'codex', jsonl_path: file }) as any });
    const result = await service.snapshot(sessionId);
    assert.equal(result.returnedModel, null);
    assert.equal(result.replies[0].model, null);
  } finally { await rm(directory, { recursive: true, force: true }); await rm(metadata, { force: true }); }
});

for (const format of ['sse', 'json'] as const) {
  test(`response capture detects ${format} when upstream omits Content-Type`, async () => {
    const sessionId = randomUUID();
    const response = { object: 'response', id: 'headerless', model: 'actual-headerless-model', output: [] };
    const body = format === 'sse' ? 'data: ' + JSON.stringify({ type: 'response.created', response }) + '\n\n' : JSON.stringify(response);
    const upstream = createServer((_req, res) => {
      res.writeHead(200);
      res.write(body.slice(0, 2));
      setTimeout(() => res.end(body.slice(2)), 10);
    });
    upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
    const capture = await startResponseCapture(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`, sessionId);
    try {
      const result = await fetch(capture.baseUrl + '/responses', { method: 'POST', body: '{}' });
      assert.equal(result.headers.get('content-type'), null);
      assert.equal(await result.text(), body);
      assert.equal((await readResponseCapture(sessionId)).at(-1)?.model, 'actual-headerless-model');
    } finally {
      await capture.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
      await rm(path.join(os.homedir(), '.mintcli/token-monitor', sessionId + '.jsonl'), { force: true });
    }
  });
}

test('output item events retain exact model association when completed payload is oversized', async () => {
  const sessionId = randomUUID();
  const upstream = createServer((_req, res) => {
    res.setHeader('content-type', 'text/event-stream');
    res.write('data: ' + JSON.stringify({ type: 'response.created', response: { id: 'resp-large', model: 'real-large' } }) + '\n\n');
    res.write('data: ' + JSON.stringify({ type: 'response.output_item.added', item: { id: 'msg-large', content: 'private' } }) + '\n\n');
    res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'resp-large', model: 'real-large', content: 'x'.repeat(5 * 1024 * 1024) } }) + '\n\n');
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const capture = await startResponseCapture(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`, sessionId);
  try {
    await (await fetch(capture.baseUrl + '/responses', { method: 'POST', body: '{}' })).arrayBuffer();
    const records = await readResponseCapture(sessionId);
    assert.ok(records.some(record => record.model === 'real-large' && record.itemIds?.includes('msg-large')));
    assert.ok(!JSON.stringify(records).includes('private'));
  } finally {
    await capture.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(path.join(os.homedir(), '.mintcli/token-monitor', sessionId + '.jsonl'), { force: true });
  }
});

test('the service tier a response reports prices its turn, and a later turn without one stays standard', async () => {
  const { createTokenMonitorService } = await import('../token-monitor.service.js');
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-tier-'));
  const sessionId = randomUUID();
  const upstream = createServer((_req, res) => { res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ object: 'response', id: 'resp', model: 'gpt-9', service_tier: 'priority', output: [{ id: 'msg' }] })); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const capture = await startResponseCapture(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`, sessionId);
  const file = path.join(directory, 'session.jsonl');
  const usage = (total: number) => ({ input_tokens: total - 10, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: total });
  try {
    await (await fetch(capture.baseUrl + '/responses', { method: 'POST', body: '{}' })).text();
    const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
    await writeFile(file, [
      { timestamp: at(0), type: 'turn_context', payload: { model: 'gpt-9' } },
      { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'msg', content: [] } },
      { timestamp: at(1), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage(100), total_token_usage: usage(100) } } },
      { timestamp: at(2), type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'other', content: [] } },
      { timestamp: at(2), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage(60), total_token_usage: { ...usage(160), input_tokens: 140, output_tokens: 20 } } } },
    ].map(row => JSON.stringify(row)).join('\n'));
    const service = createTokenMonitorService({
      getSession: () => ({ session_id: sessionId, provider: 'codex', jsonl_path: file, model: 'gpt-9' }) as any,
      billingTiers: async () => (_model, _prompt, serviceTier) => (serviceTier === 'priority' ? 'priority' : null),
    });
    const snapshot = await service.snapshot(sessionId);
    assert.equal(snapshot.totals.total, 160);
    assert.deepEqual(snapshot.modelUsage[0].tokens.billing, { priority: { input: 90, output: 10, cacheRead: 0, cacheWrite: 0 } });
  } finally {
    await capture.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    await rm(path.join(os.homedir(), '.mintcli/token-monitor', sessionId + '.jsonl'), { force: true });
  }
});

test('only the private Responses WebSocket probe selects SSE and never contacts the upstream', async () => {
  const { request } = await import('node:http');
  const probe = (url: string) => new Promise<number | undefined>((resolve, reject) => {
    const req = request(url, { headers: { connection: 'Upgrade', upgrade: 'websocket' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  let calls = 0;
  const capture = await startResponseCapture('https://example.invalid/v1', undefined, async () => {
    calls++;
    return Response.json({});
  });
  try {
    assert.equal(await probe(capture.baseUrl + '/responses?test=true'), 426);
    assert.equal(await probe(capture.baseUrl + '/responses/compact'), 404);
    assert.equal(await probe(capture.baseUrl + '/models'), 404);
    assert.equal(await probe(new URL('/responses', capture.baseUrl).href), 404);
    assert.equal((await fetch(capture.baseUrl + '/responses')).status, 404);
    assert.equal(calls, 0);
  } finally {
    await capture.close();
  }
});

test('API relay selects only the API credential and drops account-specific headers', async () => {
  let sent: Headers | undefined;
  const capture = await startResponseCapture('https://example.invalid/v1', undefined, async (_url, init) => {
    sent = new Headers(init?.headers);
    return Response.json({});
  }, 'selected-api-key');
  try {
    const result = await fetch(capture.baseUrl + '/responses', {
      method: 'POST', body: '{}',
      headers: { authorization: 'Bearer another-account', 'chatgpt-account-id': 'another-account', cookie: 'private=1' },
    });
    await result.text();
    assert.equal(result.status, 200);
    assert.equal(sent?.get('authorization'), 'Bearer selected-api-key');
    assert.equal(sent?.has('chatgpt-account-id'), false);
    assert.equal(sent?.has('cookie'), false);
  } finally {
    await capture.close();
  }
});
