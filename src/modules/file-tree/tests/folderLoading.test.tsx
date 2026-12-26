import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import FileTree from '@/modules/file-tree/FileTree';
import type { Project } from '@/shared/types';

const getFiles = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({
  api: { getFiles }, readApiErrorMessage: (body: { error: string }) => body.error,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const project: Project = { projectId: 'p', displayName: 'root', path: '/root', fullPath: '/root' };
const folder = (name: string, parent = '/root') => ({ type: 'directory', name, path: parent + '/' + name });
const file = (name: string) => ({ type: 'file', name, path: '/root/src/' + name });
const src = folder('src');
const lib = folder('lib', src.path);
beforeEach(() => getFiles.mockReset());

it('opens one level at a time, reuses a closed folder and refreshes the visible levels', async () => {
  getFiles.mockResolvedValueOnce(Response.json([src])).mockResolvedValueOnce(Response.json([file('first.ts')]))
    .mockResolvedValueOnce(Response.json([src])).mockResolvedValueOnce(Response.json([file('second.ts')]));
  render(<FileTree selectedProject={project} />);
  const row = await screen.findByText('src');
  expect(getFiles.mock.calls.map(call => call[2])).toEqual([{ directory: '.' }]);
  fireEvent.click(row);
  await screen.findByText('first.ts');
  fireEvent.click(row);
  expect(screen.queryByText('first.ts')).toBeNull();
  fireEvent.click(row);
  await screen.findByText('first.ts');
  expect(getFiles).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByLabelText('fileTree.refresh'));
  await screen.findByText('second.ts');
  expect(screen.queryByText('first.ts')).toBeNull();
  expect(getFiles.mock.calls.map(call => call[2].directory)).toEqual(['.', src.path, '.', src.path]);
});

it('reveals a chat folder by opening each ancestor once, including unloaded levels', async () => {
  getFiles.mockResolvedValueOnce(Response.json([src])).mockResolvedValueOnce(Response.json([lib]))
    .mockResolvedValueOnce(Response.json([file('index.ts')]));
  render(<FileTree selectedProject={project} revealDirectory={{ path: 'src/lib/' }} />);
  await screen.findByText('index.ts');
  expect(getFiles.mock.calls.map(call => call[2].directory)).toEqual(['.', src.path, lib.path]);
});

it('aborts closed folders and never attaches an old reply after switching projects', async () => {
  let finish = (_value: Response) => {};
  getFiles.mockResolvedValueOnce(Response.json([src]))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json([file('fresh.ts')]));
  const view = render(<FileTree selectedProject={project} />);
  const row = await screen.findByText('src');
  fireEvent.click(row);
  await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
  fireEvent.click(row);
  expect(getFiles.mock.calls[1][1].signal.aborted).toBe(true);
  view.rerender(<FileTree selectedProject={{ ...project, projectId: 'new' }} />);
  await screen.findByText('fresh.ts');
  await act(async () => { finish(Response.json([file('old.ts')])); });
  expect(screen.queryByText('old.ts')).toBeNull();
  expect(screen.queryByText('src')).toBeNull();
});

it('searches collapsed folders, reports limited results and keeps the browsing state separate', async () => {
  getFiles.mockResolvedValueOnce(Response.json([src])).mockResolvedValueOnce(Response.json(
    [{ ...src, children: [file('Match.ts')] }], { headers: { 'X-File-Tree-Truncated': 'true' } },
  ));
  render(<FileTree selectedProject={project} />);
  await screen.findByText('src');
  const search = screen.getByPlaceholderText('fileTree.searchPlaceholder');
  fireEvent.change(search, { target: { value: 'ma' } });
  fireEvent.change(search, { target: { value: 'Match' } });
  await screen.findByText('Match.ts');
  expect(screen.getByText('fileTree.partialResults')).toBeTruthy();
  expect(getFiles.mock.calls.map(call => call[2])).toEqual([{ directory: '.' }, { match: 'match' }]);
  fireEvent.change(search, { target: { value: '' } });
  expect(screen.queryByText('Match.ts')).toBeNull();
  expect(screen.getByText('src')).toBeTruthy();
  expect(getFiles).toHaveBeenCalledTimes(2);
});

it('keeps the rest of the tree usable after a failed subdirectory request', async () => {
  getFiles.mockResolvedValueOnce(Response.json([src, file('README')]))
    .mockResolvedValueOnce(Response.json({ error: 'Directory not accessible' }, { status: 404 }));
  render(<FileTree selectedProject={project} />);
  fireEvent.click(await screen.findByText('src'));
  await screen.findByText('Directory not accessible');
  expect(screen.getByText('README')).toBeTruthy();
});

it('reuses full search results for refinements, but refreshes them on demand', async () => {
  getFiles.mockResolvedValueOnce(Response.json([src]))
    .mockResolvedValueOnce(Response.json([{ ...src, children: [file('Match.ts'), file('Match.js')] }]))
    .mockResolvedValueOnce(Response.json([src]))
    .mockResolvedValueOnce(Response.json([{ ...src, children: [file('Match.tsx')] }]));
  render(<FileTree selectedProject={project} />);
  await screen.findByText('src');
  const search = screen.getByPlaceholderText('fileTree.searchPlaceholder');
  fireEvent.change(search, { target: { value: 'match' } });
  await screen.findByText('Match.js');
  fireEvent.change(search, { target: { value: 'match.ts' } });
  expect(screen.queryByText('Match.js')).toBeNull();
  expect(screen.getByText('Match.ts')).toBeTruthy();
  expect(screen.queryByText('fileTree.searching')).toBeNull();
  fireEvent.click(screen.getByLabelText('fileTree.refresh'));
  await screen.findByText('Match.tsx');
  expect(getFiles.mock.calls.map(call => call[2])).toEqual([
    { directory: '.' }, { match: 'match' }, { directory: '.' }, { match: 'match.ts' },
  ]);
});
