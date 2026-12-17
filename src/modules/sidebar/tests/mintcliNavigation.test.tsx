import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';
import { VersionDialog } from '@/modules/sidebar/modals/VersionDialog';
import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import SidebarCollapsed from '@/modules/sidebar/SidebarCollapsed';
import { useVersionCheck } from '@/modules/sidebar/hooks/useVersionCheck';

vi.mock('@/shared/constants', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  APP_DISPLAY_VERSION: '1.01',
  APP_COMMIT: 'a'.repeat(40),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const t = ((key: string) => key) as TFunction;
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('mintcli does not render community, issue or upstream update links even if stale props offer an update', () => {
  const common = { updateAvailable: true, restartRequired: false, onShowVersionModal: vi.fn(), onShowSettings: vi.fn(), t };
  const { container } = render(<><SidebarFooter {...common} currentVersion="1.0.0" /><SidebarCollapsed {...common} onExpand={vi.fn()} /></>);
  fireEvent.click(screen.getByText('mintcli v1.0.0'));
  fireEvent.click(screen.getByLabelText('version.updateAvailable'));
  expect(common.onShowVersionModal).toHaveBeenCalledTimes(2);
  expect(container.querySelectorAll('a')).toHaveLength(0);
  expect(screen.getByText('mintcli v1.0.0')).toBeTruthy();
  expect(screen.queryByText('actions.reportIssue')).toBeNull();
  expect(screen.queryByText('actions.joinCommunity')).toBeNull();
});

const headUrl = 'https://api.github.com/repos/BloodYi/mintcli/git/ref/heads/main';
const latest = 'b'.repeat(40);
it('checks once per login, omits credentials and allows a manual recheck', async () => {
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/health') return Response.json({ version: 'older' });
    if (url === headUrl) return Response.json({ object: { sha: latest } });
    return Response.json({ status: 'ahead' });
  });
  vi.stubGlobal('fetch', fetcher);
  const login = () => renderHook(() => useVersionCheck(), { wrapper: StrictMode });
  const first = login();
  await waitFor(() => expect(first.result.current.updateAvailable).toBe(true));
  expect(first.result.current.restartRequired).toBe(true);
  expect(fetcher).toHaveBeenCalledWith(headUrl, expect.objectContaining({ credentials: 'omit', referrerPolicy: 'no-referrer' }));
  expect(fetcher).toHaveBeenCalledTimes(3);
  await act(() => first.result.current.check());
  expect(fetcher).toHaveBeenCalledTimes(5);
  first.unmount();
  const next = login();
  await waitFor(() => expect(next.result.current.updateAvailable).toBe(true));
  expect(fetcher).toHaveBeenCalledTimes(8);
});

it('shows a retry on failure, then recognises the current build without comparing files', async () => {
  const fetcher = vi.fn(async (url: string) => url === '/health'
    ? Response.json({}) : new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetcher);
  const close = vi.fn();
  function View() {
    return <VersionDialog version={useVersionCheck()} open onOpenChange={close} />;
  }
  render(<View />);
  await screen.findByText('version.failed');
  expect(screen.getByText('v1.01 · aaaaaaaa')).toBeTruthy();
  fetcher.mockResolvedValueOnce(Response.json({ object: { sha: 'a'.repeat(40) } }));
  fireEvent.click(screen.getByText('version.check'));
  await screen.findByText('version.current');
  expect(fetcher).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByLabelText('common:buttons.close'));
  expect(close).toHaveBeenCalledWith(false);
});

it('does not advertise an upgrade when a revision is missing or has diverged', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === headUrl
    ? Response.json({ object: { sha: latest } }) : Response.json({ status: 'diverged' })));
  const signal = new AbortController().signal;
  expect((await api.appVersion.check('', signal)).status).toBe('unknown');
  expect((await api.appVersion.check('a'.repeat(40), signal)).status).toBe('custom');
});

it('distinguishes a local-only revision from a failed GitHub request', async () => {
  const fetcher = vi.fn(async (url: string) => url === headUrl
    ? Response.json({ object: { sha: latest } }) : new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetcher);
  const signal = new AbortController().signal;
  expect(await api.appVersion.check('a'.repeat(40), signal)).toEqual({ latest, status: 'custom' });
  fetcher
    .mockResolvedValueOnce(Response.json({ object: { sha: latest } }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(api.appVersion.check('a'.repeat(40), signal)).rejects.toThrow('Version check failed');
});

it.each([
  [[], 'current'],
  [['README.md', 'README.en.md', 'docs/setup.md'], 'current'],
  [['README.md', 'src/main.tsx'], 'available'],
])('checks changed files %j for deployable updates', async (paths, status) => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === headUrl
    ? Response.json({ object: { sha: latest } })
    : Response.json({ status: 'ahead', files: paths.map(filename => ({ filename })) })));
  expect((await api.appVersion.check('a'.repeat(40), new AbortController().signal)).status).toBe(status);
});
