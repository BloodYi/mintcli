import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type * as ReactI18next from 'react-i18next';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

/**
 * Opening the app without a session used to show "choose a project" and
 * nothing to type into as soon as there were two projects. It now starts a new
 * chat in the project used last, and the new-chat page itself switches the
 * project, taking along what was typed.
 */

const projectsResponse = vi.fn();

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof ReactI18next>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
    user: { saveDraft: () => Promise.resolve({ ok: true, status: 200 }) },
  },
}));

const buildProject = (id: string, lastActivity?: string): Project => ({
  projectId: id,
  path: `/repo/${id}`,
  fullPath: `/repo/${id}`,
  displayName: `Project ${id}`,
  isStarred: false,
  sessions: lastActivity ? [{ id: `session-${id}`, lastActivity }] : [],
  sessionMeta: { hasMore: false, total: lastActivity ? 1 : 0 },
});

const respondWith = (projects: Project[]) => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => projects });
};

const navigate = vi.fn();

const renderProjectsState = async (sessionId?: string) => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const seen: Array<string | undefined> = [];
  const view = renderHook(() => {
    const state = useProjectsState({
      sessionId,
      navigate,
      subscribe: () => () => undefined,
      isMobile: false,
      isSessionProcessing: () => false,
    });
    if (!state.isLoadingProjects) {
      seen.push(state.selectedProject?.projectId);
    }
    return state;
  });
  await waitFor(() => assert.equal(view.result.current.isLoadingProjects, false));
  return { ...view, seen };
};

const pretendPageLoad = (type: 'navigate' | 'reload') => {
  vi.spyOn(performance, 'getEntriesByType').mockImplementation((entryType) => (
    entryType === 'navigation' ? [{ type } as unknown as PerformanceEntry] : []
  ));
};

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  projectsResponse.mockReset();
  navigate.mockReset();
  pretendPageLoad('navigate');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

test('the page opens in the project with the newest chat when this browser has opened none yet', async () => {
  respondWith([
    buildProject('a', '2026-12-01T10:00:00Z'),
    buildProject('b', '2026-12-20T10:00:00Z'),
    buildProject('c'),
  ]);
  const { result } = await renderProjectsState();
  assert.equal(result.current.selectedProject?.projectId, 'b');
  assert.equal(result.current.selectedSession, null);
});

test('the project opened last in this browser comes before one with an older chat', async () => {
  localStorage.setItem('last-project', JSON.stringify({ projectId: 'c', at: Date.parse('2026-12-21T00:00:00Z') }));
  respondWith([buildProject('a', '2026-12-01T10:00:00Z'), buildProject('b', '2026-12-20T10:00:00Z'), buildProject('c')]);
  const { result } = await renderProjectsState();
  assert.equal(result.current.selectedProject?.projectId, 'c');
});

test('a chat held since then on another device decides over what this browser opened last', async () => {
  localStorage.setItem('last-project', JSON.stringify({ projectId: 'c', at: Date.parse('2026-12-19T00:00:00Z') }));
  respondWith([buildProject('a'), buildProject('b', '2026-12-20T10:00:00Z'), buildProject('c')]);
  const { result } = await renderProjectsState();
  assert.equal(result.current.selectedProject?.projectId, 'b');
});

test('a link that names a project opens that one', async () => {
  window.history.replaceState(null, '', '/?project=a&prompt=hello');
  respondWith([buildProject('a'), buildProject('b', '2026-12-20T10:00:00Z')]);
  const { result } = await renderProjectsState();
  assert.equal(result.current.selectedProject?.projectId, 'a');
});

test('unreadable or outdated storage falls back to what the server knows', async () => {
  localStorage.setItem('last-project', '{broken');
  respondWith([buildProject('a'), buildProject('b', '2026-12-20T10:00:00Z')]);
  const first = await renderProjectsState();
  assert.equal(first.result.current.selectedProject?.projectId, 'b');
  first.unmount();

  localStorage.setItem('last-project', JSON.stringify({ projectId: 'deleted', at: Date.now() }));
  const second = await renderProjectsState();
  assert.equal(second.result.current.selectedProject?.projectId, 'b');
});

test('choosing another project is remembered for the next visit', async () => {
  respondWith([buildProject('a'), buildProject('b', '2026-12-20T10:00:00Z')]);
  const { result } = await renderProjectsState();
  act(() => {
    result.current.sidebarSharedProps.onProjectSelect(result.current.projects[0]);
  });
  assert.equal(result.current.selectedProject?.projectId, 'a');
  assert.equal(JSON.parse(localStorage.getItem('last-project') ?? '{}').projectId, 'a');
});

test('a session link and an empty project list are left alone', async () => {
  respondWith([buildProject('a'), buildProject('b', '2026-12-20T10:00:00Z')]);
  const linked = await renderProjectsState('some-other-session');
  assert.equal(linked.result.current.selectedProject, null);
  linked.unmount();

  respondWith([]);
  const empty = await renderProjectsState();
  assert.equal(empty.result.current.selectedProject, null);
});

test('opening the app starts on the chat, reloading the page keeps the tab that was open', async () => {
  respondWith([buildProject('a')]);
  localStorage.setItem('activeTab', 'files');
  const opened = await renderProjectsState();
  assert.equal(opened.result.current.activeTab, 'chat');
  opened.unmount();

  localStorage.setItem('activeTab', 'files');
  pretendPageLoad('reload');
  const reloaded = await renderProjectsState();
  assert.equal(reloaded.result.current.activeTab, 'files');
});

test('the new-chat page switches the project and takes the typed text along', async () => {
  const drafts = await import('@/shared/chatDrafts');
  respondWith([buildProject('a'), buildProject('b', '2026-12-20T10:00:00Z'), buildProject('c')]);
  const { ProjectsStateProvider, useProjectMainState } = await import('@/modules/project-workspace/context/ProjectsStateContext');
  const { default: NewChatProjectPicker } = await import('@/modules/project-workspace/NewChatProjectPicker');
  const SelectedProject = () => <output>{useProjectMainState().selectedProject?.projectId}</output>;

  render(
    <ProjectsStateProvider navigate={navigate} subscribe={() => () => undefined} isMobile={false} isSessionProcessing={() => false}>
      <NewChatProjectPicker />
      <SelectedProject />
    </ProjectsStateProvider>,
  );
  const switchTo = (from: string, to: string) => {
    fireEvent.click(screen.getByRole('button', { name: `mainContent.switchProject: Project ${from}` }));
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(`Project ${to}`) }));
  };
  await waitFor(() => assert.equal(screen.getByRole('status').textContent, 'b'));

  drafts.writeDraftText('project:b', 'typed in b');
  switchTo('b', 'a');
  assert.equal(screen.getByRole('status').textContent, 'a');
  assert.equal(drafts.readDraftText('project:a'), 'typed in b');
  assert.equal(drafts.readDraftText('project:b'), '');

  // Text already waiting in the other project is never replaced; both stay where they are.
  drafts.writeDraftText('project:c', 'waiting in c');
  switchTo('a', 'c');
  assert.equal(drafts.readDraftText('project:c'), 'waiting in c');
  assert.equal(drafts.readDraftText('project:a'), 'typed in b');
});
