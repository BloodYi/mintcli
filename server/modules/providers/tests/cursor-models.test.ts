import assert from 'node:assert/strict';
import test from 'node:test';

import { CursorProviderModels, CURSOR_PREDEFINED_MODELS } from '@/modules/providers/list/cursor/cursor-models.provider.js';

test('Cursor merges both Grok prefixes, deduplicates, and caches concurrent requests', async () => {
  let calls = 0;
  const adapter = new CursorProviderModels(async () => {
    calls++;
    return ['auto - Auto', 'gpt-5.5 - GPT', 'grok-4.8-high - Grok 4.8', 'composer-2.5-fast - Composer 2.5 Fast', 'cursor-grok-4.5-high - Grok 4.5', 'grok-4.7-high - Grok 4.7 High',
      'grok-4.7-high - Grok 4.7 High (default)', 'grok-4.7-high-fast - Grok 4.7 High Fast\u200b'].join('\n');
  });
  const [first, second] = await Promise.all([adapter.getSupportedModels(), adapter.getSupportedModels()]);
  assert.equal(first, second);
  assert.equal(await adapter.getSupportedModels(), first);
  assert.equal(calls, 1);
  assert.equal(first.DEFAULT, 'grok-4.7-high');
  assert.equal(first.ACCOUNT_SCOPED, true);
  assert.deepEqual(first.OPTIONS, [
    { value: 'grok-4.7-high', label: 'Grok 4.7 High' },
    { value: 'grok-4.7-high-fast', label: 'Grok 4.7 High Fast' },
    { value: 'cursor-grok-4.5-high', label: 'Grok 4.5' },
    { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
  ]);
});

test('Cursor falls back on startup failure and keeps the last valid list on parse failure', async () => {
  const missing = new CursorProviderModels(async () => { throw new Error('offline'); });
  assert.equal(await missing.getSupportedModels(), CURSOR_PREDEFINED_MODELS);
  let output = 'grok-4.7-high - Grok 4.7 High';
  const adapter = new CursorProviderModels(async () => output);
  const first = await adapter.getSupportedModels();
  output = 'bad output';
  assert.equal(await adapter.getSupportedModels(0), first);
});

test('Cursor Premium only defaults to an included ID present in the CLI list', async () => {
  const adapter = new CursorProviderModels(async () => 'auto - Auto\ncomposer-2.5 - Composer 2.5\nclaude-x - Grok 4.7');
  const catalog = await adapter.getSupportedModels();
  assert.equal(catalog.DEFAULT, 'composer-2.5');
  assert.equal(catalog.OPTIONS.length, 1);
  assert.equal(CURSOR_PREDEFINED_MODELS.ACCOUNT_SCOPED, true);
  assert.ok(CURSOR_PREDEFINED_MODELS.OPTIONS.every(m => /^(?:cursor-grok-|grok-|composer-)/.test(m.value)));
});
