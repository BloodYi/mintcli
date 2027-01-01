import fs from 'node:fs/promises';

import { AppError } from '@/shared/index.js';

type BridgeOptions = {
  baseUrl?: string;
  credentialsFile?: string;
  fetch?: typeof globalThis.fetch;
};

function readSetting(text: string, key: string): string {
  const line = text.split(/\r?\n/).find(value => value.trim().startsWith(key + '='));
  if (!line) return '';
  const value = line.trim().slice(key.length + 1).trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value) as string; } catch { return ''; }
  }
  return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : value.replace(/\s+#.*$/, '');
}

const unavailable = () => new AppError('Antigravity 服务暂时无法连接，请稍后重试。', {
  code: 'ANTIGRAVITY_UNAVAILABLE', statusCode: 502,
});

/** Used by the module routes and transport tests; connects only to the existing local agy web service. */
export function createAntigravityBridge(options: BridgeOptions = {}) {
  const url = new URL(options.baseUrl || process.env.ANTIGRAVITY_WEB_URL || 'http://127.0.0.1:3121');
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Antigravity bridge requires a loopback HTTP origin');
  }
  const fetcher = options.fetch || globalThis.fetch;
  let cookie = '';
  let loginPending: Promise<string> | null = null;
  let operation: Promise<unknown> = Promise.resolve();
  const serial = <T>(action: () => Promise<T>): Promise<T> => {
    const next = operation.then(action, action);
    operation = next.catch(() => {});
    return next;
  };

  const login = async () => {
    if (loginPending) return loginPending;
    loginPending = (async () => {
      let text = '';
      try {
        text = await fs.readFile(options.credentialsFile || process.env.ANTIGRAVITY_ENV_FILE
          || '/home/ubuntu/.agychat.env', 'utf8');
      } catch { /* An agy service with authentication disabled also accepts an empty login. */ }
      const response = await fetcher(new URL('/api/login', url), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: readSetting(text, 'BASIC_AUTH_USER'),
          password: readSetting(text, 'BASIC_AUTH_PASS'),
        }),
      });
      if (!response.ok) throw unavailable();
      const value = response.headers.get('set-cookie')?.match(/(?:^|,\s*)agy_session=([^;,\s]+)/)?.[1];
      if (!value) throw unavailable();
      cookie = 'agy_session=' + value;
      return cookie;
    })();
    try { return await loginPending; } finally { loginPending = null; }
  };

  const send = async (
    method: string,
    target: string,
    body?: unknown,
    signal?: AbortSignal,
    contentType?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> => {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        signal?.throwIfAborted();
        if (!cookie) await login();
        signal?.throwIfAborted();
        const response = await fetcher(new URL(target, url), {
          method, redirect: 'error', signal,
          headers: {
            ...(extraHeaders || {}),
            Cookie: cookie,
            ...(body === undefined ? {} : { 'Content-Type': contentType || 'application/json' }),
          },
          body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
        });
        if (response.status !== 401) return response;
        await response.body?.cancel();
        cookie = '';
      }
      throw unavailable();
    } catch (error) {
      if (signal?.aborted) throw error;
      throw unavailable(); // Never include upstream URLs, credentials or fetch bodies in public errors.
    }
  };

  // The generic proxy must never expose private background account operations.
  const request = async (...args: Parameters<typeof send>): Promise<Response> => {
    const [, target] = args;
    if (!target.startsWith('/api/') || target.includes('..') || target.includes('\\')
      || !/^\/api\/(?:accounts(?:\/(?:add|switch|[^/?]+(?:\/(?:verification|quota|credits))?))?|acp-info|inspect-route|quota|models|chat|upload|download|fs|agy-fast\/(?:status|check-update|update|config)|think-translate\/(?:config|translate)|conversations(?:\/search|\/[^/?]+(?:\/(?:messages|activate|pin|recall))?)?|turns\/[^/?]+(?:\/(?:events|stop|messages))?)(?:\?[^#]*)?$/.test(target)) {
      throw new AppError('不支持的 Antigravity 操作。', { code: 'INVALID_ANTIGRAVITY_PATH', statusCode: 400 });
    }
    return send(...args);
  };

  const switchAccount = async (body: unknown, signal?: AbortSignal) => {
      const id = body && typeof body === 'object' ? (body as Record<string, unknown>).id : null;
      if (typeof id !== 'string' || !id || id.length > 256 || /[\\/\u0000-\u001f]/.test(id)) {
        throw new AppError('请选择已保存的 Antigravity 账号。', { code: 'INVALID_ANTIGRAVITY_ACCOUNT', statusCode: 400 });
      }
      const listing = await request('GET', '/api/accounts', undefined, signal);
      if (!listing.ok) throw unavailable();
      const data = await listing.json() as { accounts?: { id: string; active?: boolean }[] };
      if (!data.accounts?.some(account => account.id === id)) {
        throw new AppError('这个 Antigravity 账号不存在，请刷新账号列表。', { code: 'ANTIGRAVITY_ACCOUNT_NOT_FOUND', statusCode: 404 });
      }
      if (data.accounts.some(account => account.id === id && account.active)) return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
      return request('POST', '/api/accounts/switch', { id }, signal);
  };
  return {
    request,
    switchAccount(body: unknown, signal?: AbortSignal) { return serial(() => switchAccount(body, signal)); },
    startChatForAccount(id: unknown, payload: unknown, signal?: AbortSignal) {
      return serial(async () => {
        if (id) { const selected = await switchAccount({ id }, signal); if (!selected.ok) return selected; }
        const body = id && payload && typeof payload === 'object' ? { ...(payload as Record<string, unknown>), account_id: id } : payload;
        return request('POST', '/api/chat', body, signal);
      });
    },
    /** Used by agent-connections to start only the requested account's idle subscription window. */
    async startQuotaWindow(id: string, model: string, signal: AbortSignal): Promise<void> {
      if (!id || id.length > 256 || /[\\/\u0000-\u001f]|\.\./.test(id)
        || !/^(?:Gemini Models|Claude and GPT models)$/i.test(model)) {
        throw new AppError('不支持该 Antigravity 账号或额度组。', { code: 'INVALID_AGY_QUOTA_WINDOW', statusCode: 400 });
      }
      signal.throwIfAborted();
      try {
        const response = await send('POST', '/api/internal/quota-window', { account_id: id, group: model }, signal);
        if (!response.ok) {
          await response.body?.cancel();
          throw unavailable();
        }
        const body = await response.json() as { ok?: boolean; account_id?: string; group?: string };
        if (body.ok !== true || body.account_id !== id || body.group !== model) throw unavailable();
      } catch {
        signal.throwIfAborted();
        throw new AppError('Antigravity 未确认启动额度窗口。', { code: 'AGY_QUOTA_WINDOW_FAILED', statusCode: 502 });
      }
    },
    async quotaForAccount(id: string, force: boolean, options?: { includeCredits?: boolean; signal?: AbortSignal }) {
      if (typeof id !== 'string' || !id || id.length > 256 || /[\\/\u0000-\u001f]/.test(id)) {
        throw new AppError('请选择已保存的 Antigravity 账号。', { code: 'INVALID_ANTIGRAVITY_ACCOUNT', statusCode: 400 });
      }
      const query = '?force=' + Boolean(force) + (options?.includeCredits === false ? '&credits=false' : '');
      const response = await request('GET', '/api/accounts/' + encodeURIComponent(id) + '/quota' + query, undefined, options?.signal);
      if (!response.ok) return response;
      const body = await response.json() as Record<string, unknown>;
      if (typeof body.account_id === 'string' && body.account_id && body.account_id !== id) {
        throw new AppError('返回的 agy 账号额度与请求账号不匹配，请稍后重试。', { code: 'AGY_QUOTA_ACCOUNT_MISMATCH', statusCode: 409 });
      }
      return new Response(JSON.stringify(body), {
        status: response.status,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    async getAccountCredits(id: string) {
      if (typeof id !== 'string' || !id || id.length > 256 || /[\\/\u0000-\u001f]/.test(id)) {
        throw new AppError('请选择已保存的 Antigravity 账号。', { code: 'INVALID_ANTIGRAVITY_ACCOUNT', statusCode: 400 });
      }
      return request('GET', '/api/accounts/' + encodeURIComponent(id) + '/credits');
    },
    async setAccountCredits(id: string, useG1Credits: boolean) {
      if (typeof id !== 'string' || !id || id.length > 256 || /[\\/\u0000-\u001f]/.test(id)) {
        throw new AppError('请选择已保存的 Antigravity 账号。', { code: 'INVALID_ANTIGRAVITY_ACCOUNT', statusCode: 400 });
      }
      return request('POST', '/api/accounts/' + encodeURIComponent(id) + '/credits', { use_g1_credits: Boolean(useG1Credits) });
    },
  };
}

/** Used by authenticated routes, providers, account management and monitoring to share a private agy session. */
export const antigravityBridge = createAntigravityBridge();
