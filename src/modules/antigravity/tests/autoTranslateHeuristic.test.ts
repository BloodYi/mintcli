import assert from 'node:assert/strict';

import { test } from 'vitest';

import { shouldAutoTranslateThinking } from '@/modules/antigravity/hooks/useThinkTranslate';

test('auto-translates English thinking and replies', () => {
  assert.equal(shouldAutoTranslateThinking('The user wants the translation to run for every CLI.'), true);
  assert.equal(shouldAutoTranslateThinking('Let me check the deploy script first.'), true);
});

test('auto-translates English prose mixed into Chinese text', () => {
  assert.equal(shouldAutoTranslateThinking('我先看一下配置。Then I will rebuild the client and verify it.'), true);
});

test('leaves Chinese text alone when only proper nouns and code are English', () => {
  assert.equal(shouldAutoTranslateThinking('已经在 Claude Code 和 Visual Studio Code 里验证，React 组件正常。'), false);
  assert.equal(shouldAutoTranslateThinking('改动在 `src/modules/chat/transcript/MessageComponent.tsx`，运行 `npm run build` 即可。'), false);
  assert.equal(shouldAutoTranslateThinking('代码如下：\n```ts\nconst value = await fetch(url).then((res) => res.json());\n```\n完成。'), false);
  assert.equal(shouldAutoTranslateThinking('参考 https://example.com/docs/getting-started 和 server/index.ts'), false);
});

test('ignores empty and very short text', () => {
  assert.equal(shouldAutoTranslateThinking(''), false);
  assert.equal(shouldAutoTranslateThinking('ok'), false);
});
