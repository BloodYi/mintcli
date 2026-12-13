import assert from 'node:assert/strict';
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
});
