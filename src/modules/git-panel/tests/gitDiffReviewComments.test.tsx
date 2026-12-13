import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, it } from 'vitest';

import GitDiffViewer from '@/modules/git-panel/GitDiffViewer';
import { getReviewCommentsForProject, resetReviewCommentsForTests } from '@/shared/reviewComments';

afterEach(() => {
  cleanup();
  resetReviewCommentsForTests();
});

describe('GitDiffViewer line review comments & split/search controls', () => {
  it('lets a user click a diff line and append a review comment to the composer store', () => {
    const sampleDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ a/src/app.ts',
      '@@ -1,2 +1,2 @@',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      ' export default newVal;',
    ].join('\n');

    render(
      <GitDiffViewer
        diff={sampleDiff}
        isMobile={false}
        wrapText={false}
        filePath="src/app.ts"
        projectId="proj-diff"
      />,
    );

    fireEvent.click(screen.getByText('+const newVal = 2;'));
    const textarea = screen.getByPlaceholderText(/写下针对所选改动的批注/);
    fireEvent.change(textarea, { target: { value: '请把常量名改得更明确' } });
    fireEvent.click(screen.getByRole('button', { name: /加入对话批注/ }));

    const stored = getReviewCommentsForProject('proj-diff');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].filePath, 'src/app.ts');
    assert.equal(stored[0].rangeLabel, '+1');
    assert.equal(stored[0].comment, '请把常量名改得更明确');
  });

  it('switches to split diff mode without crashing', () => {
    const sampleDiff = '@@ -1 +1 @@\n-old\n+new\n';
    render(<GitDiffViewer diff={sampleDiff} isMobile={false} wrapText={false} />);
    fireEvent.click(screen.getByRole('button', { name: '分栏' }));
    assert.ok(screen.getByText('-old'));
    assert.ok(screen.getByText('+new'));
  });
});
