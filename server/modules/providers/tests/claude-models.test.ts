import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildClaudeModelsDefinition,
  CLAUDE_PREDEFINED_MODELS,
  extractClaudeEventModel,
} from '@/modules/providers/list/claude/claude-models.provider.js';

const SESSION_ID = 'session-1';

test('ignores the <synthetic> placeholder Claude Code stamps on synthesized rows', () => {
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { model: '<synthetic>' } },
      SESSION_ID,
    ),
    null,
  );
  assert.equal(
    extractClaudeEventModel({ sessionId: SESSION_ID, model: '<synthetic>' }, SESSION_ID),
    null,
  );
});

test('still surfaces real model ids from message and event fields', () => {
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { model: 'claude-sonnet-5' } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
  assert.equal(
    extractClaudeEventModel({ sessionId: SESSION_ID, model: 'opus' }, SESSION_ID),
    'opus',
  );
});

test('skips a placeholder content part so a later real model tag still wins', () => {
  assert.equal(
    extractClaudeEventModel(
      {
        sessionId: SESSION_ID,
        message: {
          content: [
            { text: '<model><synthetic></model>' },
            { text: '<model>claude-sonnet-5</model>' },
          ],
        },
      },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

test('a placeholder stdout hit does not shadow a real <model> tag in the same text', () => {
  const text = '<local-command-stdout>Set model to <synthetic></local-command-stdout>'
    + '<model>claude-sonnet-5</model>';
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { content: text } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
  assert.equal(
    extractClaudeEventModel(
      { sessionId: SESSION_ID, message: { content: [{ text }] } },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

test('falls back to the message model when every content hit is a placeholder', () => {
  assert.equal(
    extractClaudeEventModel(
      {
        sessionId: SESSION_ID,
        message: {
          content: '<model><synthetic></model>',
          model: 'claude-sonnet-5',
        },
      },
      SESSION_ID,
    ),
    'claude-sonnet-5',
  );
});

test('buildClaudeModelsDefinition maps live SDK models and attaches effort levels per model', () => {
  const catalog = buildClaudeModelsDefinition([
    {
      value: 'default',
      displayName: 'Default (recommended)',
      description: 'Opus 5.5 · Best for everyday, complex tasks',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'haiku',
      displayName: 'Haiku 5.5',
      description: 'Fastest for quick answers',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'claude-haiku-4-5-20251001',
      displayName: 'Haiku 4.5',
      description: 'Fastest for quick answers',
    },
    {
      value: 'claude-opus-4-6',
      displayName: 'Opus 4.6',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'max'],
    },
  ]);

  assert.equal(catalog.DEFAULT, 'default');
  assert.equal(catalog.ACCOUNT_SCOPED, true);
  assert.deepEqual(
    catalog.OPTIONS.map((item) => item.value),
    ['default', 'haiku', 'claude-haiku-4-5-20251001', 'claude-opus-4-6'],
  );
  assert.deepEqual(
    catalog.OPTIONS[1]?.effort?.values.map((v) => v.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
  );
  assert.equal(catalog.OPTIONS[2]?.effort, undefined);
  assert.deepEqual(
    catalog.OPTIONS[3]?.effort?.values.map((v) => v.value),
    ['low', 'medium', 'high', 'max'],
  );
});

test('CLAUDE_PREDEFINED_MODELS excludes removed aliases and includes current models with effort', () => {
  const values = CLAUDE_PREDEFINED_MODELS.OPTIONS.map((item) => item.value);
  for (const removed of ['best', 'sonnet[1m]', 'opus[1m]', 'opusplan']) {
    assert.ok(!values.includes(removed), `expected ${removed} to be removed`);
  }
  assert.equal(CLAUDE_PREDEFINED_MODELS.OPTIONS.find((item) => item.value === 'fable')?.label, 'Fable 5.2');
  assert.equal(CLAUDE_PREDEFINED_MODELS.OPTIONS.find((item) => item.value === 'opus')?.label, 'Opus 5.5');
  assert.ok(CLAUDE_PREDEFINED_MODELS.OPTIONS.find((item) => item.value === 'haiku')?.effort?.values.length);
});
