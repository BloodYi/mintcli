import {
  expireAuthSession,
  getStoredAuthToken,
  storeAuthToken,
} from '@/shared/authToken';
import { fetchUnlessSentAhead } from '@/shared/sentAhead';
import { IS_PLATFORM, isNewerVersion } from '@/shared/utils';
import { readVoiceConfig, voiceConfigHeaders } from '@/shared/voiceConfig';
import type { ApiProtocol } from '@/shared/types';

// Headers are a plain record rather than the full `HeadersInit` union so the
// defaults below can be merged with a caller's headers by spreading.
export type ApiRequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
};

export type UploadProgressInfo = {
  loaded: number;
  total: number;
  percent: number;
};

export type UploadFilesOptions = {
  onProgress?: (progress: UploadProgressInfo) => void;
  signal?: AbortSignal;
};

const createAbortError = (message = 'Upload canceled'): Error => {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
};

const isMockedFn = (fn: unknown): boolean =>
  typeof fn === 'function' && ('mock' in fn || 'getMockName' in fn);

const getFormDataTotalBytes = (formData: FormData): number => {
  let total = 0;
  for (const value of formData.getAll('files')) {
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      total += value.size;
    }
  }
  return total;
};

/**
 * Uploads multipart FormData with real byte-level progress via XMLHttpRequest
 * while matching `authenticatedFetch`'s auth/token-refresh/session-expiry
 * semantics. Falls back to `authenticatedFetch` when XMLHttpRequest is absent
 * or when a test harness mocks global `fetch` without mocking `XMLHttpRequest`.
 */
const uploadFormDataWithProgress = (
  url: string,
  formData: FormData,
  options: UploadFilesOptions = {},
): Promise<Response> => {
  const totalFallback = getFormDataTotalBytes(formData);
  const preferFetchFallback =
    typeof XMLHttpRequest === 'undefined'
    || (isMockedFn(globalThis.fetch) && !isMockedFn(globalThis.XMLHttpRequest));

  if (preferFetchFallback) {
    if (options.signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    return authenticatedFetch(url, {
      method: 'POST',
      headers: {},
      body: formData,
      signal: options.signal,
    }).then((response) => {
      if (response.ok) {
        const finalTotal = totalFallback || 1;
        options.onProgress?.({ loaded: finalTotal, total: finalTotal, percent: 100 });
      }
      return response;
    });
  }

  return new Promise<Response>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);

    const token = getStoredAuthToken();
    if (!IS_PLATFORM && token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }
    xhr.setRequestHeader('Cache-Control', 'no-store');

    const handleAbortSignal = () => {
      xhr.abort();
    };
    const cleanup = () => {
      options.signal?.removeEventListener('abort', handleAbortSignal);
    };

    if (options.signal) {
      options.signal.addEventListener('abort', handleAbortSignal, { once: true });
    }

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        const total = event.lengthComputable && event.total > 0 ? event.total : totalFallback;
        if (total <= 0) {
          return;
        }
        // Keep 100% for the server response so the UI distinguishes network
        // transfer completion from the server finishing disk persistence.
        const percent = Math.min(99, Math.max(0, Math.round((event.loaded / total) * 100)));
        options.onProgress?.({ loaded: event.loaded, total, percent });
      };

      xhr.upload.onload = () => {
        const total = totalFallback || 1;
        options.onProgress?.({ loaded: total, total, percent: 99 });
      };
    }

    xhr.onload = () => {
      cleanup();
      const refreshedToken = xhr.getResponseHeader('X-Refreshed-Token');
      if (refreshedToken) {
        storeAuthToken(refreshedToken);
      }
      if (xhr.status === 401 && xhr.getResponseHeader('X-Auth-Error')) {
        expireAuthSession();
      }

      const status = xhr.status >= 200 && xhr.status <= 599 ? xhr.status : 500;
      const headers = new Headers();
      const contentType = xhr.getResponseHeader('Content-Type');
      if (contentType) {
        headers.set('Content-Type', contentType);
      }
      if (status >= 200 && status < 300) {
        const finalTotal = totalFallback || 1;
        options.onProgress?.({ loaded: finalTotal, total: finalTotal, percent: 100 });
      }
      const body = status === 204 || status === 304 ? null : (xhr.responseText ?? '');
      resolve(new Response(body, { status, statusText: xhr.statusText || '', headers }));
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error('Upload failed. Check your connection and try again.'));
    };

    xhr.onabort = () => {
      cleanup();
      reject(createAbortError());
    };

    xhr.send(formData);
  });
};

/** What `authenticatedFetch` passes to `fetch`. Exported for startup.ts, which sends requests before anything reads them. */
export const authenticatedRequest = (options: ApiRequestOptions = {}): RequestInit => {
  const token = getStoredAuthToken();

  const defaultHeaders: Record<string, string> = {};

  // Only set Content-Type for non-FormData requests
  if (!(options.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  return {
    ...options,
    // Every response here can carry X-Refreshed-Token or X-Auth-Error, and a
    // served-from-cache response replays the headers it was stored with. Those
    // headers describe one moment in one session, so they must never be reused:
    // a stale X-Refreshed-Token overwrote the current token with an expired one
    // on every start, which then got discarded as expired.
    cache: 'no-store',
    headers: {
      ...defaultHeaders,
      ...options.headers,
    },
  };
};

// Utility function for authenticated API calls
export const authenticatedFetch = (
  url: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  return fetchUnlessSentAhead(url, authenticatedRequest(options)).then((response) => {
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken) {
      storeAuthToken(refreshedToken);
    }
    // Belt and braces for any path that still reaches a cached response: only a
    // real rejection ends the session. Note that a revalidated response surfaces
    // its stored status (typically 200), not the 304 from the wire, so the
    // header alone says nothing about the current request.
    if (response.status === 401 && response.headers.get('X-Auth-Error')) {
      expireAuthSession();
    }
    return response;
  });
};

// ─── Request helpers ────────────────────────────────────────────────────────
// Every endpoint below goes through these so verb, JSON encoding and query
// serialization stay consistent across the whole frontend.

type QueryValue = string | number | boolean | null | undefined;

// Serializes a query object into `?a=1&b=2` (or an empty string). Empty and
// `false` values are dropped so optional flags can be passed unconditionally.
const query = (params: Record<string, QueryValue>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) {
      continue;
    }
    search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
};

/**
 * Reads a `{ success, error, details }` envelope response, throwing the server's
 * message when the request failed.
 *
 * Endpoints return a bare Response, so call sites unwrap it themselves. Most do
 * so in ways that differ deliberately (bare casts where the caller inspects the
 * payload, abort-aware reads in the git panel); this is the shared form for
 * callers that want a failed request to throw.
 */
export class ApiRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(message: string, options: { code?: string; details?: unknown; status: number }) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = options.code;
    this.details = options.details;
    this.status = options.status;
  }
}

/**
 * Reads a `{ success, error, details }` envelope response, throwing an
 * ApiRequestError carrying the server's machine-readable error code when one
 * is present. Accepts both legacy string envelopes (`error: 'message'`) and
 * the structured AppError envelope (`error: { code, message, details }`).
 */
export async function readApiJson<T>(response: Response): Promise<T> {
  const formatStatusMessage = () => {
    const status = response.status ?? 500;
    const statusText = response.statusText ? ` ${response.statusText}` : '';
    return statusText ? `HTTP ${status}${statusText}` : `Request failed (${status})`;
  };

  let data: any;
  if (typeof response.text === 'function') {
    const rawText = await response.text();
    if (!rawText.trim()) {
      if (!response.ok) {
        throw new ApiRequestError(formatStatusMessage(), {
          status: response.status,
        });
      }
      return {} as T;
    }
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new ApiRequestError(formatStatusMessage(), {
        details: rawText.slice(0, 500),
        status: response.status,
      });
    }
  } else {
    try {
      data = await response.json();
    } catch {
      throw new ApiRequestError(formatStatusMessage(), {
        status: response.status ?? 500,
      });
    }
  }

  if (!response.ok || (data && typeof data === 'object' && data.success === false)) {
    const record = data && typeof data === 'object' ? data : {};
    const raw = record.error ?? record.details ?? record.detail;
    const payload = raw && typeof raw === 'object' ? raw : {};
    const message = (typeof raw === 'string' ? raw : payload?.message)
      || (typeof record.details === 'string' ? record.details : undefined)
      || (typeof record.message === 'string' ? record.message : undefined)
      || `Request failed (${response.status})`;
    throw new ApiRequestError(message, {
      code: typeof payload?.code === 'string' ? payload.code : undefined,
      details: payload?.details ?? record.details,
      status: response.status,
    });
  }
  return data as T;
}

/**
 * Picks the server's human-readable message out of a failed response body, or
 * null when it carries none. Accepts the legacy string envelope
 * (`error: 'message'`), the structured AppError envelope
 * (`error: { code, message, details }`) and a top-level `message`.
 *
 * The non-throwing counterpart of readApiJson, used by the auth and onboarding
 * screens because they show their own localized message when the server gives
 * none, by the plugins context for failed plugin list, install, update,
 * uninstall and toggle calls, which all answer with the structured envelope,
 * and by the chat drafts store to say why the server refused a queued message.
 */
export function readApiErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const { error, message } = body as { error?: unknown; message?: unknown };
  const candidates = [
    error && typeof error === 'object' ? (error as { message?: unknown }).message : error,
    message,
  ];
  // The body is unchecked JSON: anything but a non-blank string is skipped, as
  // an object rendered as a React child throws and unmounts the screen.
  const readable = candidates.find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return readable ?? null;
}

const get = (url: string, options: ApiRequestOptions = {}) => authenticatedFetch(url, options);

const withBody =
  (method: string) =>
    (url: string, body?: unknown, options: ApiRequestOptions = {}) =>
      authenticatedFetch(url, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...options,
      });

const post = withBody('POST');
const put = withBody('PUT');
const patch = withBody('PATCH');
const del = withBody('DELETE');

// ─── URL builders ───────────────────────────────────────────────────────────
// Exported for the consumers that cannot go through `authenticatedFetch`:
// `EventSource` and `XMLHttpRequest` need a bare URL.

/** The account list as it was last known, which comes at once. Used by startup.ts, which asks for it ahead of its reader. */
export const KNOWN_ACCOUNTS_URL = '/api/agent-connections?known=true';

/**
 * Persisted messages for one session. Omitting `limit` requests the whole
 * transcript; passing one always pairs it with an explicit offset so automatic
 * refreshes can never accidentally become an unbounded transcript request.
 */
export const sessionMessagesUrl = (
  sessionId: string,
  { limit = null, offset = 0 }: { limit?: number | null; offset?: number } = {},
): string => {
  const base = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages`;
  return limit === null || limit === undefined
    ? base
    : `${base}${query({ limit, offset: offset ?? 0 })}`;
};

export type FileContentUrlOptions = {
  download?: boolean;
  preview?: boolean;
  width?: number;
};

export const fileContentUrl = (
  projectId: string,
  filePath: string,
  options: FileContentUrlOptions = {},
): string =>
  `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/content${query({
    path: filePath,
    download: options.download ? '1' : undefined,
    preview: options.preview ? '1' : undefined,
    w: options.preview && options.width ? options.width : undefined,
  })}`;

export const assetImageUrl = (
  filename: string,
  options: { preview?: boolean; width?: number } = {},
): string =>
  `/api/assets/images/${encodeURIComponent(filename)}${query({
    preview: options.preview ? '1' : undefined,
    w: options.preview && options.width ? options.width : undefined,
  })}`;

export const assetFileUrl = (
  storedName: string,
  options: { download?: boolean } = {},
): string =>
  `/api/assets/files/${encodeURIComponent(storedName)}${query({
    download: options.download ? '1' : undefined,
  })}`;

export const antigravityDownloadUrl = (
  filePath: string,
  options: { inline?: boolean } = {},
): string =>
  `/api/antigravity/download${query({
    path: filePath,
    inline: options.inline ? '1' : undefined,
  })}`;

const fileContentPath = (projectId: string, filePath: string) =>
  fileContentUrl(projectId, filePath);

const pluginAssetPath = (pluginName: string, assetFile: string) =>
  `/api/plugins/${encodeURIComponent(pluginName)}/assets/${encodeURIComponent(assetFile)}`;

// ─── API endpoints ──────────────────────────────────────────────────────────
// Every `/api/...` path the frontend talks to is declared here; components
// import a named method instead of assembling URLs of their own.

// Public GitHub requests must never inherit MintCLI authentication headers.
export const api = {
  appVersion: {
    health: (signal: AbortSignal) => fetch('/health', { signal, cache: 'no-store' }),
    async check(installed: string, signal: AbortSignal) {
      const response = await fetch('https://api.github.com/repos/BloodYi/mintcli/contents/server/version.json?ref=main', {
        signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
        headers: { Accept: 'application/vnd.github.raw+json' },
      });
      // Main has no numbered version before the first one is published, so there is nothing newer.
      if (response.status === 404) return { latest: null, status: 'current' as const };
      if (!response.ok) throw new Error('Version check failed');
      const { version: latest }: { version?: unknown } = await response.json();
      if (typeof latest !== 'string' || !/^\d+\.\d+\.\d+$/.test(latest)) throw new Error('Invalid version');
      return { latest, status: isNewerVersion(latest, installed) ? 'available' as const : 'current' as const };
    },
  },
  github: {
    status: () => get('/api/github/status'),
    startLogin: () => post('/api/github/login'),
    loginStatus: () => get('/api/github/login'),
    cancelLogin: () => del('/api/github/login'),
    tokenLogin: (token: string) => post('/api/github/token', { token }),
    logout: () => post('/api/github/logout'),
    repository: (projectId: string, signal?: AbortSignal) => get('/api/github/repository' + query({ project: projectId }), { signal }),
    push: (projectId: string, expectedHead: string, expectedBranch: string) => post('/api/github/push', { project: projectId, expectedHead, expectedBranch }),
    listPrs: (projectPath: string) => get('/api/github/prs' + query({ projectPath })),
    listWatches: (projectPath?: string) => get('/api/github/watches' + (projectPath ? query({ projectPath }) : '')),
    startWatch: (payload: {
      sessionId: string;
      projectPath: string;
      prNumber: number;
      pollIntervalSec?: number;
      maxCommentWakes?: number;
    }) => post('/api/github/watches', payload),
    stopWatch: (watchId: string) => del(`/api/github/watches/${encodeURIComponent(watchId)}`),
    pollWatch: (watchId: string) => post(`/api/github/watches/${encodeURIComponent(watchId)}/poll`, {}),
    generateReviewGuide: (payload: { projectPath: string; prNumber: number }) =>
      post('/api/github/pr-review-guide', payload),
    generatePrDraft: (payload: { projectPath: string; baseBranch?: string }) =>
      post('/api/github/prs/generate-draft', payload),
    createPr: (payload: {
      projectPath: string;
      title: string;
      body?: string;
      baseBranch?: string;
      draft?: boolean;
      autoPush?: boolean;
    }) => post('/api/github/prs', payload),
    listIssues: (params: { projectPath: string; state?: 'open' | 'closed' | 'all'; label?: string; q?: string; limit?: number }) =>
      get('/api/github/issues' + query(params)),
    getIssue: (projectPath: string, issueNumber: number) =>
      get(`/api/github/issues/${encodeURIComponent(String(issueNumber))}` + query({ projectPath })),
    commentOnIssue: (issueNumber: number, payload: { projectPath: string; body: string }) =>
      post(`/api/github/issues/${encodeURIComponent(String(issueNumber))}/comments`, payload),
    getExternalTrackerConfig: () => get('/api/github/issue-trackers/config'),
    updateExternalTrackerConfig: (patch: Record<string, unknown>) =>
      put('/api/github/issue-trackers/config', patch),
    listExternalIssues: (provider: 'linear' | 'jira', q?: string) =>
      get(`/api/github/issue-trackers/${provider}/issues` + (q ? query({ q }) : '')),
  },
  accessRoutes: {
    status: (signal?: AbortSignal) => get('/api/access-routes', { signal }),
  },
  egress: {
    status: (signal?: AbortSignal) => get('/api/egress', { signal }),
    select: (target: string, nodeId: string) => put('/api/egress', { target, nodeId }),
    probe: (nodeId: string) => post('/api/egress/probe', { nodeId }),
    sync: () => post('/api/egress/sync', {}),
  },
  tokenMonitor: {
    lifetime: (signal?: AbortSignal) => get('/api/token-monitor/lifetime', { signal }),
    replyModels: (sessionId: string, known?: string, signal?: AbortSignal) => get('/api/token-monitor/sessions/' + encodeURIComponent(sessionId) + '/models' + query({ known }), { signal }),
    updateTask: (signal?: AbortSignal) => get('/api/token-monitor/update-task', { signal }),
    startUpdate: () => post('/api/token-monitor/update-task', {}),
    sessions: (signal?: AbortSignal) => get('/api/token-monitor/sessions', { signal }),
    project: (projectPath: string) => get('/api/token-monitor/sessions' + query({ projectPath })),
    snapshot: (sessionId: string, signal?: AbortSignal) => get('/api/token-monitor/sessions/' + encodeURIComponent(sessionId), { signal }),
    updates: (signal?: AbortSignal) => get('/api/token-monitor/updates', { signal }),
  },
  antigravity: {
    accounts: () => get('/api/antigravity/accounts'),
    switchAccount: (id: string) => post('/api/antigravity/accounts/switch', { id }),
    addAccount: (body: { alias: string; token_json: string; switch_now: boolean }) => post('/api/antigravity/accounts/add', body),
    removeAccount: (id: string) => del('/api/antigravity/accounts/' + encodeURIComponent(id)),
    verification: (id: string) => post('/api/antigravity/accounts/' + encodeURIComponent(id) + '/verification', {}),
    quota: (force = false) => get('/api/antigravity/quota' + query({ force })),
    models: () => get('/api/antigravity/models'),
    armorStatus: () => get('/api/antigravity/armor/status'),
    armorCheckUpdate: () => post('/api/antigravity/armor/check-update', {}),
    armorUpdate: (body: { force?: boolean } = {}) => post('/api/antigravity/armor/update', body),
    agyFastStatus: () => get('/api/antigravity/agy-fast/status'),
    agyFastCheckUpdate: () => post('/api/antigravity/agy-fast/check-update', {}),
    agyFastUpdate: (body: { force?: boolean; only_if_auto_enabled?: boolean } = {}) => post('/api/antigravity/agy-fast/update', body),
    agyFastConfig: (body: { auto_update_enabled: boolean }) => post('/api/antigravity/agy-fast/config', body),
    thinkTranslateConfig: (opts?: { lite?: boolean }) =>
      get('/api/antigravity/think-translate/config' + (opts?.lite ? '?lite=1' : '')),
    saveThinkTranslateConfig: (body: { account_id?: string; model?: string; target_lang?: string }) =>
      post('/api/antigravity/think-translate/config', body),
    translateThinking: (body: { text: string; target_lang?: string; account_id?: string; model?: string }) =>
      post('/api/antigravity/think-translate/translate', body),
    conversations: () => get('/api/antigravity/conversations'),
    messages: (id: string, signal?: AbortSignal) => get('/api/antigravity/conversations/' + encodeURIComponent(id) + '/messages', { signal }),
    chat: (body: Record<string, unknown>, signal: AbortSignal) => post('/api/antigravity/chat', body, { signal }),
    turn: (id: string, signal: AbortSignal) => get('/api/antigravity/turns/' + encodeURIComponent(id), { signal }),
    events: (id: string, signal: AbortSignal) => get('/api/antigravity/turns/' + encodeURIComponent(id) + '/events', { signal }),
    stop: (id: string) => post('/api/antigravity/turns/' + encodeURIComponent(id) + '/stop'),
    upload: (file: File) => {
      const body = new FormData(); body.append('file', file);
      return authenticatedFetch('/api/antigravity/upload', { method: 'POST', body });
    },
    download: (path: string, options: ApiRequestOptions = {}) => get('/api/antigravity/download' + query({ path }), options),
    downloadUrl: (path: string, options?: { inline?: boolean }) => antigravityDownloadUrl(path, options),
  },
  agentConnections: {
    startOfficialLogin: (provider: 'cursor' | 'opencode' | 'antigravity', name: string) => post('/api/agent-connections/official-logins', { provider, name }),
    officialLoginStatus: (id: string) => get('/api/agent-connections/official-logins/' + encodeURIComponent(id)),
    submitOfficialLogin: (id: string, code: string) => post('/api/agent-connections/official-logins/' + encodeURIComponent(id) + '/code', { code }),
    cancelOfficialLogin: (id: string) => del('/api/agent-connections/official-logins/' + encodeURIComponent(id)),
    /** `known` answers at once and can be outdated, `new` asks every account again. */
    list: (freshness?: 'known' | 'new') => get(freshness === 'known' ? KNOWN_ACCOUNTS_URL : '/api/agent-connections' + query({ refresh: freshness === 'new' })),
    quotas: (refresh = false, signal?: AbortSignal) => get('/api/agent-connections/quotas' + query({ refresh }), { signal }),
    overageBalances: (refresh = false, signal?: AbortSignal) => get('/api/agent-connections/overage-balances' + query({ refresh }), { signal }),
    overage: (id: string, force = false, signal?: AbortSignal) => get('/api/agent-connections/' + encodeURIComponent(id) + '/overage' + query({ force }), { signal }),
    setOverage: (id: string, body: { enabled: boolean; hardLimitDollars?: number }) =>
      post('/api/agent-connections/' + encodeURIComponent(id) + '/overage', body),
    setQuotaAutoStart: (id: string, enabled: boolean) =>
      post('/api/agent-connections/' + encodeURIComponent(id) + '/quota-auto-start', { enabled }),
    select: (id: string, sessionId?: string | null) => post('/api/agent-connections/' + encodeURIComponent(id) + '/select', sessionId ? { sessionId } : {}),
    quota: (id: string, force = false, signal?: AbortSignal) => get('/api/agent-connections/' + encodeURIComponent(id) + '/quota' + query({ force }), { signal }),
    saveClaude: (body: unknown) => post('/api/agent-connections/claude/accounts', body),
    removeClaude: (id: string) => del('/api/agent-connections/claude/accounts/' + encodeURIComponent(id)),
    claudeLogin: (id: string) => post('/api/agent-connections/claude/accounts/' + encodeURIComponent(id) + '/login'),
    claudeLoginStatus: (id: string) => get('/api/agent-connections/claude/accounts/' + encodeURIComponent(id) + '/login'),
    claudeLoginCode: (id: string, code: string) => post('/api/agent-connections/claude/accounts/' + encodeURIComponent(id) + '/login/code', { code }),
    cancelClaudeLogin: (id: string) => del('/api/agent-connections/claude/accounts/' + encodeURIComponent(id) + '/login'),
    claudeResetStatus: (id: string) => get('/api/agent-connections/claude/accounts/' + encodeURIComponent(id) + '/reset'),
    useClaudeReset: (id: string, grantId: string, requestId: string) =>
      post('/api/agent-connections/claude/accounts/' + encodeURIComponent(id) + '/reset', { confirmed: true, grantId, requestId }),
  },
  codexConnections: {
    list: () => get('/api/codex-connections'),
    save: (body: Record<string, unknown>) => post('/api/codex-connections', body),
    select: (id: string) => post(`/api/codex-connections/${encodeURIComponent(id)}/select`),
    remove: (id: string) => del(`/api/codex-connections/${encodeURIComponent(id)}`),
    login: (id: string, method: 'browser' | 'device' = 'browser') => post(`/api/codex-connections/${encodeURIComponent(id)}/login`, { method }),
    loginCode: (id: string, code: string) => post(`/api/codex-connections/${encodeURIComponent(id)}/login/code`, { code }),
    loginStatus: (id: string) => get(`/api/codex-connections/${encodeURIComponent(id)}/login`),
    cancelLogin: (id: string) => del(`/api/codex-connections/${encodeURIComponent(id)}/login`),
    models: (id: string) => get(`/api/codex-connections/${encodeURIComponent(id)}/models`),
    discoverModels: (body: { id?: string; baseUrl: string; apiKey?: string; protocol?: ApiProtocol }, signal?: AbortSignal) =>
      post('/api/codex-connections/models', body, { signal }),
    quota: (id: string) => get(`/api/codex-connections/${encodeURIComponent(id)}/quota`),
    consumeReset: (id: string, idempotencyKey: string, creditId?: string) =>
      post(`/api/codex-connections/${encodeURIComponent(id)}/reset`, { confirmed: true, idempotencyKey, ...(creditId ? { creditId } : {}) }),
  },
  // Auth endpoints (no token required)
  auth: {
    status: () => fetchUnlessSentAhead('/api/auth/status'),
    login: (username: string, password: string) => fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    register: (username: string, password: string) => fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    refresh: () => post('/api/auth/refresh'),
    user: () => get('/api/auth/user'),
    // Revokes this sign-in on the server so a copied token stops working too.
    logout: () => post('/api/auth/logout'),
  },

  // These public links carry their own authorization. Never attach a workspace session.
  guest: {
    view: (token: string, signal: AbortSignal) =>
      fetch(`/api/guest/${encodeURIComponent(token)}`, { credentials: 'omit', cache: 'no-store', signal }),
    propose: (token: string, payload: { guestName: string; message: string }) =>
      fetch(`/api/guest/${encodeURIComponent(token)}/propose`, {
        method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  projects: (options: ApiRequestOptions = {}) => get('/api/projects', options),
  archivedProjects: () => get('/api/projects/archived'),
  projectSessions: (
    projectId: string,
    { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {},
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/projects/${encodeURIComponent(projectId)}/sessions${query({ limit, offset })}`,
      options,
    ),
  projectTaskmaster: (projectId: string) =>
    get(`/api/projects/${encodeURIComponent(projectId)}/taskmaster`),
  renameProject: (projectId: string, displayName: string) =>
    put(`/api/projects/${projectId}/rename`, { displayName }),
  restoreProject: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/restore`),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId: string, hardDelete = false) =>
    del(`/api/projects/${projectId}${query({ force: hardDelete })}`),
  createProject: (projectData: unknown) => post('/api/projects/create-project', projectData),
  migrateLegacyProjectStars: (projectIds: string[]) =>
    post('/api/projects/migrate-legacy-stars', { projectIds }),
  toggleProjectStar: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`),
  // A clone is two requests: the details (GitHub token included) go in this
  // POST body, and the returned `cloneId` is all the progress stream's URL
  // carries — URLs land in access logs, proxy logs and browser history.
  startProjectClone: (cloneRequest: {
    path: string;
    githubUrl: string;
    githubTokenId: number | null;
    newGithubToken: string | null;
  }) => post('/api/projects/clone', cloneRequest),
  // EventSource cannot send an Authorization header, so the token rides along as
  // a query parameter on the streaming endpoints below.
  cloneProjectProgressUrl: ({ cloneId }: { cloneId: string }) =>
    `/api/projects/clone-progress${query({ cloneId, token: getStoredAuthToken() })}`,
  searchConversationsUrl: (searchQuery: string, limit = 50) =>
    `/api/providers/search/sessions${query({
      q: searchQuery,
      limit,
      token: getStoredAuthToken(),
    })}`,

  // Session endpoints. Provider/project metadata are resolved by the backend
  // from the session id.
  // Session deletion mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId: string, hardDelete = false) =>
    del(`/api/providers/sessions/${sessionId}${query({ force: hardDelete })}`),
  getArchivedSessions: () => get('/api/providers/sessions/archived'),
  // Resolves one session (by app id or provider-native id) to its metadata and
  // owning project — used when a /session/<id> URL isn't in loaded payloads.
  sessionDetails: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}`),
  diagnostics: () => get('/api/scheduled-messages/diagnostics'),
  checkpoint: (project: string, action: 'list' | 'save' | 'restore' | 'diff', id?: string) =>
    post('/api/git/checkpoints', { project, action, id }),
  runningSessions: () => get('/api/providers/sessions/running'),
  recentConversations: ({ limit = 40, offset = 0 }: { limit?: number; offset?: number } = {}) =>
    get(`/api/providers/sessions/recent${query({ limit, offset })}`),
  providerSessionId: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`),
  restoreSession: (sessionId: string) => post(`/api/providers/sessions/${sessionId}/restore`),
  // Creates an independent session holding this one's conversation up to
  // `upToAnchorId` (all of it when omitted). The source is left untouched.
  forkSession: (sessionId: string, body: { upToAnchorId?: string; title?: string } = {}) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/fork`, body),
  recallSessionMessage: (
    sessionId: string,
    body: { messageId?: string; anchorId?: string; userTurnFromEnd?: number; content?: string },
  ) => post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/recall`, body),
  renameSession: (sessionId: string, summary: string) =>
    put(`/api/providers/sessions/${sessionId}`, { summary }),
  // What one agent of a workflow run did, read from its transcript on demand
  // when its row in the workflow card is opened.
  workflowAgentActivity: (sessionId: string, runId: string, agentId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/workflows/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}`),

  // Scheduled messages: send a message to a session at a future time.
  scheduledMessages: {
    history: () => get('/api/scheduled-messages/history'),
    retry: (id: string, content?: string) => post(`/api/scheduled-messages/${encodeURIComponent(id)}/retry`, { content }),
    list: (sessionId?: string) =>
      get(`/api/scheduled-messages${sessionId ? query({ sessionId }) : ''}`),
    create: (body: { sessionId: string; content: string; scheduledFor: string; options?: unknown }) =>
      post('/api/scheduled-messages', body),
    cancel: (id: string) => del(`/api/scheduled-messages/${encodeURIComponent(id)}`),
    usageLimitRecoveryState: (sessionId: string) =>
      get(`/api/scheduled-messages/usage-limit-recovery/${encodeURIComponent(sessionId)}`),
    usageLimitRecoveryAction: (body: {
      sessionId: string;
      mode: 'auto_resume' | 'snooze' | 'clear_snooze';
      resetAt?: string;
      prompt?: string;
      options?: Record<string, unknown>;
      runKey?: string;
      failedAtMs?: number;
    }) => post('/api/scheduled-messages/usage-limit-recovery', body),
    getQuotaAutoContinue: (sessionId: string, options?: { refresh?: boolean; connectionId?: string | null }) =>
      get(`/api/scheduled-messages/quota-auto-continue/${encodeURIComponent(sessionId)}${query({
        ...(options?.refresh ? { refresh: '1' } : {}),
        ...(options?.connectionId ? { connectionId: options.connectionId } : {}),
      })}`),
    updateQuotaAutoContinue: (
      sessionId: string,
      body: {
        action: 'enable' | 'disable' | 'check_now' | 'dismiss';
        connectionId?: string | null;
        resetAt?: string;
        customPrompt?: string;
        waitForNextReset?: boolean;
      },
    ) => post(`/api/scheduled-messages/quota-auto-continue/${encodeURIComponent(sessionId)}`, body),
    idleCompactionConfig: () => get('/api/scheduled-messages/idle-compaction/config'),
    updateIdleCompactionConfig: (patch: Record<string, unknown>) =>
      put('/api/scheduled-messages/idle-compaction/config', patch),
    idleCompactionHint: (sessionId: string) =>
      get(`/api/scheduled-messages/idle-compaction/session/${encodeURIComponent(sessionId)}`),
    getRestartContinuationConfig: () => get('/api/scheduled-messages/restart-continuation/config'),
    updateRestartContinuationConfig: (patch: Record<string, unknown>) =>
      put('/api/scheduled-messages/restart-continuation/config', patch),
    restartContinuationHistory: () => get('/api/scheduled-messages/restart-continuation/history'),
    resumeInterruptedSession: (sessionId: string) =>
      post(`/api/scheduled-messages/restart-continuation/${encodeURIComponent(sessionId)}/resume`, {}),
    dismissInterruptedSession: (sessionId: string) =>
      post(`/api/scheduled-messages/restart-continuation/${encodeURIComponent(sessionId)}/dismiss`, {}),
    getBackgroundCompactionConfig: () => get('/api/scheduled-messages/background-compaction/config'),
    updateBackgroundCompactionConfig: (patch: Record<string, unknown>) =>
      put('/api/scheduled-messages/background-compaction/config', patch),
    getBackgroundCompaction: (sessionId: string) =>
      get(`/api/scheduled-messages/background-compaction/session/${encodeURIComponent(sessionId)}`),
    prepareBackgroundCompaction: (sessionId: string) =>
      post(`/api/scheduled-messages/background-compaction/session/${encodeURIComponent(sessionId)}/prepare`, {}),
    applyBackgroundCompaction: (sessionId: string) =>
      post(`/api/scheduled-messages/background-compaction/session/${encodeURIComponent(sessionId)}/apply`, {}),
  },

  // Workspace file tree
  readFile: (projectId: string, filePath: string) =>
    get(`/api/file-tree/projects/${projectId}/file${query({ filePath })}`),
  // Raw bytes for a workspace file. Media elements and native browser downloads
  // prefer `fileContentUrl` (authenticated via HttpOnly cookie with HTTP Range
  // streaming); `readFileBlob` remains for programmatic reads and fallbacks.
  fileContentUrl: (projectId: string, filePath: string, options?: FileContentUrlOptions) =>
    fileContentUrl(projectId, filePath, options),
  readFileBlob: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
    get(fileContentPath(projectId, filePath), options),
  saveFile: (projectId: string, filePath: string, content: string) =>
    put(`/api/file-tree/projects/${projectId}/file`, { filePath, content }),
  // Browsing loads one directory. Name pickers and search return only matching branches.
  getFiles: (
    projectId: string,
    options: ApiRequestOptions = {},
    listing: { directory?: string; match?: string; namesOnly?: boolean } = {},
  ) => get(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files${query({ respectGitignore: true, ...listing })}`, options),
  searchProjectContent: (
    projectId: string,
    params: { q: string; caseSensitive?: boolean; regex?: boolean; glob?: string; limit?: number },
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/file-tree/projects/${encodeURIComponent(projectId)}/search-content${query({
        q: params.q,
        caseSensitive: params.caseSensitive ? 'true' : undefined,
        regex: params.regex ? 'true' : undefined,
        glob: params.glob || undefined,
        limit: params.limit,
      })}`,
      options,
    ),
  readBinaryPreview: (projectId: string, filePath: string, maxBytes = 32768) =>
    get(`/api/file-tree/projects/${encodeURIComponent(projectId)}/files/binary-preview${query({ path: filePath, maxBytes })}`),
  projectFavicon: (projectId: string, options: ApiRequestOptions = {}) =>
    get(`/api/projects/${encodeURIComponent(projectId)}/favicon`, options),

  // File operations
  createFile: (
    projectId: string,
    { path, type, name }: { path: string; type: string; name: string },
  ) => post(`/api/file-tree/projects/${projectId}/files/create`, { path, type, name }),

  renameFile: (projectId: string, { oldPath, newName }: { oldPath: string; newName: string }) =>
    put(`/api/file-tree/projects/${projectId}/files/rename`, { oldPath, newName }),

  deleteFile: (projectId: string, { path, type }: { path: string; type: string }) =>
    del(`/api/file-tree/projects/${projectId}/files`, { path, type }),

  // Uploads with a progress bar go through XMLHttpRequest, which needs the URL.
  uploadFilesUrl: (projectId: string) =>
    `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`,

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath: string | null = null) =>
    get(`/api/file-tree/browse-filesystem${query({ path: dirPath })}`),

  createFolder: (folderPath: string) => post('/api/file-tree/create-folder', { path: folderPath }),

  // Git endpoints. The `project` param carries the DB projectId post-migration.
  git: {
    status: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/status${query({ project: projectId })}`, options),
    diff: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/diff${query({ project: projectId, file: filePath })}`, options),
    commitDiff: (projectId: string, commit: string) =>
      get(`/api/git/commit-diff${query({ project: projectId, commit })}`),
    fileWithDiff: (projectId: string, filePath: string) =>
      get(`/api/git/file-with-diff${query({ project: projectId, file: filePath })}`),
    branches: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branches${query({ project: projectId })}`, options),
    branchDiff: (projectId: string, base: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branch-diff${query({ project: projectId, base })}`, options),
    // `oldPath` is the pre-rename path of a renamed file so the server can diff the rename itself.
    branchDiffFile: (
      projectId: string,
      base: string,
      filePath: string,
      oldPath?: string,
      options: ApiRequestOptions = {},
    ) => get(`/api/git/branch-diff/file${query({ project: projectId, base, file: filePath, oldPath })}`, options),
    remoteStatus: (projectId: string) =>
      get(`/api/git/remote-status${query({ project: projectId })}`),
    commits: (
      projectId: string,
      { limit }: { limit?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/git/commits${query({ project: projectId, limit })}`, options),
    checkout: (projectId: string, branch: string, force = false) =>
      post('/api/git/checkout', { project: projectId, branch, force }),
    createBranch: (projectId: string, branch: string, force = false) =>
      post('/api/git/create-branch', { project: projectId, branch, force }),
    deleteBranch: (projectId: string, branch: string, force = false) =>
      post('/api/git/delete-branch', { project: projectId, branch, force }),
    fetch: (projectId: string) => post('/api/git/fetch', { project: projectId }),
    pull: (projectId: string, force = false) => post('/api/git/pull', { project: projectId, force }),
    push: (projectId: string) => post('/api/git/push', { project: projectId }),
    publish: (projectId: string, branch: string) =>
      post('/api/git/publish', { project: projectId, branch }),
    discard: (projectId: string, file: string, force = false) =>
      post('/api/git/discard', { project: projectId, file, force }),
    deleteUntracked: (projectId: string, file: string, force = false) =>
      post('/api/git/delete-untracked', { project: projectId, file, force }),
    stage: (projectId: string, files: string[]) =>
      post('/api/git/stage', { project: projectId, files }),
    unstage: (projectId: string, files: string[]) =>
      post('/api/git/unstage', { project: projectId, files }),
    commit: (projectId: string, message: string, files: string[]) =>
      post('/api/git/commit', { project: projectId, message, files }),
    initialCommit: (projectId: string) => post('/api/git/initial-commit', { project: projectId }),
    init: (projectId: string) => post('/api/git/init', { project: projectId }),
    revertLocalCommit: (projectId: string, force = false) =>
      post('/api/git/revert-local-commit', { project: projectId, force }),
    generateCommitMessage: (projectId: string, files: string[], provider: string) =>
      post('/api/git/generate-commit-message', { project: projectId, files, provider }),
    turnDiffs: (projectId: string, sessionId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/turn-diffs${query({ project: projectId, sessionId })}`, options),
    turnDiff: (projectId: string, turnId: string, file?: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/turn-diff${query({ project: projectId, turnId, file })}`, options),
    checkoutGuard: (projectId: string, ignoreSessionId?: string) =>
      get(`/api/git/checkout-guard${query({ project: projectId, ignoreSessionId })}`),
    turnRollbackSafety: (projectId: string, turnId: string) =>
      get(`/api/git/turn-rollback-safety${query({ project: projectId, turnId })}`),
    turnRollback: (projectId: string, turnId: string, payload?: { files?: string[]; force?: boolean }) =>
      post('/api/git/turn-rollback', { project: projectId, turnId, ...(payload ?? {}) }),
  },

  worktrees: {
    list: (projectId: string) => get(`/api/worktrees${query({ project: projectId })}`),
    create: (
      projectId: string,
      { branch, baseBranch }: { branch: string; baseBranch: string | null },
    ) => post('/api/worktrees/create', { project: projectId, branch, baseBranch }),
    open: (projectId: string, worktreePath: string) =>
      post('/api/worktrees/open', { project: projectId, worktreePath }),
    merge: (
      projectId: string,
      worktreePath: string,
      options: { squash?: boolean; message?: string; removeAfterMerge?: boolean },
    ) => post('/api/worktrees/merge', { project: projectId, worktreePath, ...options }),
    remove: (
      projectId: string,
      worktreePath: string,
      options: { force?: boolean; deleteBranch?: boolean },
    ) => post('/api/worktrees/remove', { project: projectId, worktreePath, ...options }),
    listTaskFolders: () => get('/api/worktrees/task-folders'),
    createTaskFolder: (payload: {
      name: string;
      branch?: string;
      projects: Array<{ projectId?: string; projectPath?: string; baseRef?: string }>;
    }) => post('/api/worktrees/task-folders', payload),
    deleteTaskFolder: (id: string) => del(`/api/worktrees/task-folders/${encodeURIComponent(id)}`),
  },

  // Provider (coding agent) endpoints — models, capabilities, sessions, MCP, skills.
  providers: {
    capabilities: () => get('/api/providers/capabilities'),
    authStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/auth/status`),
    cliStatus: (provider: string, refresh = false) =>
      get(`/api/providers/${encodeURIComponent(provider)}/cli${refresh ? '?refresh=true' : ''}`),
    updateCli: (provider: string) =>
      post(`/api/providers/${encodeURIComponent(provider)}/cli/update`),
    claudeSettingsPermissions: () => get('/api/providers/claude/settings-permissions'),

    models: (provider: string) => get(`/api/providers/${provider}/models`),
    createModel: (provider: string, input: unknown) =>
      post(`/api/providers/${provider}/models`, input),
    updateModel: (provider: string, recordId: string | number, input: unknown) =>
      patch(`/api/providers/${provider}/models/${recordId}`, input),
    deleteModel: (provider: string, recordId: string | number) =>
      del(`/api/providers/${provider}/models/${recordId}`),
    setCustomModelsOnly: (provider: string, enabled: boolean) =>
      put(`/api/providers/${provider}/models/custom-only`, { enabled }),

    createSession: (payload: {
      provider: string;
      projectPath: string;
      initialMessage?: unknown;
      fastMode?: boolean;
    }) => post('/api/providers/sessions', payload),
    sessionMessages: (
      sessionId: string,
      pagination: { limit?: number | null; offset?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(sessionMessagesUrl(sessionId, pagination), options),
    sessionTokenUsage: (sessionId: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/token-usage`),
    sessionActiveModel: (provider: string, sessionId: string) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`),
    setSessionActiveModel: (provider: string, sessionId: string, model: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, {
        model,
      }),
    sessionFastMode: (sessionId: string) =>
      get(`/api/providers/codex/sessions/${encodeURIComponent(sessionId)}/fast-mode`),
    setSessionFastMode: (sessionId: string, fastMode: boolean) =>
      post(`/api/providers/codex/sessions/${encodeURIComponent(sessionId)}/fast-mode`, { fastMode }),
    setSessionActiveEffort: (provider: string, sessionId: string, effort: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-effort`, {
        effort,
      }),

    mcpServers: (
      provider: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) => get(`/api/providers/${provider}/mcp/servers${query({ scope, workspacePath })}`),
    saveMcpServer: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/mcp/servers`, payload),
    deleteMcpServer: (
      provider: string,
      serverName: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) =>
      del(
        `/api/providers/${provider}/mcp/servers/${encodeURIComponent(serverName)}${query({ scope, workspacePath })}`,
      ),
    saveGlobalMcpServer: (payload: unknown) => post('/api/providers/mcp/servers/global', payload),

    skills: (provider: string, { workspacePath }: { workspacePath?: string } = {}) =>
      get(`/api/providers/${encodeURIComponent(provider)}/skills${query({ workspacePath })}`),
    saveSkills: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/skills`, payload),
    translateSkills: (items: Array<{ key: string; name: string; description: string }>, options?: { cacheOnly?: boolean }) =>
      post('/api/providers/skills/translate', { items, cacheOnly: options?.cacheOnly === true }),
  },

  // Slash commands
  commands: {
    // `projectPath` stays optional: a workspace without a resolved path omits
    // the field entirely, which is what the server expects.
    list: (projectPath: string | undefined) => post('/api/commands/list', { projectPath }),
    execute: (payload: unknown) => post('/api/commands/execute', payload),
  },

  // Chat attachments, stored globally under ~/.mintcli/assets
  assets: {
    uploadFiles: (formData: FormData, options?: UploadFilesOptions) =>
      options?.onProgress || options?.signal
        ? uploadFormDataWithProgress('/api/assets/files', formData, options)
        : authenticatedFetch('/api/assets/files', {
            method: 'POST',
            headers: {}, // Let browser set Content-Type for FormData
            body: formData,
          }),
    uploadFilesWithProgress: (formData: FormData, options: UploadFilesOptions = {}) =>
      uploadFormDataWithProgress('/api/assets/files', formData, options),
    file: (storedName: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/files/${encodeURIComponent(storedName)}`, options),
    fileUrl: (storedName: string, options?: { download?: boolean }) =>
      assetFileUrl(storedName, options),
    image: (filename: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/images/${encodeURIComponent(filename)}`, options),
    imageUrl: (filename: string, options?: { preview?: boolean; width?: number }) =>
      assetImageUrl(filename, options),
  },

  // TaskMaster endpoints — all addressed by DB projectId post-migration.
  taskmaster: {
    // Update a task
    updateTask: (projectId: string, taskId: string | number, updates: unknown) =>
      put(`/api/taskmaster/update-task/${projectId}/${taskId}`, updates),

    tasks: (projectId: string) => get(`/api/taskmaster/tasks/${encodeURIComponent(projectId)}`),
    installationStatus: () => get('/api/taskmaster/installation-status'),

    prdFiles: (projectId: string) => get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`),
    prdFile: (projectId: string, fileName: string) =>
      get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}/${encodeURIComponent(fileName)}`),
    savePrd: (projectId: string, { fileName, content }: { fileName: string; content: string }) =>
      post(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`, { fileName, content }),
  },

  // User endpoints
  user: {
    gitConfig: () => get('/api/user/git-config'),
    updateGitConfig: (gitName: string, gitEmail: string) =>
      post('/api/user/git-config', { gitName, gitEmail }),
    onboardingStatus: () => get('/api/user/onboarding-status'),
    completeOnboarding: () => post('/api/user/complete-onboarding'),

    // Preferences and chat drafts live server-side so they follow the user
    // from one device to another. `savePreferences` is a merge-patch: only the
    // keys it is given are written.
    preferences: () => get('/api/user/preferences'),
    savePreferences: (updates: Record<string, unknown>) =>
      patch('/api/user/preferences', updates),
    drafts: () => get('/api/user/drafts'),
    // Without `queuedMessage` only the text is written; the stored queued
    // message is left as it is.
    saveDraft: (scope: string, draft: { text: string; expected?: string; queuedMessage?: unknown }) =>
      put('/api/user/drafts', { scope, ...draft }),
    // Appends to the scope's queued message on the server and returns the
    // message that is now queued.
    appendQueuedMessage: (scope: string, queuedMessage: unknown) =>
      post('/api/user/drafts/queued-message', { scope, queuedMessage }),
    clearQueuedMessage: (scope: string) => del('/api/user/drafts/queued-message', { scope }),
  },

  // Server-side settings: API keys, stored credentials, notifications, web push
  settings: {
    apiKeys: () => get('/api/settings/api-keys'),
    createApiKey: (keyName: string) => post('/api/settings/api-keys', { keyName }),
    deleteApiKey: (keyId: string) => del(`/api/settings/api-keys/${keyId}`),
    toggleApiKey: (keyId: string, isActive: boolean) =>
      patch(`/api/settings/api-keys/${keyId}/toggle`, { isActive }),

    credentials: (type: string) => get(`/api/settings/credentials${query({ type })}`),
    createCredential: (payload: {
      credentialName: string;
      credentialType: string;
      credentialValue: string;
      description?: string;
    }) => post('/api/settings/credentials', payload),
    deleteCredential: (credentialId: string) => del(`/api/settings/credentials/${credentialId}`),
    toggleCredential: (credentialId: string, isActive: boolean) =>
      patch(`/api/settings/credentials/${credentialId}/toggle`, { isActive }),

    notificationPreferences: () => get('/api/settings/notification-preferences'),
    saveNotificationPreferences: (preferences: unknown) =>
      put('/api/settings/notification-preferences', preferences),

    push: {
      vapidPublicKey: () => get('/api/settings/push/vapid-public-key'),
      subscribe: (subscription: { endpoint?: string; keys?: unknown }) =>
        post('/api/settings/push/subscribe', subscription),
      unsubscribe: (endpoint: string) => post('/api/settings/push/unsubscribe', { endpoint }),
    },
  },

  plugins: {
    list: () => get('/api/plugins'),
    install: (url: string) => post('/api/plugins/install', { url }),
    uninstall: (name: string) => del(`/api/plugins/${encodeURIComponent(name)}`),
    update: (name: string) => post(`/api/plugins/${encodeURIComponent(name)}/update`),
    toggle: (name: string, enabled: boolean) =>
      put(`/api/plugins/${encodeURIComponent(name)}/enable`, { enabled }),
    // Plugin bundles/icons are fetched with auth headers and handed to the
    // browser as blobs, so a bare asset URL is never requested unauthenticated.
    asset: (pluginName: string, assetFile: string) => get(pluginAssetPath(pluginName, assetFile)),
    // Exposed so the icon cache can key on the resolved asset path.
    assetUrl: pluginAssetPath,
    rpc: (pluginName: string, method: string, path: string, body?: unknown) =>
      authenticatedFetch(
        `/api/plugins/${encodeURIComponent(pluginName)}/rpc/${String(path).replace(/^\//, '')}`,
        {
          method: method || 'GET',
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      ),
  },

  browserUse: {
    status: (signal?: AbortSignal) => get('/api/browser-use/status', { signal }),
    settings: () => get('/api/browser-use/settings'),
    saveSettings: (settings: unknown) => put('/api/browser-use/settings', settings),
    sessions: (signal?: AbortSignal) => get('/api/browser-use/sessions', { signal }),
    session: (sessionId: string, signal?: AbortSignal) =>
      get(`/api/browser-use/sessions/${encodeURIComponent(sessionId)}`, { signal }),
    createSession: (payload?: { profileName?: string; chatSessionId?: string | null; url?: string }) =>
      post('/api/browser-use/sessions', payload ?? {}),
    refreshSession: (sessionId: string) =>
      post(`/api/browser-use/sessions/${encodeURIComponent(sessionId)}/refresh`),
    stopSession: (sessionId: string) => post(`/api/browser-use/sessions/${encodeURIComponent(sessionId)}/stop`),
    deleteSession: (sessionId: string) => del(`/api/browser-use/sessions/${encodeURIComponent(sessionId)}`),
    installRuntime: () => post('/api/browser-use/runtime/install'),
    setControl: (sessionId: string, mode: 'agent' | 'user') =>
      post(`/api/browser-use/sessions/${encodeURIComponent(sessionId)}/control`, { mode }),
    interact: (sessionId: string, payload: Record<string, unknown>) =>
      post(`/api/browser-use/sessions/${encodeURIComponent(sessionId)}/interact`, payload),
    pickElement: (sessionId: string, payload: Record<string, unknown>) =>
      post(`/api/browser-use/sessions/${encodeURIComponent(sessionId)}/pick-element`, payload),
    setViewport: (sessionId: string, payload: { width: number; height: number; deviceLabel?: string }) =>
      post(`/api/browser-use/sessions/${encodeURIComponent(sessionId)}/viewport`, payload),
  },

  voice: {
    health: () => get('/api/voice/health'),
    transcribe: (formData: FormData, headers: Record<string, string> = {}) =>
      authenticatedFetch('/api/voice/transcribe', {
        method: 'POST',
        headers,
        body: formData,
      }),
    tts: (text: string, options: ApiRequestOptions = {}) => post('/api/voice/tts', { text }, options),
  },

  textGeneration: {
    getConfig: () => get('/api/text-generation/config'),
    updateConfig: (patch: Record<string, unknown>) => put('/api/text-generation/config', patch),
    test: (patch?: Record<string, unknown>) => post('/api/text-generation/test', patch ?? {}),
    generateSessionTitle: (payload: { sessionId?: string; transcriptExcerpt?: string; apply?: boolean }) =>
      post('/api/text-generation/session-title', payload),
    polishVoice: (text: string) => post('/api/text-generation/polish-voice', { text }),
    sideChat: (payload: {
      sessionId?: string | null;
      provider?: string;
      quotedText?: string;
      history: Array<{ role: 'user' | 'assistant'; content: string }>;
      message: string;
    }) => post('/api/text-generation/side-chat', payload),
    suggestFollowup: (payload: {
      sessionId?: string | null;
      lastAssistantText: string;
      lastUserText?: string;
      provider?: string;
    }) => post('/api/text-generation/suggest-followup', payload),
  },

  orchestrator: {
    getConfig: () => get('/api/orchestrator/config'),
    updateConfig: (patch: Record<string, unknown>) => put('/api/orchestrator/config', patch),
    getCapabilities: () => get('/api/orchestrator/capabilities'),
    getRelations: (limit = 200) => get(`/api/orchestrator/relations?limit=${encodeURIComponent(String(limit))}`),
    getSessionTasks: (sessionId: string) =>
      get(`/api/orchestrator/sessions/${encodeURIComponent(sessionId)}/tasks`),
    createTask: (payload: {
      parentSessionId: string;
      parentPermissionMode?: string;
      provider?: string;
      connectionId?: string;
      task: string;
      title?: string;
      model?: string;
      effort?: string;
      role?: string;
      isolation?: 'shared' | 'worktree';
      mode?: 'async' | 'wait';
      permissionMode?: string;
    }) => post('/api/orchestrator/tasks', payload),
    sendTaskMessage: (taskId: string, message: string) =>
      post(`/api/orchestrator/tasks/${encodeURIComponent(taskId)}/send`, { message }),
    cancelTask: (taskId: string, reason?: string) =>
      post(`/api/orchestrator/tasks/${encodeURIComponent(taskId)}/cancel`, { reason }),
    answerQuestion: (taskId: string, payload: {
      requestId: string;
      answers?: Record<string, string>;
      answerText?: string;
      allow?: boolean;
      message?: string;
    }) => post(`/api/orchestrator/tasks/${encodeURIComponent(taskId)}/answer-question`, payload),
    syncMcp: (register: boolean) => post('/api/orchestrator/sync-mcp', { register }),
    multiLaunch: (payload: {
      projectPath: string;
      prompt: string;
      isolation?: 'shared' | 'worktree';
      targets: Array<{ provider?: string; connectionId?: string; model?: string; effort?: string; permissionMode?: string }>;
    }) => post('/api/orchestrator/multi-launch', payload),
  },

  projectConfig: {
    getConfig: (projectPath: string) =>
      get(`/api/project-config/config?projectPath=${encodeURIComponent(projectPath)}`),
    runScript: (payload: { projectPath: string; scriptName: string; async?: boolean }) =>
      post('/api/project-config/run-script', payload),
    settle: (projectPath: string) => post('/api/project-config/settle', { projectPath }),
    listPorts: (projectPath?: string) =>
      get(projectPath
        ? `/api/project-config/ports?projectPath=${encodeURIComponent(projectPath)}`
        : '/api/project-config/ports'),
    stopPort: (pid: number, projectPath?: string) =>
      post(`/api/project-config/ports/${encodeURIComponent(String(pid))}/stop`, { projectPath }),
  },

  handoff: {
    preview: (payload: {
      sourceSessionId: string;
      targetProvider: string;
      tokenBudget?: number;
      nextPrompt?: string;
    }) => post('/api/handoff/preview', payload),
    execute: (payload: {
      sourceSessionId: string;
      targetProvider: string;
      targetConnectionId?: string;
      targetModel?: string;
      targetEffort?: string;
      permissionMode?: string;
      tokenBudget?: number;
      nextPrompt?: string;
      dispatchNow?: boolean;
    }) => post('/api/handoff/execute', payload),
    getLineage: (sessionId: string) => get(`/api/handoff/lineage/${encodeURIComponent(sessionId)}`),
  },

  goals: {
    get: (sessionId: string) => get(`/api/scheduled-messages/goals/${encodeURIComponent(sessionId)}`),
    update: (sessionId: string, payload: {
      action?: 'set' | 'pause' | 'resume' | 'clear';
      criteria?: string;
      maxIterations?: number;
    }) => post(`/api/scheduled-messages/goals/${encodeURIComponent(sessionId)}`, payload),
  },

  scratch: {
    create: (name?: string) => post('/api/projects/scratch', { name }),
    promote: (payload: { projectId?: string; projectPath: string; displayName?: string }) =>
      post('/api/projects/scratch/promote', payload),
  },

  secrets: {
    listPending: (sessionId: string) => get(`/api/secrets/pending/${encodeURIComponent(sessionId)}`),
    submit: (requestId: string, value: string) =>
      post(`/api/secrets/${encodeURIComponent(requestId)}/submit`, { value }),
    cancel: (requestId: string) => post(`/api/secrets/${encodeURIComponent(requestId)}/cancel`, {}),
  },

  guestLinks: {
    listForSession: (sessionId: string) => get(`/api/guest-links/session/${encodeURIComponent(sessionId)}`),
    create: (payload: { sessionId: string; ttlHours?: number; allowProposals?: boolean }) =>
      post('/api/guest-links', payload),
    revoke: (token: string) => del(`/api/guest-links/${encodeURIComponent(token)}`),
    approveProposal: (proposalId: string) =>
      post(`/api/guest-links/proposals/${encodeURIComponent(proposalId)}/approve`, {}),
    rejectProposal: (proposalId: string) =>
      post(`/api/guest-links/proposals/${encodeURIComponent(proposalId)}/reject`, {}),
  },

  acp: {
    listAgents: (probe = true) => get(`/api/acp/agents?probe=${probe ? '1' : '0'}`),
    upsertAgent: (payload: {
      id?: string;
      name: string;
      command: string;
      args?: string[];
      description?: string;
      enabled?: boolean;
    }) => post('/api/acp/agents', payload),
    removeAgent: (agentId: string) => del(`/api/acp/agents/${encodeURIComponent(agentId)}`),
    run: (payload: { agentId: string; cwd?: string; prompt: string; autoApprovePermissions?: boolean }) =>
      post('/api/acp/run', payload),
    resolvePermission: (requestId: string, allow: boolean) =>
      post(`/api/acp/permissions/${encodeURIComponent(requestId)}`, { allow }),
  },

  externalMcp: {
    listProjects: () => get('/api/external-mcp/projects'),
    listProviders: () => get('/api/external-mcp/providers'),
    listThreads: (params?: { projectPath?: string; limit?: number }) => {
      const qs = new URLSearchParams();
      if (params?.projectPath) qs.set('projectPath', params.projectPath);
      if (params?.limit !== undefined) qs.set('limit', String(params.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return get(`/api/external-mcp/threads${suffix}`);
    },
    startThread: (payload: {
      projectPath: string;
      prompt?: string;
      provider?: string;
      model?: string;
      title?: string;
      permissionMode?: string;
      wait?: boolean;
      timeoutSec?: number;
    }) => post('/api/external-mcp/threads/start', payload),
    sendMessage: (
      sessionId: string,
      payload: { prompt: string; permissionMode?: string; wait?: boolean; timeoutSec?: number },
    ) => post(`/api/external-mcp/threads/${encodeURIComponent(sessionId)}/send`, payload),
    getThreadStatus: (sessionId: string) =>
      get(`/api/external-mcp/threads/${encodeURIComponent(sessionId)}/status`),
    getThreadMessages: (sessionId: string, params?: { limit?: number; offset?: number }) => {
      const qs = new URLSearchParams();
      if (params?.limit !== undefined) qs.set('limit', String(params.limit));
      if (params?.offset !== undefined) qs.set('offset', String(params.offset));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return get(`/api/external-mcp/threads/${encodeURIComponent(sessionId)}/messages${suffix}`);
    },
    abortThread: (sessionId: string) =>
      post(`/api/external-mcp/threads/${encodeURIComponent(sessionId)}/abort`, {}),
    listApprovals: (sessionId?: string) =>
      sessionId
        ? get(`/api/external-mcp/threads/${encodeURIComponent(sessionId)}/approvals`)
        : get('/api/external-mcp/approvals'),
    resolveApproval: (
      requestId: string,
      payload: {
        sessionId?: string;
        allow: boolean;
        message?: string;
        answers?: Record<string, string>;
        answerText?: string;
      },
    ) => post(`/api/external-mcp/approvals/${encodeURIComponent(requestId)}/resolve`, payload),
    listWebhooks: () => get('/api/external-mcp/webhooks'),
    registerWebhook: (payload: { url: string; events?: string[]; secret?: string }) =>
      post('/api/external-mcp/webhooks', payload),
    deleteWebhook: (id: string) => del(`/api/external-mcp/webhooks/${encodeURIComponent(id)}`),
    oauth: {
      status: () => get('/api/external-mcp/oauth/status'),
      updateConfig: (payload: Record<string, unknown>) => put('/api/external-mcp/oauth/config', payload),
      authorizePreview: (queryString: string) => {
        const cleaned = queryString.startsWith('?') ? queryString : (queryString ? `?${queryString}` : '');
        return get(`/api/external-mcp/oauth/authorize-preview${cleaned}`);
      },
      authorizeDecision: (payload: Record<string, unknown>) =>
        post('/api/external-mcp/oauth/authorize-decision', payload),
      revokeToken: (id: string) => del(`/api/external-mcp/oauth/tokens/${encodeURIComponent(id)}`),
      revokeAllTokens: () => post('/api/external-mcp/oauth/tokens/revoke-all', {}),
      selfCheck: () => post('/api/external-mcp/oauth/self-check', {}),
    },
    dotAssistant: {
      state: () => get('/api/external-mcp/dot-assistant/state'),
      models: (connectionId?: string) => {
        const suffix = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : '';
        return get(`/api/external-mcp/dot-assistant/models${suffix}`);
      },
      updateConfig: (payload: Record<string, unknown>) => put('/api/external-mcp/dot-assistant/config', payload),
      clear: () => post('/api/external-mcp/dot-assistant/clear', {}),
      abort: () => post('/api/external-mcp/dot-assistant/abort', {}),
      chat: (payload: Record<string, unknown>, options: ApiRequestOptions = {}) =>
        post('/api/external-mcp/dot-assistant/chat', payload, options),
    },
  },

  webhooks: {
    list: () => get('/api/webhooks'),
    create: (payload: Record<string, unknown>) => post('/api/webhooks', payload),
    update: (id: string, patch: Record<string, unknown>) => put(`/api/webhooks/${encodeURIComponent(id)}`, patch),
    remove: (id: string) => del(`/api/webhooks/${encodeURIComponent(id)}`),
    deliveries: (id: string) => get(`/api/webhooks/${encodeURIComponent(id)}/deliveries`),
    test: (id: string, payload?: Record<string, unknown>) => post(`/api/webhooks/${encodeURIComponent(id)}/test`, payload ?? {}),
  },

  system: {
    hostResources: (options: ApiRequestOptions = {}, summary = false) =>
      get(`/api/system/host-resources${query({ summary })}`, options),
    killPid: (pid: number) => post('/api/system/host-resources/kill-pid', { pid }),
  },
};

// ---------------------------

//----------------- VOICE TRANSCRIPTION AND SPEECH ------------

/**
 * Builds a URL against the user's own OpenAI-compatible voice endpoint. Private to the
 * voice helpers below, which bypass the mintcli proxy when a base URL is configured.
 */
function voiceDirectUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

/**
 * Serializes the active voice configuration so callers can detect a settings change and
 * drop cached synthesized audio.
 */
export function voiceConfigSignature(): string {
  return JSON.stringify(readVoiceConfig());
}

/**
 * Transcribes recorded audio, posting directly to the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise going through the mintcli voice proxy.
 */
export function transcribeVoice(blob: Blob, filename: string): Promise<Response> {
  const config = readVoiceConfig();
  const body = new FormData();

  if (config.baseUrl.trim()) {
    body.append('file', blob, filename);
    body.append('model', config.sttModel || 'whisper-1');
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/transcriptions'), {
      method: 'POST',
      headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
      body,
    });
  }

  body.append('audio', blob, filename);
  return api.voice.transcribe(body, voiceConfigHeaders());
}

/**
 * Synthesizes speech for the given text, using the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise the mintcli voice proxy.
 */
export function synthesizeVoice(text: string, signal: AbortSignal): Promise<Response> {
  const config = readVoiceConfig();

  if (config.baseUrl.trim()) {
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/speech'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.ttsModel || 'tts-1',
        voice: config.ttsVoice || 'alloy',
        input: text,
        ...(config.ttsFormat.trim() ? { response_format: config.ttsFormat.trim() } : {}),
      }),
      signal,
    });
  }

  return api.voice.tts(text, { headers: voiceConfigHeaders(), signal });
}
