import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { useProjectFileNames } from '@/shared/hooks/useProjectFileNames';

const getFiles = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({ api: { getFiles } }));

function fileResult(name: string, partial = false) {
  return Response.json([{ type: 'directory', path: '/p/src', name: 'src', children: [
    { type: 'file', name, path: '/p/src/' + name },
  ] }], { headers: partial ? { 'X-File-Tree-Truncated': 'true' } : {} });
}

beforeEach(() => getFiles.mockReset());

it('asks for a narrower match only when the previous page could be missing files', async () => {
  getFiles.mockResolvedValueOnce(fileResult('a.ts', true)).mockResolvedValueOnce(fileResult('new.ts'));
  const hook = renderHook((query: string) => useProjectFileNames('p', true, query), { initialProps: '' });
  await waitFor(() => expect(hook.result.current.files[0]?.name).toBe('a.ts'));
  hook.rerender('n');
  hook.rerender('new');
  await waitFor(() => expect(hook.result.current.files[0]?.relativePath).toBe('src/new.ts'));
  expect(getFiles.mock.calls.map(call => call[2])).toEqual([{ namesOnly: true, match: '' }, { namesOnly: true, match: 'new' }]);
  hook.rerender('new.ts');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
  expect(getFiles).toHaveBeenCalledTimes(2);
});

it('discards late results during a project switch and hides paths from the previous project', async () => {
  let finish = (_value: Response) => {};
  getFiles.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(fileResult('b.ts'));
  const hook = renderHook((id: string) => useProjectFileNames(id, true, ''), { initialProps: 'a' });
  hook.rerender('b');
  await waitFor(() => expect(hook.result.current.files[0]?.name).toBe('b.ts'));
  expect(getFiles.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => { finish(fileResult('a.ts')); });
  expect(hook.result.current.files.map(f => f.name)).toEqual(['b.ts']);
});
