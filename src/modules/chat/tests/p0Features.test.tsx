import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import MultiModelLaunchPopover from '@/modules/chat/composer/MultiModelLaunchPopover';
import PromptStashControl from '@/modules/chat/composer/PromptStashControl';
import ReviewCommentsBar from '@/modules/chat/composer/ReviewCommentsBar';
import {
  popPromptStashEntry,
  resetPromptStashForTests,
  stashPromptText,
} from '@/modules/chat/utils/promptStashStore';
import {
  detectUsageLimitError,
  formatCountdownUntil,
} from '@/modules/chat/utils/usageLimitRecovery';
import {
  addReviewComment,
  formatReviewCommentsForPrompt,
  resetReviewCommentsForTests,
} from '@/shared/reviewComments';

afterEach(() => {
  cleanup();
  resetReviewCommentsForTests();
  resetPromptStashForTests();
});

describe('P0-1: usage limit error detection', () => {
  it('extracts reset timestamp from Claude pipe format and relative durations', () => {
    const claude = detectUsageLimitError('Claude AI usage limit reached|1765612800');
    assert.equal(claude.isUsageLimit, true);
    assert.equal(claude.resetAt?.getTime(), 1765612800 * 1000);

    const now = Date.parse('2026-12-13T10:00:00.000Z');
    const rel = detectUsageLimitError('Rate limit exceeded. Try again in 2h 15m', now);
    assert.equal(rel.isUsageLimit, true);
    assert.equal(rel.resetAt?.toISOString(), '2026-12-13T12:15:00.000Z');

    const long = detectUsageLimitError('Rate limit exceeded. Please wait, retry in 1 day 2 hours 15 minutes 30 seconds', now);
    assert.equal(long.resetAt?.toISOString(), '2026-12-14T12:15:30.000Z');

    assert.equal(detectUsageLimitError('Normal network timeout').isUsageLimit, false);
    assert.equal(formatCountdownUntil(now + 90 * 60_000, now), '1 小时 30 分钟');
  });
});

describe('P0-3: diff/file review comments store & composer bar', () => {
  it('formats multi-file review comments with safe backtick fences', () => {
    const item = addReviewComment({
      projectId: 'proj-1',
      source: 'file',
      filePath: 'src/demo.ts',
      rangeLabel: 'L10 to L12',
      startLine: 10,
      endLine: 12,
      excerpt: 'const tpl = ```nested```;\nreturn tpl;',
      fenceLanguage: 'ts',
      comment: 'Avoid nested triple backticks here',
    });

    const formatted = formatReviewCommentsForPrompt([item], 'Please fix this:');
    assert.ok(formatted.includes('Please fix this:'));
    assert.ok(formatted.includes('````ts'));
    assert.ok(formatted.includes('src/demo.ts'));
    assert.ok(formatted.includes('Avoid nested triple backticks here'));
  });

  it('renders and removes review comment chips in ReviewCommentsBar', () => {
    const onRemove = vi.fn();
    const item = addReviewComment({
      projectId: 'proj-bar',
      source: 'diff',
      filePath: 'server/index.ts',
      rangeLabel: '+42',
      startLine: 42,
      endLine: 42,
      excerpt: '+app.use(...)',
      fenceLanguage: 'diff',
      comment: '加一下权限中间件',
    });

    render(
      <ReviewCommentsBar
        comments={[item]}
        onRemove={onRemove}
        onUpdate={vi.fn()}
        onClearAll={vi.fn()}
      />,
    );

    assert.ok(screen.getByText('index.ts:+42'));
    fireEvent.click(screen.getByRole('button', { name: '移除批注 index.ts' }));
    assert.equal(onRemove.mock.calls.length, 1);
    assert.equal(onRemove.mock.calls[0][0], item.id);
  });
});

describe('P0-5: Prompt Stash store & control', () => {
  it('stashes and pops drafts cleanly without losing active text on swap', () => {
    const first = stashPromptText({ prompt: 'Long architecture refactor plan', projectName: 'mintcli' });
    assert.equal(first.ok, true);
    assert.ok(first.entry);

    const onReplaceInput = vi.fn();
    render(
      <PromptStashControl
        currentInput="Quick urgent question"
        projectName="mintcli"
        onReplaceInput={onReplaceInput}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /草稿栈/ }));
    fireEvent.click(screen.getByText('Long architecture refactor plan'));

    assert.equal(onReplaceInput.mock.calls.length, 1);
    assert.equal(onReplaceInput.mock.calls[0][0], 'Long architecture refactor plan');

    const remaining = popPromptStashEntry(
      JSON.parse(window.localStorage.getItem('mintcli:prompt-stash:v1') || '[]')[0]?.id,
    );
    assert.equal(remaining?.prompt, 'Quick urgent question');
  });
});

describe('Composer popovers portal outside overflow-hidden containers', () => {
  it('portals MultiModelLaunchPopover to document.body so PromptInput overflow-hidden cannot clip it', () => {
    const { container } = render(
      <div className="overflow-hidden">
        <MultiModelLaunchPopover
          projectPath="/tmp/demo"
          currentInput="Compare implementations"
        />
      </div>,
    );

    fireEvent.click(screen.getByRole('button', { name: '多模型并行发车' }));

    const dialog = screen.getByRole('dialog', { name: '多模型并行发车' });
    assert.equal(dialog.parentElement, document.body);
    assert.equal(container.contains(dialog), false);
    assert.ok(screen.getByText('每个模型分配独立 Git Worktree'));
    assert.ok(screen.getByRole('button', { name: /同时启动 2 个引擎/ }));
  });
});
