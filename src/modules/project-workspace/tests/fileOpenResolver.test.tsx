import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { Project } from '@/shared/types';

/**
 * Regression guard: an absolute path must open the file it names.
 *
 * `findBestMatch` falls back to matching by filename, which is what makes bare
 * references like `foo.ts` work. Applied to an absolute path it silently
 * rewrote the reference: asking for `/home/user/.config/CLAUDE.md` opened the
 * project's own `CLAUDE.md` — a different file, with no error, indistinguishable
 * from the right one.
 */

const getFiles = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { getFiles: (...args: unknown[]) => getFiles(...args) },
}));

const { useFileOpenResolver } = await import('@/modules/project-workspace/hooks/useFileOpenResolver');

const ROOT = '/home/odoo/workspace/personal';
const project: Project = { projectId: 'p1', displayName: 'personal', fullPath: ROOT };

const tree = [
  { type: 'file', name: 'CLAUDE.md', path: `${ROOT}/CLAUDE.md` },
  {
    type: 'directory',
    name: 'src',
    path: `${ROOT}/src`,
    children: [{ type: 'file', name: 'foo.ts', path: `${ROOT}/src/foo.ts` }],
  },
];

const setup = () => {
  getFiles.mockReset();
  getFiles.mockResolvedValue({ ok: true, json: async () => tree });
  const onFileOpen = vi.fn();
  const { result } = renderHook(() => useFileOpenResolver(project, onFileOpen));
  return { resolve: result.current, onFileOpen };
};

test('an absolute path outside the project is passed through untouched', async () => {
  const { resolve, onFileOpen } = setup();
  resolve('/home/odoo/.claude/CLAUDE.md');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], '/home/odoo/.claude/CLAUDE.md');
  // It does not even need the tree, so no request goes out.
  assert.equal(getFiles.mock.calls.length, 0);
});

test('an absolute path inside the project resolves to itself, as before', async () => {
  const { resolve, onFileOpen } = setup();
  resolve(`${ROOT}/src/foo.ts`);
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], `${ROOT}/src/foo.ts`);
});

test('partial references still match against the tree', async () => {
  const { resolve, onFileOpen } = setup();
  resolve('foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], `${ROOT}/src/foo.ts`);

  const second = setup();
  second.resolve('src/foo.ts');
  await waitFor(() => assert.equal(second.onFileOpen.mock.calls.length, 1));
  assert.equal(second.onFileOpen.mock.calls[0][0], `${ROOT}/src/foo.ts`);
});

test('diffInfo and line survive the absolute-path shortcut', async () => {
  const { resolve, onFileOpen } = setup();
  const diffInfo = { old_string: 'a', new_string: 'b' };
  resolve('/home/odoo/.claude/CLAUDE.md', diffInfo, 150);
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.deepEqual(onFileOpen.mock.calls[0].slice(1), [diffInfo, 150]);
});

test('surrounding whitespace never reaches the API as part of the path', async () => {
  const { resolve, onFileOpen } = setup();
  resolve('  /home/odoo/.claude/CLAUDE.md ');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], '/home/odoo/.claude/CLAUDE.md');

  const second = setup();
  second.resolve('nope.ts ');
  await waitFor(() => assert.equal(second.onFileOpen.mock.calls.length, 1));
  assert.equal(second.onFileOpen.mock.calls[0][0], 'nope.ts');
});

test('switching projects cancels a relative lookup and never opens a late result in the new workspace', async () => {
  let finish = (_value: Response) => {};
  getFiles.mockReset().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  const open = vi.fn();
  const hook = renderHook((id: string) => useFileOpenResolver({ ...project, projectId: id }, open), { initialProps: 'first' });
  hook.result.current('foo.ts');
  assert.deepEqual(getFiles.mock.calls[0][2], { namesOnly: true, match: 'foo.ts' });
  hook.rerender('next');
  assert.equal(getFiles.mock.calls[0][1].signal.aborted, true);
  finish(Response.json(tree));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(open.mock.calls.length, 0);
});

test('a transient lookup failure does not permanently cache a missing file', async () => {
  const { resolve, onFileOpen } = setup();
  getFiles.mockRejectedValueOnce(new Error('offline'));
  resolve('foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls[0]?.[0], 'foo.ts'));
  resolve('foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls[1]?.[0], ROOT + '/src/foo.ts'));
  assert.equal(getFiles.mock.calls.length, 2);
});

const nested = {
  type: 'directory',
  name: 'archive',
  path: ROOT + '/archive',
  children: [
    { type: 'file', name: 'CLAUDE.md', path: ROOT + '/archive/CLAUDE.md' },
    { type: 'directory', name: 'src', path: ROOT + '/archive/src', children: [
      { type: 'file', name: 'foo.ts', path: ROOT + '/archive/src/foo.ts' },
    ] },
  ],
};

test('a project-relative path takes priority over an earlier identical suffix in another folder', async () => {
  const { resolve, onFileOpen } = setup();
  getFiles.mockResolvedValueOnce(Response.json([nested, ...tree]));
  resolve('./src/foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], ROOT + '/src/foo.ts');
});

test('a truncated page never substitutes a similarly named file for a path beyond the result limit', async () => {
  const { resolve, onFileOpen } = setup();
  getFiles.mockResolvedValueOnce(Response.json([nested], { headers: { 'X-File-Tree-Truncated': 'true' } }));
  resolve('src/foo.ts', undefined, 23);
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.deepEqual(onFileOpen.mock.calls[0], ['src/foo.ts', undefined, 23]);
});

test('a root file still opens from a truncated page even when another match was returned first', async () => {
  const { resolve, onFileOpen } = setup();
  getFiles.mockResolvedValueOnce(Response.json([nested, ...tree], { headers: { 'X-File-Tree-Truncated': 'true' } }));
  resolve('CLAUDE.md');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], ROOT + '/CLAUDE.md');
});

test('simultaneous references share the lookup but never pick an arbitrary ambiguous file', async () => {
  const { resolve, onFileOpen } = setup();
  getFiles.mockResolvedValueOnce(Response.json([nested, ...tree]));
  resolve('foo.ts');
  resolve('src/foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 2));
  assert.equal(getFiles.mock.calls.length, 1);
  assert.deepEqual(onFileOpen.mock.calls.map(args => args[0]), ['foo.ts', ROOT + '/src/foo.ts']);
});

test('a missing qualified path is not redirected to a different directory with the same basename', async () => {
  const { resolve, onFileOpen } = setup();
  resolve('other/foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], 'other/foo.ts');
});
