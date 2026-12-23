import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { claudeAccounts } from '@/modules/claude-accounts/index.js';
import { connectionService } from '@/modules/codex-connections/index.js';
import {
  buildClaudeModelsDefinition,
  CLAUDE_PREDEFINED_MODELS,
  ClaudeProviderModels,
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
  assert.equal(CLAUDE_PREDEFINED_MODELS.OPTIONS.find((item) => item.value === 'opus')?.label, 'Opus 5.6');
  assert.ok(CLAUDE_PREDEFINED_MODELS.OPTIONS.find((item) => item.value === 'haiku')?.effort?.values.length);
});

test('reading the model list sends no message, and a turn reuses the last list', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-model-list-'));
  const received = path.join(root, 'received.jsonl');
  // Stands in for the CLI: notes every line it gets and answers `initialize`.
  const cli = path.join(root, 'cli.mjs');
  fs.writeFileSync(cli, `import fs from 'node:fs'; import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(received)}, line + '\\n');
  const message = JSON.parse(line);
  if (message.type === 'control_request') process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id,
    response: { commands: [], agents: [], output_style: 'default', available_output_styles: [], models: [{ value: 'opus', displayName: 'Live Opus', description: '' }], account: {} } } }) + '\\n');
}).on('close', () => process.exit(0));
`);
  const lines = () => fs.readFileSync(received, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { type: string });
  const previous = { NODE_ENV: process.env.NODE_ENV, CLAUDE_CLI_PATH: process.env.CLAUDE_CLI_PATH };
  t.mock.method(connectionService, 'apiForAgent', () => null);
  t.mock.method(claudeAccounts, 'list', () => ({ activeId: 'account-1', accounts: [{ id: 'account-1', authorized: true }] }));
  t.mock.method(claudeAccounts, 'env', () => ({ PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: root }));
  process.env.NODE_ENV = 'production';
  process.env.CLAUDE_CLI_PATH = cli;
  try {
    const models = new ClaudeProviderModels();
    assert.equal((await models.getSupportedModels()).OPTIONS[0].label, 'Live Opus');
    assert.deepEqual(lines().map((line) => line.type), ['control_request']);

    // Six minutes on, a turn still works with that list; a picker reads it again.
    const later = Date.now() + 6 * 60_000;
    t.mock.method(Date, 'now', () => later);
    await models.getSupportedModels(60 * 60_000);
    assert.equal(lines().length, 1);
    await models.getSupportedModels();
    assert.equal(lines().length, 2);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
