import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, test, vi } from 'vitest';

/**
 * Looking for TaskMaster starts a process on the server. It used to happen on every
 * page load, for everyone, together with four more TaskMaster requests.
 */

const installationStatus = vi.fn(async () => ({
  ok: true,
  json: async () => ({
    installation: { isInstalled: true },
    mcpServer: { hasMCPServer: true, isConfigured: true, config: { command: 'task-master-mcp' } },
  }),
}));
const describeProject = async (id: string) => ({
  ok: true,
  json: async () => ({ taskmaster: { hasTaskmaster: id === 'with-tasks' } }),
});
const projectTaskmaster = vi.fn(describeProject);
const tasks = vi.fn(async () => ({ ok: true, json: async () => ({ tasks: [{ id: 1, title: 'one', status: 'pending' }] }) }));

vi.mock('@/shared/api', () => ({ api: { projectTaskmaster, taskmaster: { installationStatus, tasks } } }));

const AUTH = { user: { id: 1 }, token: 'token', isLoading: false };
vi.mock('@/modules/auth', () => ({ useAuth: () => AUTH }));

const WEBSOCKET = { subscribe: () => () => undefined };
vi.mock('@/shared/context/WebSocketContext', () => ({ useWebSocket: () => WEBSOCKET }));

let tasksEnabled = false;
let preferencesChanged: () => void = () => undefined;
vi.mock('@/shared/userSettings', () => ({
  readUserPreference: (key: string, fallback: unknown) => (key === 'tasksEnabled' ? tasksEnabled : fallback),
  subscribeToUserPreferences: (listener: () => void) => { preferencesChanged = listener; return () => undefined; },
  writeUserPreference: vi.fn(),
}));

const { TaskMasterProvider, useTaskMaster } = await import('@/modules/task-master/context/TaskMasterContext');
const { TasksSettingsProvider, useTasksSettings } = await import('@/modules/task-master/context/TasksSettingsContext');

const Providers = ({ children }: { children: ReactNode }) => (
  <TasksSettingsProvider><TaskMasterProvider>{children}</TaskMasterProvider></TasksSettingsProvider>
);
const open = () => renderHook(() => ({ settings: useTasksSettings(), taskMaster: useTaskMaster() }), { wrapper: Providers });
const project = (projectId: string) => ({ projectId, displayName: projectId, fullPath: `/work/${projectId}` });
const settle = () => act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));

beforeEach(() => {
  localStorage.clear();
  tasksEnabled = false;
  for (const request of [installationStatus, projectTaskmaster, tasks]) request.mockClear();
  projectTaskmaster.mockImplementation(describeProject);
});

test('nothing is asked while tasks are off, and switching them on asks for the open project', async () => {
  const { result } = open();
  act(() => result.current.taskMaster.setCurrentProject(project('with-tasks')));
  await settle();
  for (const request of [installationStatus, projectTaskmaster, tasks]) assert.equal(request.mock.calls.length, 0);
  assert.equal(result.current.settings.isTaskMasterInstalled, null);

  tasksEnabled = true;
  act(() => preferencesChanged());
  await waitFor(() => assert.equal(result.current.taskMaster.tasks.length, 1));
  assert.equal(result.current.settings.isTaskMasterInstalled, true);
  assert.deepEqual(result.current.settings.mcpServerStatus, { hasMCPServer: true, isConfigured: true });
  for (const request of [installationStatus, projectTaskmaster, tasks]) assert.equal(request.mock.calls.length, 1);
});

test('an install found earlier is used at once and not looked for again until it is a day old', async () => {
  tasksEnabled = true;
  const first = open();
  await waitFor(() => assert.equal(first.result.current.settings.isTaskMasterInstalled, true));
  first.unmount();

  const second = open();
  assert.equal(second.result.current.settings.isTaskMasterInstalled, true, 'known on the first render');
  await settle();
  assert.equal(installationStatus.mock.calls.length, 1);
  second.unmount();

  const stored = JSON.parse(localStorage.getItem('taskmaster-installation')!);
  localStorage.setItem('taskmaster-installation', JSON.stringify({ ...stored, checkedAt: Date.now() - 25 * 60 * 60_000 }));
  const third = open();
  assert.equal(third.result.current.settings.isTaskMasterInstalled, true);
  await waitFor(() => assert.equal(installationStatus.mock.calls.length, 2));
});

test('a failed check is not remembered, and a damaged stored answer is ignored', async () => {
  tasksEnabled = true;
  localStorage.setItem('taskmaster-installation', '{"isInstalled":');
  installationStatus.mockRejectedValueOnce(new Error('offline'));
  const view = open();
  await waitFor(() => assert.equal(view.result.current.settings.isTaskMasterInstalled, false));
  view.unmount();
  const { result } = open();
  await waitFor(() => assert.equal(result.current.settings.isTaskMasterInstalled, true));
  // Looking again on request keeps the known answer when the server cannot be reached.
  installationStatus.mockRejectedValueOnce(new Error('offline'));
  await act(() => result.current.settings.checkInstallation());
  assert.equal(result.current.settings.isTaskMasterInstalled, true);
});

test('a full storage does not hide an installed TaskMaster', async () => {
  tasksEnabled = true;
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
  try {
    const { result } = open();
    await waitFor(() => assert.equal(result.current.settings.isTaskMasterInstalled, true));
    assert.deepEqual(result.current.settings.mcpServerStatus, { hasMCPServer: true, isConfigured: true });
    assert.ok(full.mock.calls.some(([key]) => key === 'taskmaster-installation'));
  } finally {
    full.mockRestore();
  }
});

test('a request that fails after the user has moved on empties no list, not even that of the project they came back to', async () => {
  tasksEnabled = true;
  let fail: (reason: Error) => void = () => undefined;
  tasks.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  projectTaskmaster.mockImplementation(async () => ({ ok: true, json: async () => ({ taskmaster: { hasTaskmaster: true } }) }));
  const { result } = open();
  act(() => result.current.taskMaster.setCurrentProject(project('first')));
  await waitFor(() => assert.equal(tasks.mock.calls.length, 1));
  act(() => result.current.taskMaster.setCurrentProject(project('second')));
  await waitFor(() => assert.equal(result.current.taskMaster.tasks.length, 1));
  act(() => result.current.taskMaster.setCurrentProject(project('first')));
  await waitFor(() => assert.equal(result.current.taskMaster.tasks.length, 1));
  assert.equal(tasks.mock.calls.length, 3);
  await act(async () => fail(new Error('offline')));
  assert.equal(result.current.taskMaster.tasks.length, 1);
  assert.equal(result.current.taskMaster.isLoadingTasks, false);
});

test('only a project with TaskMaster has its tasks loaded, and every project keeps its details', async () => {
  tasksEnabled = true;
  const { result } = open();
  act(() => result.current.taskMaster.setCurrentProject(project('plain')));
  await waitFor(() => assert.deepEqual(result.current.taskMaster.projectTaskMaster, { hasTaskmaster: false }));
  await settle();
  assert.equal(tasks.mock.calls.length, 0);

  act(() => result.current.taskMaster.setCurrentProject(project('with-tasks')));
  assert.equal(result.current.taskMaster.projectTaskMaster, null);
  await waitFor(() => assert.equal(result.current.taskMaster.nextTask?.title, 'one'));
  assert.equal(tasks.mock.calls.length, 1);
  assert.deepEqual(Object.keys(result.current.taskMaster.taskMasterByProject).sort(), ['plain', 'with-tasks']);

  act(() => result.current.taskMaster.setCurrentProject(project('plain')));
  assert.deepEqual(result.current.taskMaster.projectTaskMaster, { hasTaskmaster: false }, 'known from the earlier visit');
  assert.deepEqual(result.current.taskMaster.tasks, []);
});
