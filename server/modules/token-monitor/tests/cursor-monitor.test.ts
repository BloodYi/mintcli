import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  createCursorUsageRecorder,
  readCursorLatestTokenUsage,
  readCursorMonitor,
  readCursorStoreTokenDetails,
} from '../cursor-monitor.service.js';
import { filterLiteLlmCatalog, monitorTokenUsd, resolveModelPrice } from '../pricing.service.js';
import { createTokenMonitorService } from '../token-monitor.service.js';

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeFieldVarint(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)]);
}

function encodeFieldBytes(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(payload.length), payload]);
}

async function createFakeCursorStoreDb(
  cursorHome: string,
  projectPath: string,
  providerSessionId: string,
  opts: { usedTokens: number; maxTokens: number; lastUsedModel?: string },
) {
  const cwdId = createHash('md5').update(projectPath).digest('hex');
  const dir = path.join(cursorHome, 'chats', cwdId, providerSessionId);
  await mkdir(dir, { recursive: true });
  const dbPath = path.join(dir, 'store.db');
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);');
    const tokenDetails = Buffer.concat([
      encodeFieldVarint(1, opts.usedTokens),
      encodeFieldVarint(2, opts.maxTokens),
    ]);
    const rootBlob = encodeFieldBytes(5, tokenDetails);
    const rootId = 'aa'.repeat(32);
    db.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)').run(rootId, rootBlob);
    const metaJson = JSON.stringify({
      agentId: providerSessionId,
      latestRootBlobId: rootId,
      ...(opts.lastUsedModel ? { lastUsedModel: opts.lastUsedModel } : {}),
    });
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('0', Buffer.from(metaJson, 'utf8').toString('hex'));
  } finally {
    db.close();
  }
  return dbPath;
}

const GROK_CATALOG = {
  fetchedAt: 1,
  source: 'test',
  entries: filterLiteLlmCatalog({
    'xai/grok-4.7': {
      litellm_provider: 'xai',
      mode: 'chat',
      input_cost_per_token: 2e-6,
      output_cost_per_token: 6e-6,
      cache_read_input_token_cost: 5e-7,
      input_cost_per_token_above_200k_tokens: 4e-6,
      output_cost_per_token_above_200k_tokens: 1.2e-5,
      cache_read_input_token_cost_above_200k_tokens: 1e-6,
    },
  }),
};

test('Cursor usage recorder captures per-call tokens, excludes tool waits from tok/s, and never stores private payloads', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-monitor-rec-'));
  const appDataDir = path.join(root, 'appdata');
  const transcriptPath = path.join(root, 'transcript.jsonl');
  await writeFile(transcriptPath, [
    JSON.stringify({ role: 'user', message: { role: 'user', content: [{ type: 'text', text: 'secret user prompt' }] } }),
    JSON.stringify({ role: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'SVG animation ready' }] } }),
  ].join('\n'));

  try {
    let clock = 1_798_182_000_000;
    const recorder = createCursorUsageRecorder({
      sessionId: 'app-cursor-1',
      requestedModel: 'grok-4.7-xhigh',
      appDataDir,
      now: () => clock,
    });

    assert.equal(recorder.observe({
      type: 'system',
      subtype: 'init',
      session_id: 'cursor-native-1',
      model: 'Grok 4.7 256K Extra High\u200b',
      timestamp_ms: clock,
    }), null);

    // First model call takes 2s -> 200 output tokens -> 100 tok/s.
    clock += 2000;
    const budget1 = recorder.observe({
      type: 'usage',
      subtype: 'model_call',
      model_call_id: 'mc-1',
      session_id: 'cursor-native-1',
      timestamp_ms: clock,
      usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 4000, cacheWriteTokens: 0, reasoningTokens: 80 },
    });
    assert.deepEqual(budget1, {
      used: 5200,
      total: 256_000,
      inputTokens: 5000,
      outputTokens: 200,
      cacheReadTokens: 4000,
      cacheCreationTokens: 0,
      cacheTokens: 4000,
      breakdown: { input: 5000, output: 200 },
    });

    // Duplicate model_call_id is ignored.
    assert.equal(recorder.observe({
      type: 'usage',
      subtype: 'model_call',
      model_call_id: 'mc-1',
      session_id: 'cursor-native-1',
      timestamp_ms: clock + 50,
      usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 4000, cacheWriteTokens: 0 },
    }), null);

    // Local tool runs for 30s; its wall time must be excluded from the next model call's tok/s.
    clock += 100;
    recorder.observe({
      type: 'tool_call',
      subtype: 'started',
      tool_call: { shellToolCall: { command: 'secret-arg-must-not-be-logged' } },
      timestamp_ms: clock,
    });
    clock += 30_000;
    recorder.observe({
      type: 'tool_call',
      subtype: 'completed',
      tool_call: { shellToolCall: { result: 'secret-output' } },
      timestamp_ms: clock,
    });

    // Second model call exceeds 200K prompt tokens (triggers long-context tier) and takes 4s for 400 output tokens.
    clock += 4000;
    const budget2 = recorder.observe({
      type: 'usage',
      subtype: 'model_call',
      model_call_id: 'mc-2',
      session_id: 'cursor-native-1',
      timestamp_ms: clock,
      usage: { inputTokens: 10_000, outputTokens: 400, cacheReadTokens: 200_000, cacheWriteTokens: 0, reasoningTokens: 120 },
    });
    assert.equal(budget2?.used, 210_400);

    // Result line carries summed turn usage; must NOT overwrite live per-call tokenBudget or double-count totals.
    const resultBudget = recorder.observe({
      type: 'result',
      subtype: 'success',
      duration_ms: 36_100,
      duration_api_ms: 36_100,
      session_id: 'cursor-native-1',
      request_id: 'req-1',
      usage: { inputTokens: 11_000, outputTokens: 600, cacheReadTokens: 204_000, cacheWriteTokens: 0, reasoningTokens: 200 },
    });
    assert.equal(resultBudget, null);

    // Verify no secret arguments or prompts leaked to the capture file.
    const persisted = await readFile(path.join(appDataDir, 'token-monitor', 'cursor', 'cursor-native-1.jsonl'), 'utf8');
    assert.ok(!persisted.includes('secret-arg-must-not-be-logged'));
    assert.ok(!persisted.includes('secret-output'));

    const billingTier = (model: string, prompt: number) => {
      const price = resolveModelPrice(GROK_CATALOG, model);
      return price?.longContextAbove && prompt > price.longContextAbove ? 'long' : null;
    };
    const snapshot = await readCursorMonitor(
      {
        session_id: 'app-cursor-1',
        provider: 'cursor',
        provider_session_id: 'cursor-native-1',
        model: 'grok-4.7-xhigh',
        jsonl_path: transcriptPath,
      },
      { appDataDir, billingTier, includeReplies: true },
    );

    assert.equal(snapshot.status, 'ok');
    assert.equal(snapshot.returnedModel, 'Grok 4.7 256K Extra High');
    assert.deepEqual(snapshot.recordedModels, ['grok-4.7-xhigh']);
    assert.deepEqual(snapshot.reportedModels, ['Grok 4.7 256K Extra High']);
    assert.deepEqual(snapshot.totals, {
      input: 11_000,
      output: 600,
      cacheRead: 204_000,
      cacheWrite: 0,
      reasoning: 200,
      total: 215_600,
    });
    // Pure model duration = 2000 + 4000 = 6000ms (30s tool wait excluded) -> 600 / 6s = 100 tok/s.
    assert.equal(snapshot.timedDurationMs, 6000);
    assert.equal(snapshot.timedOutputTokens, 600);
    assert.equal(snapshot.speed, 100);
    assert.equal(snapshot.replies.length, 1);
    assert.equal(snapshot.replies[0].content, 'SVG animation ready');

    // Verify exact xAI Grok 4.7 billing with >200K tier applied only to mc-2 (210,000 prompt tokens).
    assert.equal(snapshot.modelUsage.length, 1);
    const bucket = snapshot.modelUsage[0];
    assert.equal(bucket.model, 'Grok 4.7 256K Extra High');
    assert.deepEqual(bucket.tokens.billing?.long, {
      input: 10_000,
      output: 400,
      cacheRead: 200_000,
      cacheWrite: 0,
    });
    const grokPrice = resolveModelPrice(GROK_CATALOG, bucket.model)!;
    const expectedUsd =
      (1000 * 2e-6 + 200 * 6e-6 + 4000 * 5e-7) +
      (10_000 * 4e-6 + 400 * 1.2e-5 + 200_000 * 1e-6);
    assert.ok(Math.abs(monitorTokenUsd(bucket.tokens, grokPrice) - expectedUsd) < 1e-10);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Cursor recorder falls back to result.usage when CLI emits no model_call events and reconciles extra result tokens', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-monitor-fallback-'));
  const appDataDir = path.join(root, 'appdata');
  try {
    // Run 1: result-only CLI
    const rec1 = createCursorUsageRecorder({
      sessionId: 'app-cursor-2',
      providerSessionId: 'cursor-native-2',
      requestedModel: 'grok-4.7-high',
      appDataDir,
    });
    const budget = rec1.observe({
      type: 'result',
      subtype: 'success',
      duration_ms: 2500,
      session_id: 'cursor-native-2',
      usage: { inputTokens: 500, outputTokens: 250, cacheReadTokens: 1000, cacheWriteTokens: 0 },
    });
    assert.equal(budget?.used, 1750);

    // Run 2: model_call + larger turn_result delta
    const rec2 = createCursorUsageRecorder({
      sessionId: 'app-cursor-2',
      providerSessionId: 'cursor-native-2',
      requestedModel: 'grok-4.7-high',
      appDataDir,
    });
    rec2.observe({
      type: 'usage',
      subtype: 'model_call',
      model_call_id: 'mc-a',
      session_id: 'cursor-native-2',
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    rec2.observe({
      type: 'result',
      subtype: 'success',
      duration_ms: 1000,
      session_id: 'cursor-native-2',
      usage: { inputTokens: 300, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const snapshot = await readCursorMonitor(
      { session_id: 'app-cursor-2', provider: 'cursor', provider_session_id: 'cursor-native-2', model: 'grok-4.7-high' },
      { appDataDir, includeReplies: false },
    );
    assert.deepEqual(snapshot.totals, {
      input: 800,
      output: 400,
      cacheRead: 1000,
      cacheWrite: 0,
      reasoning: 0,
      total: 2200,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Cursor store.db ConversationTokenDetails provides context-window usage even before live capture exists', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-store-db-'));
  const cursorHome = path.join(root, '.cursor');
  const appDataDir = path.join(root, 'appdata');
  const projectPath = '/home/user';
  const providerSessionId = '00000000-0000-4000-8000-000000000001';

  try {
    await createFakeCursorStoreDb(cursorHome, projectPath, providerSessionId, {
      usedTokens: 21_547,
      maxTokens: 256_000,
      lastUsedModel: 'grok-4.7-xhigh',
    });

    const details = await readCursorStoreTokenDetails(providerSessionId, { projectPath, cursorHome });
    assert.deepEqual(details, { usedTokens: 21_547, maxTokens: 256_000, lastUsedModel: 'grok-4.7-xhigh' });

    const latest = await readCursorLatestTokenUsage(
      { session_id: 'app-pre-fix', provider_session_id: providerSessionId, project_path: projectPath, model: 'grok-4.7-xhigh' },
      { appDataDir, cursorHome },
    );
    assert.equal(latest.used, 21_547);
    assert.equal(latest.total, 256_000);

    const monitorSnap = await readCursorMonitor(
      { session_id: 'app-pre-fix', provider: 'cursor', provider_session_id: providerSessionId, project_path: projectPath, model: 'grok-4.7-xhigh' },
      { appDataDir, cursorHome, includeReplies: false },
    );
    assert.equal(monitorSnap.status, 'ok');
    assert.equal(monitorSnap.totals, null);
    assert.match(monitorSnap.usageNote ?? '', /21,547 \/ 256,000/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Token Monitor service exposes Cursor sessions in sessions(), snapshot(), and pricing()', async () => {
  const originalHome = process.env.HOME;
  const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-service-e2e-'));
  process.env.HOME = root;
  const appDataDir = path.join(root, '.mintcli');
  try {
    const recorder = createCursorUsageRecorder({
      sessionId: 'app-cursor-e2e',
      providerSessionId: 'cursor-native-e2e',
      requestedModel: 'grok-4.7-xhigh',
      appDataDir,
    });
    recorder.observe({ type: 'system', subtype: 'init', session_id: 'cursor-native-e2e', model: 'Grok 4.7 256K Extra High' });
    recorder.observe({
      type: 'usage',
      subtype: 'model_call',
      model_call_id: 'mc-e2e',
      session_id: 'cursor-native-e2e',
      usage: { inputTokens: 2000, outputTokens: 500, cacheReadTokens: 8000, cacheWriteTokens: 0, reasoningTokens: 150 },
    });

    const sessionRow = {
      session_id: 'app-cursor-e2e',
      provider: 'cursor',
      provider_session_id: 'cursor-native-e2e',
      model: 'grok-4.7-xhigh',
      custom_name: 'Untitled Cursor Session',
      project_path: '/work/demo',
      isArchived: 0,
      updated_at: '2026-12-25T07:30:00.000Z',
    };

    const service = createTokenMonitorService({
      getSession: id => (id === 'app-cursor-e2e' ? sessionRow : null),
      listSessions: () => [sessionRow],
      readPricing: async models => ({
        currency: 'USD',
        basis: 'api-list-price',
        source: 'test',
        sourceUrl: 'https://example.invalid',
        origin: 'bundled',
        updatedAt: 1,
        error: null,
        models: Object.fromEntries(models.map(model => [model, resolveModelPrice(GROK_CATALOG, model)])),
      }),
    });

    const snap = await service.snapshot('app-cursor-e2e');
    assert.equal(snap.status, 'ok');
    assert.equal(snap.totals?.total, 10_500);
    assert.equal(snap.returnedModel, 'Grok 4.7 256K Extra High');
    assert.equal(snap.pricing?.models['Grok 4.7 256K Extra High']?.matchedKey, 'xai/grok-4.7');

    const overview = await service.sessions();
    assert.equal(overview.sessions.length, 1);
    assert.equal(overview.sessions[0].title, 'demo');
    assert.equal(overview.sessions[0].status, 'ok');
    assert.equal(overview.summary.tokens.total, 10_500);
    assert.equal(overview.models[0].model, 'Grok 4.7 256K Extra High');
    assert.deepEqual(overview.models[0].providers, ['cursor']);
    assert.equal(overview.pricing?.models['Grok 4.7 256K Extra High']?.matchedKey, 'xai/grok-4.7');
  } finally {
    process.env.HOME = originalHome;
    await rm(root, { recursive: true, force: true });
  }
});
