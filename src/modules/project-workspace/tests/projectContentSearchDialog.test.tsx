import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import ProjectContentSearchDialog from '@/modules/project-workspace/ProjectContentSearchDialog';
import type { Project } from '@/shared/types';

const search = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({ api: { searchProjectContent: search } }));

test('changing projects immediately disables Enter on old matches', async () => {
  const onOpenMatch = vi.fn();
  const dialog = (projectId: string) => (
    <ProjectContentSearchDialog open onClose={vi.fn()} project={{ projectId } as Project} onOpenMatch={onOpenMatch} />
  );
  search.mockResolvedValue(Response.json({
    totalMatches: 1, matches: [{
      filePath: '/a/code.ts', relativePath: 'code.ts', line: 1, column: 8,
      lineText: 'target TARGET', matchText: 'TARGET',
    }],
  }));
  const view = render(dialog('a'));
  fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'TARGET' } });
  await screen.findByText('code.ts');
  expect(document.querySelector('mark')?.textContent).toBe('TARGET');
  view.rerender(dialog('b'));
  fireEvent.keyDown(window, { key: 'Enter' });
  expect(onOpenMatch).not.toHaveBeenCalled();
});
