import type { ChatMessage } from '@/shared/types';
import type { BrowserUseActivityEntry } from '@/modules/browser-use/types';

const BUILTIN_BROWSER_TOOL_NAMES = new Set([
  'browser_create_session',
  'browser_list_sessions',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_select_option',
  'browser_wait_for',
  'browser_tabs',
  'browser_close_session',
  'browser_scroll',
  'browser_hover',
  'browser_go_back',
  'browser_go_forward',
  'browser_reload',
  'browser_evaluate',
]);

const EXTERNAL_BROWSER_SERVER_RE =
  /^(?:mcp_ide-tools_)?(?:mcp__)?(?:mintcli[-_]browser|cloudcli[-_]browser(?:[-_]use)?|playwright|chrome[-_]devtools|puppeteer|browser[-_]use)(?:__|[:/])/i;

export function extractBareBrowserToolName(toolName?: string | null): string {
  if (!toolName) return '';
  const stripped = toolName.trim().replace(/^mcp_ide-tools_/, '');
  const mcpMatch = /^mcp__[^_]+(?:_[^_]+)*__(.+)$/.exec(stripped);
  if (mcpMatch) return mcpMatch[1].toLowerCase();
  const sepMatch = /^[^:/]+[:/](.+)$/.exec(stripped);
  if (sepMatch) return sepMatch[1].toLowerCase();
  return stripped.toLowerCase();
}

export function isBrowserToolName(toolName?: string | null): boolean {
  if (!toolName) return false;
  const trimmed = toolName.trim();
  if (EXTERNAL_BROWSER_SERVER_RE.test(trimmed)) {
    return true;
  }
  const bare = extractBareBrowserToolName(trimmed);
  return BUILTIN_BROWSER_TOOL_NAMES.has(bare);
}

const ACTION_LABELS: Record<string, string> = {
  create: '启动浏览器',
  browser_create_session: '启动浏览器',
  list_sessions: '查看会话列表',
  browser_list_sessions: '查看会话列表',
  navigate: '打开页面',
  browser_navigate: '打开页面',
  user_navigate: '跳转页面',
  click: '点击元素',
  browser_click: '点击元素',
  user_click: '人工点击',
  user_dblclick: '人工双击',
  type: '输入文本',
  browser_type: '输入文本',
  user_type: '人工输入',
  fill_form: '填写表单',
  browser_fill_form: '填写表单',
  press_key: '按下按键',
  browser_press_key: '按下按键',
  user_press: '人工按键',
  select_option: '选择选项',
  browser_select_option: '选择选项',
  wait_for: '等待页面',
  browser_wait_for: '等待页面',
  tabs: '管理标签页',
  browser_tabs: '管理标签页',
  user_select_tab: '切换标签页',
  user_new_tab: '新建标签页',
  user_close_tab: '关闭标签页',
  snapshot: '读取页面快照',
  browser_snapshot: '读取页面快照',
  take_screenshot: '截取画面',
  browser_take_screenshot: '截取画面',
  close_session: '关闭浏览器',
  browser_close_session: '关闭浏览器',
  stop: '停止会话',
  expire: '会话超时停止',
  shutdown: '服务停止',
  user_take_control: '人工接管',
  user_release_control: '归还给 Agent',
  user_scroll: '滚动页面',
  user_back: '后退',
  user_forward: '前进',
  user_reload: '刷新页面',
  viewport: '调整视口',
};

export function formatBrowserActionLabel(action?: string | null): { label: string; detail: string | null } {
  if (!action) {
    return { label: '等待操作', detail: null };
  }
  const colonIdx = action.indexOf(':');
  const rawName = colonIdx === -1 ? action : action.slice(0, colonIdx);
  const rawDetail = colonIdx === -1 ? null : action.slice(colonIdx + 1).trim() || null;
  const key = rawName.trim().toLowerCase();
  const label = ACTION_LABELS[key] || rawName.replace(/^browser_/, '').replace(/_/g, ' ');
  return { label, detail: rawDetail };
}

export function formatShortDomain(url?: string | null): string {
  if (!url) return '未加载页面';
  try {
    const parsed = new URL(url);
    return parsed.hostname + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.slice(0, 28) : '');
  } catch {
    return url.slice(0, 40);
  }
}

export function formatActivityClock(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      if (Array.isArray(parsed)) {
        const textPart = parsed.find(
          (item) => item && typeof item === 'object' && (item as { type?: string }).type === 'text' && typeof (item as { text?: string }).text === 'string',
        ) as { text?: string } | undefined;
        if (textPart?.text) {
          return parseJsonObject(textPart.text);
        }
      }
    } catch {
      return {};
    }
  }
  return {};
}

function extractResultText(toolResult: unknown): string {
  if (!toolResult || typeof toolResult !== 'object') return '';
  const content = (toolResult as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((item) => item && typeof item === 'object' && (item as { type?: string }).type === 'text')
      .map((item) => String((item as { text?: string }).text ?? ''))
      .join('\n');
  }
  if (content != null) {
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  return '';
}

function stripBase64FromObject(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripBase64FromObject);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string' && v.startsWith('data:image/') && v.length > 160) {
        out[k] = `[image omitted (${Math.round(v.length / 1024)} KB)]`;
      } else {
        out[k] = stripBase64FromObject(v);
      }
    }
    return out;
  }
  return value;
}

export type ParsedBrowserToolCall = {
  bareName: string;
  actionLabel: string;
  summary: string;
  browserSessionId: string | null;
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  status: string | null;
  textPreview: string | null;
  sanitizedResultText: string | null;
  sanitizedInputText: string | null;
  isError: boolean;
  isRunning: boolean;
};

export function parseBrowserToolCall(
  toolName: string,
  toolInput: unknown,
  toolResult?: { content?: unknown; isError?: boolean } | null,
  toolStatus?: string,
): ParsedBrowserToolCall {
  const bareName = extractBareBrowserToolName(toolName);
  const { label: actionLabel } = formatBrowserActionLabel(bareName);
  const inputObj = parseJsonObject(toolInput);
  const rawResultText = extractResultText(toolResult);
  const resultObj = parseJsonObject(rawResultText);

  const sessionObj =
    resultObj.session && typeof resultObj.session === 'object' && !Array.isArray(resultObj.session)
      ? (resultObj.session as Record<string, unknown>)
      : resultObj;

  const browserSessionId =
    (typeof inputObj.sessionId === 'string' && inputObj.sessionId.trim())
    || (typeof sessionObj.id === 'string' && sessionObj.id.trim())
    || (typeof resultObj.sessionId === 'string' && resultObj.sessionId.trim())
    || null;

  const url =
    (typeof sessionObj.url === 'string' && sessionObj.url.trim())
    || (typeof inputObj.url === 'string' && inputObj.url.trim())
    || null;

  const title =
    (typeof sessionObj.title === 'string' && sessionObj.title.trim())
    || null;

  const screenshotDataUrl =
    (typeof sessionObj.screenshotDataUrl === 'string' && sessionObj.screenshotDataUrl.startsWith('data:image/')
      ? sessionObj.screenshotDataUrl
      : null)
    || (typeof resultObj.screenshotDataUrl === 'string' && resultObj.screenshotDataUrl.startsWith('data:image/')
      ? resultObj.screenshotDataUrl
      : null);

  const status = typeof sessionObj.status === 'string' ? sessionObj.status : null;
  const textPreview = typeof resultObj.text === 'string' && resultObj.text.trim()
    ? resultObj.text.trim().slice(0, 1200)
    : null;

  let summary = '';
  if (typeof inputObj.url === 'string' && inputObj.url.trim()) {
    summary = inputObj.url.trim();
  } else if (typeof inputObj.text === 'string' && inputObj.text.trim()) {
    const t = inputObj.text.trim();
    summary = t.length > 64 ? `"${t.slice(0, 64)}…"` : `"${t}"`;
  } else if (typeof inputObj.selector === 'string' && inputObj.selector.trim()) {
    summary = inputObj.selector.trim();
  } else if (typeof inputObj.key === 'string' && inputObj.key.trim()) {
    summary = inputObj.key.trim();
  } else if (typeof inputObj.action === 'string' && inputObj.action.trim()) {
    summary = inputObj.action.trim();
  } else if (typeof inputObj.profileName === 'string' && inputObj.profileName.trim()) {
    summary = `profile: ${inputObj.profileName.trim()}`;
  } else if (Array.isArray(inputObj.fields)) {
    summary = `${inputObj.fields.length} 个表单字段`;
  } else if (typeof inputObj.x === 'number' && typeof inputObj.y === 'number') {
    summary = `(${inputObj.x}, ${inputObj.y})`;
  } else if (url) {
    summary = formatShortDomain(url);
  } else if (title) {
    summary = title;
  }

  let sanitizedResultText: string | null = null;
  if (Object.keys(resultObj).length > 0) {
    try {
      sanitizedResultText = JSON.stringify(stripBase64FromObject(resultObj), null, 2);
    } catch {
      sanitizedResultText = rawResultText.slice(0, 2000);
    }
  } else if (rawResultText.trim()) {
    sanitizedResultText = rawResultText.replace(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{120,}/g, '[image omitted]').slice(0, 2000);
  }

  let sanitizedInputText: string | null = null;
  if (Object.keys(inputObj).length > 0) {
    try {
      sanitizedInputText = JSON.stringify(inputObj, null, 2);
    } catch {
      sanitizedInputText = null;
    }
  }

  const isError = Boolean(toolResult?.isError || toolStatus === 'failed');
  const isRunning = toolStatus === 'in_progress' || (!toolResult && toolStatus !== 'completed' && !isError);

  return {
    bareName,
    actionLabel,
    summary,
    browserSessionId,
    url,
    title,
    screenshotDataUrl,
    status,
    textPreview,
    sanitizedResultText,
    sanitizedInputText,
    isError,
    isRunning,
  };
}

export type ChatBrowserTranscriptContext = {
  hasBrowserActivity: boolean;
  callCount: number;
  latestCallId: string | null;
  sessionIds: string[];
  latestCall: ParsedBrowserToolCall | null;
  latestScreenshotDataUrl: string | null;
  latestUrl: string | null;
  latestTitle: string | null;
  transcriptActivityLog: BrowserUseActivityEntry[];
};

export function extractChatBrowserContext(messages: ChatMessage[]): ChatBrowserTranscriptContext {
  const sessionIdSet = new Set<string>();
  const sessionIds: string[] = [];
  const transcriptActivityLog: BrowserUseActivityEntry[] = [];
  let latestCall: ParsedBrowserToolCall | null = null;
  let latestCallId: string | null = null;
  let latestScreenshotDataUrl: string | null = null;
  let latestUrl: string | null = null;
  let latestTitle: string | null = null;
  let callCount = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg.isToolUse || !isBrowserToolName(msg.toolName)) {
      continue;
    }
    callCount += 1;
    const parsed = parseBrowserToolCall(
      msg.toolName || '',
      msg.toolInput,
      msg.toolResult,
      msg.toolStatus,
    );
    latestCall = parsed;
    latestCallId = String(msg.toolId || msg.id || i);
    if (parsed.browserSessionId && !sessionIdSet.has(parsed.browserSessionId)) {
      sessionIdSet.add(parsed.browserSessionId);
      sessionIds.unshift(parsed.browserSessionId);
    }
    if (parsed.screenshotDataUrl) {
      latestScreenshotDataUrl = parsed.screenshotDataUrl;
    }
    if (parsed.url) {
      latestUrl = parsed.url;
    }
    if (parsed.title) {
      latestTitle = parsed.title;
    }
    const ts = msg.timestamp instanceof Date
      ? msg.timestamp.toISOString()
      : typeof msg.timestamp === 'string' || typeof msg.timestamp === 'number'
        ? new Date(msg.timestamp).toISOString()
        : new Date().toISOString();
    transcriptActivityLog.push({
      id: String(msg.toolId || msg.id || `step-${i}`),
      at: ts,
      actor: 'agent',
      action: parsed.bareName,
      detail: parsed.summary || null,
      url: parsed.url,
      ok: !parsed.isError,
    });
  }

  return {
    hasBrowserActivity: callCount > 0,
    callCount,
    latestCallId,
    sessionIds,
    latestCall,
    latestScreenshotDataUrl,
    latestUrl,
    latestTitle,
    transcriptActivityLog: transcriptActivityLog.slice(-40),
  };
}
