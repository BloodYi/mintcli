import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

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

  it('reuses saved Claude (Anthropic) and Antigravity (Gemini) API connections and surfaces sanitized upstream errors', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'text-gen-conns-'));
    const previous = process.env.CODEX_CONNECTIONS_ROOT;
    process.env.CODEX_CONNECTIONS_ROOT = root;
    const entries = [
      {
        id: 'claude-relay',
        name: '商场小浣熊 (Claude Code)',
        kind: 'api',
        agent: 'claude',
        protocol: 'anthropic',
        home: path.join(root, 'claude-relay'),
        baseUrl: 'https://1.1.1.1/v1',
        apiKey: 'sk-claude-secret-999',
        model: 'sn-deepseek-v4-1-flash-1214',
      },
      {
        id: 'gemini-relay',
        name: 'Gemini Relay',
        kind: 'api',
        agent: 'antigravity',
        protocol: 'gemini',
        home: path.join(root, 'gemini-relay'),
        baseUrl: 'https://1.1.1.1/v1beta',
        apiKey: 'sk-gemini-secret-888',
        model: 'gemini-2.5-flash',
      },
    ];
    fs.writeFileSync(path.join(root, 'store.json'), JSON.stringify({ activeId: '', connections: entries }));

    try {
      const seenRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
      const mockFetch: typeof fetch = async (url, init) => {
        seenRequests.push({
          url: String(url),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        if (String(url).includes(':generateContent')) {
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const claudeRes = await textGenerationService.testConnection(
        { connectionId: 'claude-relay', model: 'sn-deepseek-v4-1-flash-1214' },
        mockFetch,
      );
      assert.equal(claudeRes.text, 'OK');
      assert.equal(claudeRes.model, 'sn-deepseek-v4-1-flash-1214');
      assert.equal(seenRequests[0]?.url, 'https://1.1.1.1/v1/messages');
      assert.equal(seenRequests[0]?.headers.get('x-api-key'), 'sk-claude-secret-999');
      assert.equal(seenRequests[0]?.headers.get('anthropic-version'), '2023-06-01');

      textGenerationService.updateConfig({
        enabled: true,
        connectionId: 'claude-relay',
        model: 'sn-deepseek-v4-1-flash-1214',
      });
      assert.equal(textGenerationService.isTaskEnabled('commitMessage'), true);

      const geminiRes = await textGenerationService.testConnection({ connectionId: 'api:gemini-relay' }, mockFetch);
      assert.equal(geminiRes.text, 'OK');
      assert.equal(geminiRes.model, 'gemini-2.5-flash');
      assert.equal(seenRequests[1]?.url, 'https://1.1.1.1/v1beta/models/gemini-2.5-flash:generateContent');
      assert.equal(seenRequests[1]?.headers.get('x-goog-api-key'), 'sk-gemini-secret-888');

      const errorFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({ error: { message: 'invalid model for key sk-claude-secret-999' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      await assert.rejects(
        () => textGenerationService.testConnection({ connectionId: 'claude-relay' }, errorFetch),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HTTP 400/);
          assert.match(err.message, /invalid model for key \[REDACTED\]/);
          assert.ok(!err.message.includes('sk-claude-secret-999'));
          return true;
        },
      );
    } finally {
      if (previous === undefined) delete process.env.CODEX_CONNECTIONS_ROOT;
      else process.env.CODEX_CONNECTIONS_ROOT = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
