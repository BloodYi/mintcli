import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { closeConnection, initializeDatabase, monitorSupplementDb, sessionsDb } from '@/modules/database/index.js';

import { suggestFollowup } from '../followup-suggestions.service.js';
import {
  cleanGeneratedCommitMessage,
  cleanGeneratedTitle,
  normalizeTextGenBaseUrl,
  textGenerationService,
} from '../text-generation.service.js';

describe('textGenerationService', () => {
  afterEach(() => {
    textGenerationService.resetForTests();
  });

  it('validates HTTPS URLs and gates localhost HTTP behind allowLocalhost', () => {
    assert.equal(
      normalizeTextGenBaseUrl('https://api.openai.com/v1/chat/completions', 'openai_compatible', false).baseUrl,
      'https://api.openai.com/v1',
    );
    assert.throws(
      () => normalizeTextGenBaseUrl('http://127.0.0.1:11434/v1', 'openai_compatible', false),
      /HTTPS/,
    );
    assert.deepEqual(
      normalizeTextGenBaseUrl('http://127.0.0.1:11434', 'openai_compatible', true),
      { baseUrl: 'http://127.0.0.1:11434/v1', isLocalhost: true },
    );
  });

  it('cleans generated commit messages and titles', () => {
    assert.equal(
      cleanGeneratedCommitMessage('```text\nfeat(git): add turn diff checkpoints\n```'),
      'feat(git): add turn diff checkpoints',
    );
    assert.equal(cleanGeneratedTitle('「修复限额自动续跑逻辑」。\n第二行'), '修复限额自动续跑逻辑');
  });

  it('calls configured local OpenAI-compatible endpoint for commit message and masks API key', async () => {
    textGenerationService.updateConfig({
      enabled: true,
      protocol: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'sk-super-secret-123',
      model: 'qwen2.5-coder:7b',
      allowLocalhost: true,
      tasks: { commitMessage: true, sessionTitle: true, voicePolish: true, sideChat: true },
    });

    const pub = textGenerationService.getConfig();
    assert.equal(pub.hasApiKey, true);
    assert.equal('apiKey' in pub, false);

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'feat(chat): add prompt stash and sk-super-secret-123 guard' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const result = await textGenerationService.generateCommitMessage(['src/a.ts'], '+const a = 1;', mockFetch);
    assert.ok(result);
    assert.equal(result.model, 'qwen2.5-coder:7b');
    assert.equal(result.message, 'feat(chat): add prompt stash and [REDACTED] guard');
  });

  it('names new sessions only on opt-in and respects concurrent manual edits', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'text-gen-usage-'));
    const previous = process.env.DATABASE_PATH;
    closeConnection();
    process.env.DATABASE_PATH = path.join(dir, 'test.db');
    t.after(async () => {
      closeConnection();
      if (previous === undefined) delete process.env.DATABASE_PATH;
      else process.env.DATABASE_PATH = previous;
      await rm(dir, { recursive: true, force: true });
    });
    await initializeDatabase();
    textGenerationService.updateConfig({
      enabled: true, protocol: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'alias', allowLocalhost: true,
      tasks: { commitMessage: true, sessionTitle: true, voicePolish: true, sideChat: true },
    });
    sessionsDb.createAppSession('new', 'codex', dir, 'initial');
    let calls = 0;
    const fetchTitle: typeof fetch = async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: '修复登录' } }] });
    };
    const name = (message = 'initial message') => textGenerationService.nameNewSession('new', 'initial', message, fetchTitle);
    assert.equal(await name(), false);
    textGenerationService.updateConfig({ autoSessionTitle: true });
    assert.equal(await name('  '), false);
    textGenerationService.updateConfig({ tasks: { sessionTitle: false } });
    assert.equal(await name(), false);
    assert.equal(calls, 0);
    textGenerationService.updateConfig({ tasks: { sessionTitle: true } });
    assert.equal(await name(), true);
    assert.equal(sessionsDb.getSessionById('new')?.custom_name, '修复登录');
    sessionsDb.updateSessionCustomName('new', 'initial');
    const pending = name();
    sessionsDb.updateSessionCustomName('new', 'manual');
    assert.equal(await pending, false);
    assert.equal(sessionsDb.getSessionById('new')?.custom_name, 'manual');
  });

  it('books the reported tokens of each call and keeps the result when booking fails', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'text-gen-usage-'));
    const previous = process.env.DATABASE_PATH;
    closeConnection();
    process.env.DATABASE_PATH = path.join(dir, 'test.db');
    t.after(async () => {
      closeConnection();
      if (previous === undefined) delete process.env.DATABASE_PATH;
      else process.env.DATABASE_PATH = previous;
      await rm(dir, { recursive: true, force: true });
    });
    await initializeDatabase();
    textGenerationService.updateConfig({
      enabled: true, protocol: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'alias', allowLocalhost: true,
      tasks: { commitMessage: true, sessionTitle: true, voicePolish: true, sideChat: true },
    });
    const mockFetch: typeof fetch = async () => new Response(JSON.stringify({
      model: 'served-model', choices: [{ message: { content: 'fix: x' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 5 } },
    }), { status: 200 });
    await textGenerationService.generateCommitMessage(['a'], '+1', mockFetch);
    await textGenerationService.generateCommitMessage(['b'], '+2', mockFetch);
    const rows = monitorSupplementDb.list();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'text-generation');
    assert.equal(rows[0].items, 2);
    assert.deepEqual(rows[0].usage, [{ model: 'served-model', tokens: { input: 120, output: 40, cacheRead: 80, cacheWrite: 0, reasoning: 10, total: 240 } }]);

    closeConnection();
    process.env.DATABASE_PATH = path.join(dir, 'missing', 'x.db', '\0');
    assert.equal((await textGenerationService.generateCommitMessage(['c'], '+3', mockFetch))?.message, 'fix: x');
  });

  it('asks the model for a follow-up once per exchange, and again after it failed', async () => {
    textGenerationService.updateConfig({
      enabled: true,
      protocol: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5-coder:7b',
      allowLocalhost: true,
    });
    let calls = 0;
    let answer: string | null = null;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return answer === null
        ? new Response('unavailable', { status: 503 })
        : new Response(JSON.stringify({ choices: [{ message: { content: answer } }] }), { status: 200 });
    };

    const phrase = await suggestFollowup('All 12 tests PASS.', 'run the tests', mockFetch);
    assert.equal(phrase.source, 'heuristic');

    answer = '"Commit the change."';
    const opened = await Promise.all([1, 2].map(() => suggestFollowup('All 12 tests PASS.', 'run the tests', mockFetch)));
    assert.deepEqual(opened.map((entry) => entry.suggestion), ['Commit the change.', 'Commit the change.']);
    assert.equal((await suggestFollowup('All 12 tests PASS.', 'run the tests', mockFetch)).source, 'light_text_gen');
    assert.equal(calls, 2, 'one failed call and one that every later visit shares');

    await suggestFollowup('All 13 tests PASS.', 'run the tests', mockFetch);
    assert.equal(calls, 3, 'another reply is another question');
  });

  it('says why the model refused, without the key and with a status Cloudflare leaves alone', async () => {
    const patch = {
      protocol: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'sk-super-secret-123',
      model: 'qwen2.5-coder:7b',
      allowLocalhost: true,
    };
    const refusal = (status: number, body: string) => textGenerationService.testConnection(
      patch,
      async () => new Response(body, { status }),
    );
    const expected = (message: string) => ({ code: 'TEXT_GEN_HTTP_ERROR', statusCode: 424, message });

    await assert.rejects(
      refusal(429, JSON.stringify({ error: { message: '请求过于频繁，\n请稍后重试 sk-super-secret-123' } })),
      expected('轻量文本模型返回 HTTP 429：请求过于频繁， 请稍后重试 [REDACTED]'),
    );
    await assert.rejects(refusal(401, '{"error":"invalid key"}'), expected('轻量文本模型返回 HTTP 401：invalid key'));
    await assert.rejects(refusal(400, '{"message":"bad model"}'), expected('轻量文本模型返回 HTTP 400：bad model'));
    for (const body of ['<html>Bad gateway</html>', 'null', '{"error":{"code":1}}']) {
      await assert.rejects(refusal(503, body), expected('轻量文本模型返回 HTTP 503'));
    }
    await assert.rejects(
      textGenerationService.testConnection(patch, async () => { throw new Error('connect timeout'); }),
      { code: 'TEXT_GEN_REQUEST_FAILED', statusCode: 424, message: '轻量文本模型请求失败：connect timeout' },
    );
  });

  it('leaves room for thinking on top of each answer limit, up to the overall limit', async () => {
    textGenerationService.updateConfig({
      enabled: true,
      protocol: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'gemini-3.8-flash',
      allowLocalhost: true,
    });
    const limits: number[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      limits.push((JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens);
      return new Response(JSON.stringify({ choices: [{ message: { content: '排查节点延迟' } }] }), { status: 200 });
    };

    await textGenerationService.generateSessionTitle({ transcriptExcerpt: '杭州节点延迟高' }, mockFetch);
    await textGenerationService.generate({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 4000 }, mockFetch);
    assert.deepEqual(limits, [64 + 2048, 4096]);
  });
});
