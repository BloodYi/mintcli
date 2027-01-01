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
  APP_VERSION: '1.0.9',
  APP_SERVER_VERSION: '1.0.8',
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/hooks/useHostResources', () => ({
  useHostResources: () => ({ snapshot: { pressure: 'critical', warnings: ['CPU busy'] } }),
}));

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

it('keeps named footer controls separate from scrollable host and restart warnings on short screens', () => {
  const onShowSettings = vi.fn();
  const onShowVersionModal = vi.fn();
  render(<SidebarFooter updateAvailable={false} restartRequired currentVersion="1.0.9"
    onShowSettings={onShowSettings} onShowVersionModal={onShowVersionModal} t={t} />);

  const notices = screen.getByRole('status').parentElement;
  expect(notices?.textContent).toContain('version.restartRequired');
  expect(notices?.textContent).toContain('CPU busy');
  const settings = screen.getByRole('button', { name: 'actions.settings' });
  const version = screen.getByRole('button', { name: 'mintcli v1.0.9 · version.check' });
  for (const control of [settings, version, ...['总额度', '累计用量'].map(name => screen.getByRole('button', { name }))]) {
    expect(notices?.contains(control)).toBe(false);
  }
  fireEvent.click(settings);
  fireEvent.click(version);
  expect(onShowSettings).toHaveBeenCalledTimes(1);
  expect(onShowVersionModal).toHaveBeenCalledTimes(1);
});

const publishedUrl = 'https://api.github.com/repos/BloodYi/mintcli/contents/server/version.json?ref=main';
const github = (published: () => Response, running = '1.0.8') => {
  const fetcher = vi.fn(async (url: string) => url === '/health' ? Response.json({ version: running }) : published());
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
};

it('checks once per login, omits credentials and allows a manual recheck', async () => {
  const fetcher = github(() => Response.json({ version: '1.0.10' }), '1.0.7');
  const login = () => renderHook(() => useVersionCheck(), { wrapper: StrictMode });
  const first = login();
  await waitFor(() => expect(first.result.current.updateAvailable).toBe(true));
  await waitFor(() => expect(first.result.current.restartRequired).toBe(true));
  expect(fetcher).toHaveBeenCalledWith(publishedUrl, expect.objectContaining({ credentials: 'omit', referrerPolicy: 'no-referrer' }));
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(() => first.result.current.check());
  expect(fetcher).toHaveBeenCalledTimes(3);
  first.unmount();
  const next = login();
  await waitFor(() => expect(next.result.current.updateAvailable).toBe(true));
  expect(fetcher).toHaveBeenCalledTimes(5);
});

it('shows a retry on failure, then recognises the current build', async () => {
  const fetcher = github(() => new Response(null, { status: 403 }));
  const close = vi.fn();
  function View() {
    return <VersionDialog version={useVersionCheck()} open onOpenChange={close} />;
  }
  render(<View />);
  await screen.findByText('version.failed');
  expect(screen.getByText('v1.09')).toBeTruthy();
  fetcher.mockResolvedValueOnce(Response.json({ version: '1.0.9' }));
  fireEvent.click(screen.getByText('version.check'));
  await screen.findByText('version.current');
  expect(screen.getAllByText('v1.09')).toHaveLength(2);
  fireEvent.click(screen.getByLabelText('common:buttons.close'));
  expect(close).toHaveBeenCalledWith(false);
});

it('advertises only a higher published version', async () => {
  const status = async (published: () => Response) => {
    github(published);
    return (await api.appVersion.check('1.0.9', new AbortController().signal)).status;
  };
  expect(await status(() => Response.json({ version: '1.0.8' }))).toBe('current');
  expect(await status(() => Response.json({ version: '1.0.9' }))).toBe('current');
  expect(await status(() => Response.json({ version: '1.0.10' }))).toBe('available');
  // Nothing has been published with a version yet.
  expect(await status(() => new Response(null, { status: 404 }))).toBe('current');
});

it('asks for a restart only when the running server is older than the last server change', async () => {
  github(() => Response.json({ version: '1.0.9' }));
  const { result } = renderHook(() => useVersionCheck());
  await waitFor(() => expect(result.current.status).toBe('current'));
  await act(async () => {});
  expect(result.current.restartRequired).toBe(false);
});
