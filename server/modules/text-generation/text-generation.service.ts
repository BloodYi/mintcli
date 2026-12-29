import { appConfigDb, monitorSupplementDb, sessionsDb } from '@/modules/database/index.js';
import { connectionService, resolveCodexConnection, validateConnectionEndpoint } from '@/modules/codex-connections/index.js';
import { egressFetch } from '@/modules/egress/index.js';
import { AppError } from '@/shared/utils.js';

export type LightTextProtocol = 'openai_compatible' | 'anthropic' | 'gemini';

export type LightTextTaskKey = 'commitMessage' | 'sessionTitle' | 'voicePolish' | 'sideChat';

export type LightTextGenerationConfig = {
  enabled: boolean;
  autoSessionTitle: boolean;
  /** Optional id of an existing API connection from codex-connections (with or without `api:` prefix). */
  connectionId: string;
  protocol: LightTextProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  allowLocalhost: boolean;
  tasks: Record<LightTextTaskKey, boolean>;
};

export type PublicLightTextGenerationConfig = Omit<LightTextGenerationConfig, 'apiKey'> & {
  hasApiKey: boolean;
};

export type LightTextGenerationResult = {
  text: string;
  model: string;
  latencyMs: number;
};

const CONFIG_KEY = 'light_text_generation_config';
const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** Cloudflare swaps the body of a 502 or 504 for its own page, which would hide why the model call failed. */
const MODEL_FAILURE_STATUS = 424;
const MAX_REASON_CHARS = 200;
/** Added to every answer limit: a thinking model's thoughts count towards it and would cut a short answer off. */
const THINKING_TOKENS = 2048;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const DEFAULT_CONFIG: LightTextGenerationConfig = {
  enabled: false,
  autoSessionTitle: false,
  connectionId: '',
  protocol: 'openai_compatible',
  baseUrl: '',
  apiKey: '',
  model: '',
  allowLocalhost: false,
  tasks: {
    commitMessage: true,
    sessionTitle: true,
    voicePolish: false,
    sideChat: true,
  },
};

let memoryFallbackConfig: LightTextGenerationConfig | null = null;

function normalizeProtocol(value: unknown): LightTextProtocol {
  if (value === 'anthropic' || value === 'gemini' || value === 'openai_compatible') {
    return value;
  }
  return 'openai_compatible';
}

function normalizeConfig(raw: unknown): LightTextGenerationConfig {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const rawTasks = input.tasks && typeof input.tasks === 'object' && !Array.isArray(input.tasks)
    ? (input.tasks as Record<string, unknown>)
    : {};

  return {
    enabled: Boolean(input.enabled),
    autoSessionTitle: input.autoSessionTitle === true,
    connectionId: typeof input.connectionId === 'string' ? input.connectionId.trim() : '',
    protocol: normalizeProtocol(input.protocol),
    baseUrl: typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '',
    apiKey: typeof input.apiKey === 'string' ? input.apiKey.trim() : '',
    model: typeof input.model === 'string' ? input.model.trim() : '',
    allowLocalhost: Boolean(input.allowLocalhost),
    tasks: {
      commitMessage: rawTasks.commitMessage !== false,
      sessionTitle: rawTasks.sessionTitle !== false,
      voicePolish: rawTasks.voicePolish === true,
      sideChat: rawTasks.sideChat !== false,
    },
  };
}

function readStoredConfig(): LightTextGenerationConfig {
  const raw = appConfigDb.get(CONFIG_KEY);
  if (!raw) {
    return memoryFallbackConfig ? { ...memoryFallbackConfig, tasks: { ...memoryFallbackConfig.tasks } } : { ...DEFAULT_CONFIG, tasks: { ...DEFAULT_CONFIG.tasks } };
  }
  try {
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CONFIG, tasks: { ...DEFAULT_CONFIG.tasks } };
  }
}

function writeStoredConfig(config: LightTextGenerationConfig): void {
  memoryFallbackConfig = config;
  try {
    appConfigDb.set(CONFIG_KEY, JSON.stringify(config));
  } catch {
    // Allow isolated unit tests without an open SQLite database to keep in-memory state.
  }
}

function toPublicConfig(config: LightTextGenerationConfig): PublicLightTextGenerationConfig {
  const { apiKey, ...rest } = config;
  return {
    ...rest,
    hasApiKey: Boolean(apiKey),
  };
}

function isLoopbackUrl(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

export function normalizeTextGenBaseUrl(
  rawUrl: string,
  protocol: LightTextProtocol,
  allowLocalhost: boolean,
): { baseUrl: string; isLocalhost: boolean } {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new AppError('请填写有效的模型 API 地址', { code: 'INVALID_TEXT_GEN_URL', statusCode: 400 });
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new AppError('API 地址不能包含凭据、查询参数或片段', { code: 'INVALID_TEXT_GEN_URL', statusCode: 400 });
  }

  const localhost = isLoopbackUrl(url);
  if (url.protocol === 'http:') {
    if (!localhost || !allowLocalhost) {
      throw new AppError('远程 API 地址必须使用 HTTPS（本地 Ollama/LM Studio 请开启允许本地地址）', {
        code: 'INVALID_TEXT_GEN_URL',
        statusCode: 400,
      });
    }
  } else if (url.protocol !== 'https:') {
    throw new AppError('API 地址必须为 HTTPS（或允许本地时的 HTTP）', {
      code: 'INVALID_TEXT_GEN_URL',
      statusCode: 400,
    });
  }

  if (!url.pathname || url.pathname === '/') {
    url.pathname = protocol === 'gemini' ? '/v1beta' : '/v1';
  }
  url.pathname = url.pathname
    .replace(/\/(chat\/completions|responses|messages)\/?$/, '')
    .replace(/\/$/, '');

  return {
    baseUrl: url.toString().replace(/\/$/, ''),
    isLocalhost: localhost,
  };
}

type ResolvedEndpoint = {
  protocol: LightTextProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  isLocalhost: boolean;
  egressTarget: string;
};

function resolveEndpoint(config: LightTextGenerationConfig): ResolvedEndpoint | null {
  if (config.connectionId) {
    const cleanId = config.connectionId.replace(/^api:/, '');
    try {
      const resolved = resolveCodexConnection(cleanId);
      if (resolved.kind === 'api' && resolved.baseUrl) {
        const protocol: LightTextProtocol =
          resolved.protocol === 'anthropic'
            ? 'anthropic'
            : resolved.protocol === 'gemini'
              ? 'gemini'
              : 'openai_compatible';
        const model = config.model || resolved.model || '';
        if (!model) {
          return null;
        }
        const normalized = normalizeTextGenBaseUrl(resolved.baseUrl, protocol, false);
        return {
          protocol,
          baseUrl: normalized.baseUrl,
          apiKey: resolved.apiKey || '',
          model,
          isLocalhost: normalized.isLocalhost,
          egressTarget: `api:${cleanId}`,
        };
      }
    } catch {
      return null;
    }
  }

  if (!config.baseUrl || !config.model) {
    return null;
  }

  const normalized = normalizeTextGenBaseUrl(config.baseUrl, config.protocol, config.allowLocalhost);
  return {
    protocol: config.protocol,
    baseUrl: normalized.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    isLocalhost: normalized.isLocalhost,
    egressTarget: 'codex',
  };
}

/** Books the token counts a direct API call reports, so these calls appear in the usage totals. */
function recordCallUsage(protocol: LightTextProtocol, requestedModel: string, parsed: Record<string, unknown>): void {
  const usage = (protocol === 'gemini' ? parsed.usageMetadata : parsed.usage) as Record<string, any> | undefined;
  if (!usage || typeof usage !== 'object') return;
  const count = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);
  const reasoning = count(usage.completion_tokens_details?.reasoning_tokens ?? usage.thoughtsTokenCount);
  const cacheRead = count(usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cachedContentTokenCount);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  // Only Anthropic reports input without cached tokens; only Gemini reports output without reasoning.
  const input = protocol === 'anthropic'
    ? count(usage.input_tokens)
    : Math.max(0, count(usage.prompt_tokens ?? usage.promptTokenCount) - cacheRead);
  const output = protocol === 'gemini'
    ? count(usage.candidatesTokenCount) + reasoning
    : count(usage.completion_tokens ?? usage.output_tokens);
  const total = input + output + cacheRead + cacheWrite;
  if (!total) return;
  const model = typeof parsed.model === 'string' && parsed.model.trim() && parsed.model.length <= 256 ? parsed.model.trim() : requestedModel;
  try {
    monitorSupplementDb.addCall('text-generation', model, { input, output, cacheRead, cacheWrite, reasoning, total });
  } catch { /* Usage bookkeeping must not fail a finished generation. */ }
}

function sanitizeSecret(text: string, apiKey: string): string {
  if (!apiKey) return text;
  return text.replaceAll(apiKey, '[REDACTED]');
}

/** The reason an API gives for refusing a call, on one line and without the key; empty when it gives none. */
function readRefusalReason(rawText: string, apiKey: string): string {
  try {
    const { error, message } = JSON.parse(rawText) as { error?: unknown; message?: unknown };
    const reason = error && typeof error === 'object' ? (error as { message?: unknown }).message : error ?? message;
    return typeof reason === 'string'
      ? sanitizeSecret(reason, apiKey).replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS)
      : '';
  } catch {
    return '';
  }
}

function extractOpenAiContent(payload: Record<string, unknown>): string {
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const message = first?.message as Record<string, unknown> | undefined;
  if (typeof message?.content === 'string') {
    return message.content;
  }
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string'
        ? String((part as Record<string, unknown>).text)
        : ''))
      .join('');
  }
  if (typeof first?.text === 'string') {
    return first.text;
  }
  return '';
}

function extractAnthropicContent(payload: Record<string, unknown>): string {
  const content = Array.isArray(payload.content) ? payload.content : [];
  return content
    .map((block) => (
      block && typeof block === 'object' && (block as Record<string, unknown>).type === 'text'
        ? String((block as Record<string, unknown>).text ?? '')
        : ''
    ))
    .join('');
}

function extractGeminiContent(payload: Record<string, unknown>): string {
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const first = candidates[0] as Record<string, unknown> | undefined;
  const content = first?.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  return parts
    .map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string'
      ? String((part as Record<string, unknown>).text)
      : ''))
    .join('');
}

async function callEndpoint(
  endpoint: ResolvedEndpoint,
  input: {
    systemPrompt?: string;
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    maxTokens?: number;
    temperature?: number;
    timeoutMs?: number;
  },
  fetchImpl?: typeof fetch,
): Promise<LightTextGenerationResult> {
  if (!endpoint.isLocalhost) {
    await validateConnectionEndpoint(endpoint.baseUrl);
  }

  const doFetch = fetchImpl ?? (endpoint.isLocalhost ? fetch : egressFetch(endpoint.egressTarget));
  const startedAt = Date.now();
  const maxTokens = Math.min(4096, Math.max(32, input.maxTokens ?? 512) + THINKING_TOKENS);
  const temperature = input.temperature ?? 0.2;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let url = '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let body: Record<string, unknown>;

  if (endpoint.protocol === 'anthropic') {
    url = `${endpoint.baseUrl}/messages`;
    if (endpoint.apiKey) {
      headers['x-api-key'] = endpoint.apiKey;
    }
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: endpoint.model,
      max_tokens: maxTokens,
      temperature,
      ...(input.systemPrompt ? { system: input.systemPrompt } : {}),
      messages: input.messages.map((item) => ({ role: item.role, content: item.content })),
    };
  } else if (endpoint.protocol === 'gemini') {
    url = `${endpoint.baseUrl}/models/${encodeURIComponent(endpoint.model)}:generateContent`;
    if (endpoint.apiKey) {
      headers['x-goog-api-key'] = endpoint.apiKey;
    }
    body = {
      ...(input.systemPrompt
        ? { systemInstruction: { parts: [{ text: input.systemPrompt }] } }
        : {}),
      contents: input.messages.map((item) => ({
        role: item.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: item.content }],
      })),
      generationConfig: {
        maxOutputTokens: maxTokens,
        temperature,
      },
    };
  } else {
    url = `${endpoint.baseUrl}/chat/completions`;
    if (endpoint.apiKey) {
      headers.Authorization = `Bearer ${endpoint.apiKey}`;
    }
    body = {
      model: endpoint.model,
      max_tokens: maxTokens,
      temperature,
      stream: false,
      messages: [
        ...(input.systemPrompt ? [{ role: 'system', content: input.systemPrompt }] : []),
        ...input.messages.map((item) => ({ role: item.role, content: item.content })),
      ],
    };
  }

  let response: Response;
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : '请求失败';
    throw new AppError(`轻量文本模型请求失败：${sanitizeSecret(rawMsg, endpoint.apiKey)}`, {
      code: 'TEXT_GEN_REQUEST_FAILED',
      statusCode: MODEL_FAILURE_STATUS,
    });
  }

  const rawText = await response.text();
  if (rawText.length > MAX_RESPONSE_BYTES) {
    throw new AppError('轻量文本模型返回内容过大', { code: 'TEXT_GEN_RESPONSE_TOO_LARGE', statusCode: MODEL_FAILURE_STATUS });
  }

  if (!response.ok) {
    const reason = readRefusalReason(rawText, endpoint.apiKey);
    throw new AppError(`轻量文本模型返回 HTTP ${response.status}${reason ? `：${reason}` : ''}`, {
      code: 'TEXT_GEN_HTTP_ERROR',
      statusCode: MODEL_FAILURE_STATUS,
    });
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    throw new AppError('轻量文本模型未返回有效 JSON', { code: 'TEXT_GEN_INVALID_JSON', statusCode: MODEL_FAILURE_STATUS });
  }

  recordCallUsage(endpoint.protocol, endpoint.model, parsed);

  const extracted =
    endpoint.protocol === 'anthropic'
      ? extractAnthropicContent(parsed)
      : endpoint.protocol === 'gemini'
        ? extractGeminiContent(parsed)
        : extractOpenAiContent(parsed);

  const cleaned = sanitizeSecret(extracted.trim(), endpoint.apiKey);
  if (!cleaned) {
    throw new AppError('轻量文本模型未返回文本内容', { code: 'TEXT_GEN_EMPTY_RESPONSE', statusCode: MODEL_FAILURE_STATUS });
  }

  return {
    text: cleaned,
    model: endpoint.model,
    latencyMs: Math.max(1, Date.now() - startedAt),
  };
}

export function cleanGeneratedCommitMessage(text: string): string {
  if (!text || !text.trim()) return '';
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```[a-zA-Z0-9_-]*\s*\n?/gm, '').replace(/```\s*$/gm, '');
  cleaned = cleaned.replace(/^#+\s*/gm, '');
  cleaned = cleaned.replace(/^["'`]+|["'`]+$/g, '');
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

export function cleanGeneratedTitle(text: string): string {
  const line = text
    .replace(/^```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean) ?? '';
  return line
    .replace(/^["'「『【#\-\s]+|["'」』】\s.。!！]+$/g, '')
    .slice(0, 60)
    .trim();
}

export const textGenerationService = {
  getConfig(): PublicLightTextGenerationConfig {
    return toPublicConfig(readStoredConfig());
  },

  listReusableConnections(): Array<{ id: string; name: string; model: string; protocol: string; baseUrl: string }> {
    try {
      return connectionService
        .list()
        .connections
        .filter((item) => item.kind === 'api')
        .map((item) => ({
          id: item.id,
          name: item.name,
          model: item.model || '',
          protocol: item.protocol || 'responses',
          baseUrl: item.baseUrl || '',
        }));
    } catch {
      return [];
    }
  },

  updateConfig(patch: Record<string, unknown>): PublicLightTextGenerationConfig {
    const current = readStoredConfig();
    const clearApiKey = patch.clearApiKey === true;
    const nextApiKey = clearApiKey
      ? ''
      : typeof patch.apiKey === 'string' && patch.apiKey.trim()
        ? patch.apiKey.trim()
        : current.apiKey;

    const next = normalizeConfig({
      ...current,
      ...patch,
      apiKey: nextApiKey,
      tasks: {
        ...current.tasks,
        ...(patch.tasks && typeof patch.tasks === 'object' ? patch.tasks : {}),
      },
    });

    if (next.enabled) {
      const endpoint = resolveEndpoint(next);
      if (!endpoint) {
        throw new AppError('启用轻量文本模型前，请选择已有第三方 API 连接或填写有效的地址与模型 ID', {
          code: 'TEXT_GEN_INCOMPLETE_CONFIG',
          statusCode: 400,
        });
      }
    } else if (next.baseUrl && !next.connectionId) {
      // Validate URL format early when custom URL is entered even before toggling on.
      normalizeTextGenBaseUrl(next.baseUrl, next.protocol, next.allowLocalhost);
    }

    writeStoredConfig(next);
    return toPublicConfig(next);
  },

  isTaskEnabled(task: LightTextTaskKey): boolean {
    const config = readStoredConfig();
    if (!config.enabled || !config.tasks[task]) {
      return false;
    }
    try {
      return resolveEndpoint(config) !== null;
    } catch {
      return false;
    }
  },

  async generate(
    input: {
      task?: LightTextTaskKey;
      systemPrompt?: string;
      messages: Array<{ role: 'user' | 'assistant'; content: string }>;
      maxTokens?: number;
      temperature?: number;
      timeoutMs?: number;
      ignoreEnabledFlag?: boolean;
    },
    fetchImpl?: typeof fetch,
  ): Promise<LightTextGenerationResult | null> {
    const config = readStoredConfig();
    if (!input.ignoreEnabledFlag) {
      if (!config.enabled) return null;
      if (input.task && !config.tasks[input.task]) return null;
    }
    const endpoint = resolveEndpoint(config);
    if (!endpoint) return null;
    return callEndpoint(endpoint, input, fetchImpl);
  },

  async testConnection(overridePatch?: Record<string, unknown>, fetchImpl?: typeof fetch): Promise<LightTextGenerationResult> {
    const current = readStoredConfig();
    const candidate = overridePatch
      ? normalizeConfig({
          ...current,
          ...overridePatch,
          apiKey:
            typeof overridePatch.apiKey === 'string' && overridePatch.apiKey.trim()
              ? overridePatch.apiKey.trim()
              : current.apiKey,
        })
      : current;

    const endpoint = resolveEndpoint(candidate);
    if (!endpoint) {
      throw new AppError('请先选择已有 API 连接或填写完整的地址和模型 ID', {
        code: 'TEXT_GEN_INCOMPLETE_CONFIG',
        statusCode: 400,
      });
    }

    return callEndpoint(
      endpoint,
      {
        systemPrompt: 'Reply with OK only.',
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 32,
        temperature: 0,
        timeoutMs: 30_000,
      },
      fetchImpl,
    );
  },

  async generateCommitMessage(
    files: string[],
    diffContext: string,
    fetchImpl?: typeof fetch,
  ): Promise<{ message: string; model: string } | null> {
    if (!this.isTaskEnabled('commitMessage')) {
      return null;
    }
    const userPrompt = [
      'Generate a conventional commit message for these changes.',
      'REQUIREMENTS:',
      '- Format: type(scope): subject',
      '- Types: feat, fix, docs, style, refactor, perf, test, build, ci, chore',
      '- Subject under 60 chars, concise body if helpful',
      '- Return ONLY the commit message (no markdown fences or commentary)',
      '',
      'FILES CHANGED:',
      ...files.slice(0, 60).map((file) => `- ${file}`),
      '',
      'DIFFS:',
      diffContext.slice(0, 8000),
    ].join('\n');

    const result = await this.generate(
      {
        task: 'commitMessage',
        systemPrompt: 'You write crisp, accurate git conventional commit messages. Output only the commit message.',
        messages: [{ role: 'user', content: userPrompt }],
        maxTokens: 320,
        temperature: 0.2,
      },
      fetchImpl,
    );
    if (!result) return null;
    const message = cleanGeneratedCommitMessage(result.text);
    return message ? { message, model: result.model } : null;
  },

  /** Called once by the provider gateway for new interactive chats only. */
  async nameNewSession(sessionId: string, initialName: string, message: string, fetchImpl?: typeof fetch): Promise<boolean> {
    const config = readStoredConfig();
    if (!config.enabled || !config.autoSessionTitle || !config.tasks.sessionTitle || !message.trim()) return false;
    const generated = await this.generateSessionTitle({ transcriptExcerpt: message, apply: false }, fetchImpl);
    if (!generated || generated.title === initialName) return false;
    return sessionsDb.renameIfUnchanged(sessionId, initialName, generated.title);
  },

  async generateSessionTitle(
    input: { sessionId?: string; transcriptExcerpt: string; apply?: boolean },
    fetchImpl?: typeof fetch,
  ): Promise<{ title: string; model: string } | null> {
    const excerpt = input.transcriptExcerpt.trim().slice(0, 4000);
    if (!excerpt) {
      throw new AppError('缺少可用于生成标题的对话内容', { code: 'TITLE_EXCERPT_REQUIRED', statusCode: 400 });
    }
    const result = await this.generate(
      {
        task: 'sessionTitle',
        systemPrompt:
          'Generate a concise session title (under 18 Chinese chars or 6 English words) matching the primary language of the conversation. Output ONLY the title without quotes or punctuation.',
        messages: [{ role: 'user', content: excerpt }],
        maxTokens: 64,
        temperature: 0.2,
        // Titles are written in the background, so a slow model may take its time.
        timeoutMs: 60_000,
        ignoreEnabledFlag: false,
      },
      fetchImpl,
    );
    if (!result) return null;
    const title = cleanGeneratedTitle(result.text);
    if (!title) return null;
    if (input.apply && input.sessionId) {
      sessionsDb.updateSessionCustomName(input.sessionId, title);
    }
    return { title, model: result.model };
  },

  async polishVoiceTranscript(rawTranscript: string, fetchImpl?: typeof fetch): Promise<{ text: string; polished: boolean }> {
    const trimmed = rawTranscript.trim();
    if (!trimmed || !this.isTaskEnabled('voicePolish')) {
      return { text: trimmed, polished: false };
    }
    try {
      const result = await this.generate(
        {
          task: 'voicePolish',
          systemPrompt:
            'Fix punctuation, obvious ASR homophone typos, and formatting in the user dictated coding prompt. Keep the exact meaning, technical terms, file paths, and language unchanged. Output ONLY the cleaned prompt.',
          messages: [{ role: 'user', content: trimmed.slice(0, 6000) }],
          maxTokens: 1024,
          temperature: 0.1,
        },
        fetchImpl,
      );
      if (!result?.text) {
        return { text: trimmed, polished: false };
      }
      return { text: result.text.trim(), polished: true };
    } catch {
      return { text: trimmed, polished: false };
    }
  },

  /** Resets in-memory fallback config between isolated unit tests. */
  resetForTests(): void {
    memoryFallbackConfig = null;
  },
};
