import { expect, test } from 'vitest';

import { getAllSessions, sortProjects } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import type { Project } from '@/shared/types';

test('date sorting keeps stars first, ignores bad activity dates and refreshes replaced projects', () => {
  const project = (projectId: string, ...dates: string[]) => ({
    projectId, sessions: dates.map((createdAt, i) => ({ id: String(i), createdAt })),
  }) as Project;
  const pinned = { ...project('pinned'), isStarred: true };
  const old = project('old', '2020-03-01', '2021-01-01');
  const recent = project('recent', 'unknown', '2024-01-01');
  expect(sortProjects([old, recent, pinned], 'date')).toEqual([pinned, recent, old]);
  expect(getAllSessions(old).map(item => item.id)).toEqual(['1', '0']);
  expect(getAllSessions(old)).toBe(getAllSessions(old));
  const updated = project('old', '2025-01-01');
  expect(sortProjects([recent, updated], 'date')).toEqual([updated, recent]);
});
