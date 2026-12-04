import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { antigravityBridge } from '@/modules/antigravity/index.js';
import { createTokenMonitorService } from '../token-monitor.service.js';

test('Codex request timing excludes post-response tool waits and aggregates per-model usage and tok/s', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-speed-codex-'));
  const file = path.join(directory, 'codex.jsonl');
  const usage1 = {
    input_tokens: 1000,
    cached_input_tokens: 800,
    output_tokens: 150,
    reasoning_output_tokens: 0,
    total_tokens: 1150,
  };
  const usage2 = {
    input_tokens: 1500,
    cached_input_tokens: 1000,
    output_tokens: 200,
    reasoning_output_tokens: 50,
    total_tokens: 1700,
  };
  await writeFile(
    file,
    [
      { timestamp: '2026-11-25T00:00:00.000Z', type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
      { timestamp: '2026-11-25T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started' } },
      { timestamp: '2026-11-25T00:00:05.000Z', type: 'response_item', payload: { id: 'call_1', type: 'custom_tool_call', name: 'bash', model: 'gpt-6.1-sol' } },
      // Model finished at +5.0s (150 output / 5s = 30 tok/s); tool then ran for 25s until +30.0s!
      { timestamp: '2026-11-25T00:00:05.000Z', type: 'token_usage_record', payload: { usage: usage1, model: 'gpt-6.1-sol' } },
      { timestamp: '2026-11-25T00:00:30.000Z', type: 'response_item', payload: { type: 'custom_tool_call_output' } },
      { timestamp: '2026-11-25T00:00:30.010Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage1, total_token_usage: usage1 } } },
      // Second turn switches to gpt-6.2-sol; starts after +30.010s and finishes at +34.010s (200 output / 4s = 50 tok/s)
      { timestamp: '2026-11-25T00:00:30.010Z', type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
      { timestamp: '2026-11-25T00:00:34.010Z', type: 'response_item', payload: { id: 'msg_2', type: 'message', role: 'assistant', model: 'gpt-6.2-sol', content: [{ type: 'output_text', text: 'Done' }] } },
      {
        timestamp: '2026-11-25T00:00:34.010Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: usage2,
            total_token_usage: {
              input_tokens: 2500,
              cached_input_tokens: 1800,
              output_tokens: 350,
              reasoning_output_tokens: 50,
              total_tokens: 2850,
            },
          },
        },
      },
    ]
      .map(row => JSON.stringify(row))
      .join('\n'),
  );

  const sessions = [{ session_id: 'codex-1', provider: 'codex', model: 'gpt-6.1-sol', jsonl_path: file }];
  const service = createTokenMonitorService({
    getSession: id => sessions.find(s => s.session_id === id) || null,
    listSessions: () => sessions,
  });

  try {
    const snap = await service.snapshot('codex-1');
    assert.equal(snap.usage.length, 2);
    // Latest turn first (reversed): 200 output / 4000 ms = 50 tok/s
    assert.equal(snap.usage[0].durationMs, 4000);
    assert.equal(snap.usage[0].tokensPerSec, 50);
    assert.equal(snap.usage[0].model, 'gpt-6.2-sol');
    // First turn: 150 output / 5000 ms = 30 tok/s (25s tool wait excluded!)
    assert.equal(snap.usage[1].durationMs, 5000);
    assert.equal(snap.usage[1].tokensPerSec, 30);
    assert.equal(snap.usage[1].model, 'gpt-6.1-sol');

    // Session overall: (150 + 200) / 9s = 38.9 tok/s
    assert.equal(snap.timedOutputTokens, 350);
    assert.equal(snap.timedDurationMs, 9000);
    assert.equal(snap.speed, 38.9);
    assert.equal(snap.latestSpeed, 50);

    // Per-session model breakdown reconciles to exact session total (2850)
    assert.equal(snap.modelUsage.length, 2);
    assert.equal(snap.modelUsage[0].model, 'gpt-6.2-sol');
    assert.equal(snap.modelUsage[0].tokens.total, 1700);
    assert.equal(snap.modelUsage[0].speed, 50);
    assert.equal(snap.modelUsage[1].model, 'gpt-6.1-sol');
    assert.equal(snap.modelUsage[1].tokens.total, 1150);
    assert.equal(snap.modelUsage[1].speed, 30);

    // Per-reply annotation carries tok/s for msg_2
    const replyModels = await service.replyModels('codex-1');
    const msg2 = replyModels.models.find(r => r.messageIds.includes('msg_2'));
    assert.equal(msg2?.tokensPerSec, 50);

    // Global summary across sessions
    const all = await service.sessions();
    assert.equal(all.summary.tokens.total, 2850);
    assert.equal(all.summary.speed, 38.9);
    assert.equal(all.models.length, 2);
    assert.equal(all.models[0].model, 'gpt-6.2-sol');
    assert.equal(all.models[1].model, 'gpt-6.1-sol');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Claude split blocks extend duration monotonically while excluding inter-turn tool waits', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-speed-claude-'));
  const file = path.join(directory, 'claude.jsonl');
  await writeFile(
    file,
    [
      { timestamp: '2026-11-25T01:00:00.000Z', type: 'user', message: { content: 'Build module' } },
      // First block arrives at +1.0s, final split block arrives at +4.0s -> 120 output / 4s = 30 tok/s
      {
        uuid: 'c1',
        timestamp: '2026-11-25T01:00:01.000Z',
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 200, output_tokens: 120, cache_read_input_tokens: 500 },
          content: [{ type: 'thinking', thinking: 'secret' }],
        },
      },
      {
        uuid: 'c2',
        timestamp: '2026-11-25T01:00:04.000Z',
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 200, output_tokens: 120, cache_read_input_tokens: 500 },
          content: [{ type: 'text', text: 'Done' }],
        },
      },
      // Tool runs for 20s and submits tool_result at +24.0s; next reply finishes at +26.0s -> 80 / 2s = 40 tok/s
      {
        timestamp: '2026-11-25T01:00:24.000Z',
        type: 'user',
        message: { content: [{ type: 'tool_result', content: 'ok' }] },
      },
      {
        uuid: 'c3',
        timestamp: '2026-11-25T01:00:26.000Z',
        type: 'assistant',
        message: {
          id: 'm2',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 600 },
          content: [{ type: 'text', text: 'Verified' }],
        },
      },
    ]
      .map(row => JSON.stringify(row))
      .join('\n'),
  );

  const session = { session_id: 'claude-1', provider: 'claude', jsonl_path: file };
  const service = createTokenMonitorService({
    getSession: () => session,
    listSessions: () => [session],
  });

  try {
    const snap = await service.snapshot('claude-1');
    assert.equal(snap.usage.length, 2);
    assert.equal(snap.usage[0].durationMs, 2000);
    assert.equal(snap.usage[0].tokensPerSec, 40);
    assert.equal(snap.usage[1].durationMs, 4000);
    assert.equal(snap.usage[1].tokensPerSec, 30);
    // Combined: 200 output / 6s = 33.3 tok/s
    assert.equal(snap.speed, 33.3);
    assert.equal(snap.totals?.total, 1800);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('AGY parses per-turn timer speed while keeping native session totals non-additive', async t => {
  t.mock.method(antigravityBridge, 'request', async () =>
    Response.json({
      messages: [
        {
          id: 'a1',
          role: 'assistant',
          model: 'gemini-4-carbon-medium',
          content: 'first',
          routeInfo: { returned_models: ['gemini-4-carbon'] },
          metrics: '10,000 tokens (输入 8,000 / 输出 2,000 / 缓存 0) · ⏱️ 40.0s',
        },
        {
          id: 'a2',
          role: 'assistant',
          model: 'gemini-4-hydrogen-high',
          content: 'second',
          routeInfo: { returned_models: ['gemini-4-hydrogen'] },
          metrics: '20,000 tokens (输入 15,000 / 输出 5,000 / 思考 1,000 / 缓存 4,000) · ⏱️ 50.0s',
        },
      ],
    }),
  );

  const session = { session_id: 'agy-speed', provider: 'antigravity', model: 'gemini-4-carbon-medium' };
  const service = createTokenMonitorService({
    getSession: () => session,
    listSessions: () => [session],
  });

  const snap = await service.snapshot('agy-speed');
  // Native non-additive invariant: session total equals latest snapshot (20,000), never 30,000;
  // resumed snapshots carry cumulative output & conversation wall-clock age, so only Turn 1 (2000 / 40s = 50 tok/s) is timed.
  assert.equal(snap.totals?.total, 20000);
  assert.equal(snap.usage[0].tokensPerSec, null);
  assert.equal(snap.usage[1].tokensPerSec, 50);
  assert.equal(snap.timedOutputTokens, 2000);
  assert.ok(snap.timedOutputTokens <= (snap.totals?.output ?? 0));
  assert.equal(snap.speed, 50);
  assert.equal(snap.latestSpeed, 50);
  // Per-model usage sums to exact native total (20,000)
  const sumAttributed = snap.modelUsage.reduce((sum: number, item: { tokens: { total: number } }) => sum + item.tokens.total, 0);
  assert.equal(sumAttributed, 20000);

  const globalData = await service.sessions();
  assert.equal(globalData.summary.tokens.total, 20000);
  assert.equal(globalData.models.length, 2);
});

test('multi-model session does not misattribute unlabeled turns to the first requested model', async () => {
  const { buildSessionModelUsage, UNATTRIBUTED_MODEL } = await import('../model-usage.service.js');
  const result = buildSessionModelUsage({
    totals: { input: 300, output: 150, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 450 },
    turns: [
      {
        kind: 'turn',
        timestamp: '2026-12-01T00:00:01Z',
        tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 150 },
        model: 'gpt-6.1-sol',
        requestedModel: 'gpt-6.1-sol',
        durationMs: 1000,
        tokensPerSec: 50,
      },
      {
        kind: 'turn',
        timestamp: '2026-12-01T00:00:02Z',
        tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 150 },
        model: 'gpt-6.2-sol',
        requestedModel: 'gpt-6.2-sol',
        durationMs: 1000,
        tokensPerSec: 50,
      },
      {
        kind: 'turn',
        timestamp: '2026-12-01T00:00:03Z',
        tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 150 },
        model: null,
        requestedModel: null,
        durationMs: 1000,
        tokensPerSec: 50,
      },
    ],
    recordedModels: ['gpt-6.1-sol', 'gpt-6.2-sol'],
    reportedModels: ['gpt-6.1-sol', 'gpt-6.2-sol'],
    configuredModel: 'gpt-6.1-sol',
  });
  const unattributed = result.modelUsage.find(item => item.model === UNATTRIBUTED_MODEL);
  assert.ok(unattributed);
  assert.equal(unattributed?.tokens.total, 150);
});

test('Codex session missing jsonl_path recovers HTTP response-capture models', async () => {
  const { randomUUID } = await import('node:crypto');
  const { mkdir } = await import('node:fs/promises');
  const id = 'orphan-codex-' + randomUUID();
  const captureFile = path.join(os.homedir(), '.mintcli', 'token-monitor', id + '.jsonl');
  await mkdir(path.dirname(captureFile), { recursive: true });
  await writeFile(
    captureFile,
    [
      { kind: 'turn', turnId: 't1', timestamp: '2026-12-01T00:00:00Z', model: null },
      { kind: 'response', turnId: 't1', timestamp: '2026-12-01T00:00:02Z', id: 'resp_1', model: 'gpt-6.1-sol', itemIds: ['item_1'] },
    ]
      .map(r => JSON.stringify(r))
      .join('\n') + '\n',
  );
  const session = { session_id: id, provider: 'codex', jsonl_path: null, model: null };
  const service = createTokenMonitorService({
    getSession: () => session,
    listSessions: () => [session],
  });
  try {
    const list = await service.sessions();
    assert.equal(list.sessions[0].status, 'ok');
    assert.deepEqual(list.sessions[0].reportedModels, ['gpt-6.1-sol']);
    const snap = await service.snapshot(id);
    assert.equal(snap.returnedModel, 'gpt-6.1-sol');
    assert.match(("reason" in snap && typeof snap.reason === "string") ? snap.reason : "", /响应捕获记录/);
    const replies = await service.replyModels(id);
    assert.equal(replies.status, 'ok');
    assert.equal(replies.models[0].reportedModel, 'gpt-6.1-sol');
  } finally {
    await rm(captureFile, { force: true });
  }
});

test('a reported model never confirms a different request or a cumulative remainder', async () => {
  const { buildSessionModelUsage } = await import('../model-usage.service.js');
  const tokens = { input: 8, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 10 };
  const turns = ['A', 'B'].map((requestedModel, i) => ({
    kind: 'turn', timestamp: '', model: i ? null : 'A', requestedModel, tokens, durationMs: null, tokensPerSec: null,
  }));
  const rows = buildSessionModelUsage({ totals: { ...tokens, input: 24, output: 6, total: 30 },
    turns, configuredModel: null, recordedModels: ['A','B'], reportedModels: ['A'] }).modelUsage;
  assert.deepEqual(rows.find(x => x.model === 'A')?.reportedTokens, tokens);
  assert.equal(rows.find(x => x.model === 'B')?.source, 'requested');
  assert.equal(rows.find(x => x.model === '__unattributed')?.tokens.total, 10);
});
