import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SESSION_MESSAGES_PAGE_SIZE } from '@/shared/constants';

const token = () => {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '');
  const now = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'HS256' })}.${encode({ iat: now, exp: now + 600 })}.signature`;
};
const requested = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([url]) => String(url));

/** Loads fresh copies of the modules, as a page load does, and runs the startup requests for `path`. */
async function openPage(path: string, fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubEnv('VITE_IS_PLATFORM', 'false');
  vi.stubGlobal('fetch', fetchMock);
  vi.resetModules();
  vi.doMock('@/modules/project-workspace', () => ({}));
  vi.doMock('@/modules/chat/ChatInterface', () => ({}));
  window.history.replaceState(null, '', path);
  await import('@/startup');
  return { api: (await import('@/shared/api')).api, wasSentAhead: (await import('@/shared/sentAhead')).wasSentAhead };
}

beforeEach(() => { localStorage.setItem('auth-token', token()); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

it('asks at startup for exactly what the first screen then reads, and hands each answer out once', async () => {
  const fetchMock = vi.fn(async (url: string, _request?: RequestInit) => Response.json({ url }));
  const { api, wasSentAhead } = await openPage('/session/some-id', fetchMock);
  const sentAtStartup = requested(fetchMock);

  const page = { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 };
  const answers = await Promise.all([
    api.auth.status(), api.auth.user(), api.user.onboardingStatus(), api.user.preferences(), api.projects(),
    api.agentConnections.list('known'), api.sessionDetails('some-id'), api.providers.sessionMessages('some-id', page),
  ]);
  expect(requested(fetchMock)).toEqual(sentAtStartup);
  expect(await Promise.all(answers.map(async (answer) => (await answer.json()).url))).toEqual(sentAtStartup);
  expect(answers.every(wasSentAhead)).toBe(true);
  expect(fetchMock.mock.calls.every(([, request]) => new Headers(request?.headers).get('Authorization')?.startsWith('Bearer '))).toBe(true);

  const again = await api.providers.sessionMessages('some-id', page);
  expect(requested(fetchMock)).toHaveLength(sentAtStartup.length + 1);
  expect(wasSentAhead(again)).toBe(false);
});

it('asks for nothing before sign-in, or on the guest and OAuth pages', async () => {
  const fetchMock = vi.fn(async () => Response.json({}));
  await openPage('/guest/some-token', fetchMock);
  await openPage('/oauth/authorize', fetchMock);
  localStorage.clear();
  await openPage('/session/some-id', fetchMock);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('sends a request again when its early copy failed, was refused, or is too old', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let early = true;
  const fetchMock = vi.fn(async (url: string) => {
    if (!early) return Response.json({ late: true });
    if (url === '/api/projects') throw new TypeError('network');
    return url === '/api/auth/user' ? new Response(null, { status: 502 }) : Response.json({ late: false });
  });
  const { api } = await openPage('/', fetchMock);
  early = false;

  expect(await (await api.projects()).json()).toEqual({ late: true });
  expect(await (await api.auth.user()).json()).toEqual({ late: true });
  expect(await (await api.auth.status()).json()).toEqual({ late: false });
  vi.setSystemTime(Date.now() + 16_000);
  expect(await (await api.user.onboardingStatus()).json()).toEqual({ late: true });
});

it('lets the reader give up on an answer that is still on its way', async () => {
  const fetchMock = vi.fn((_url: string, request: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(request.signal!.reason);
    if (request.signal!.aborted) abort(); else request.signal!.addEventListener('abort', abort);
  }));
  const { api } = await openPage('/session/some-id', fetchMock);
  const controller = new AbortController();
  const read = api.providers.sessionMessages('some-id', { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }, { signal: controller.signal });
  controller.abort();
  await expect(read).rejects.toThrow(/abort/i);
});

it('ignores a startup response after the signed-in account changes', async () => {
  const fetchMock = vi.fn(async (_url: string, request: RequestInit) =>
    Response.json({ auth: new Headers(request.headers).get('Authorization') }));
  const { api, wasSentAhead } = await openPage('/', fetchMock);
  localStorage.setItem('auth-token', token() + '2');
  const response = await api.projects();
  expect(wasSentAhead(response)).toBe(false);
  expect(await response.json()).toEqual({ auth: 'Bearer ' + localStorage.getItem('auth-token') });
});
