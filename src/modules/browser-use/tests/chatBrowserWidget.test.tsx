import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  extractChatBrowserContext,
  isBrowserToolName,
  parseBrowserToolCall,
} from '@/modules/browser-use/browserToolUtils';
import { BrowserToolCard } from '@/modules/browser-use/BrowserToolCard';
import ChatBrowserWidget from '@/modules/browser-use/ChatBrowserWidget';
import type { UseChatBrowserSessionResult } from '@/modules/browser-use/hooks/useChatBrowserSession';
import type { BrowserUseSession } from '@/modules/browser-use/types';
import type { ChatMessage } from '@/shared/types';

function makeSession(overrides: Partial<BrowserUseSession> = {}): BrowserUseSession {
  return {
    id: 'sess-123',
    chatSessionId: 'chat-1',
    status: 'ready',
    url: 'https://example.com/dashboard',
    title: 'Example Dashboard',
    screenshotDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
    createdAt: '2026-12-13T16:00:00.000Z',
    updatedAt: '2026-12-13T16:01:00.000Z',
    lastAction: 'navigate:https://example.com/dashboard',
    busyAction: null,
    message: 'Browser session is ready.',
    createdBy: 'agent',
    profileName: null,
    viewport: { width: 1440, height: 900 },
    controlMode: 'agent',
    cursor: { x: 720, y: 450, actor: 'agent' },
    tabs: [
      { index: 0, url: 'https://example.com/dashboard', title: 'Dashboard', active: true },
      { index: 1, url: 'https://docs.example.com', title: 'Docs', active: false },
    ],
    activityLog: [
      {
        id: 'act-1',
        at: '2026-12-13T16:00:01.000Z',
        actor: 'agent',
        action: 'create',
        detail: '新浏览器会话',
        url: null,
        ok: true,
      },
      {
        id: 'act-2',
        at: '2026-12-13T16:00:05.000Z',
        actor: 'agent',
        action: 'navigate',
        detail: 'https://example.com/dashboard',
        url: 'https://example.com/dashboard',
        ok: true,
      },
    ],
    ...overrides,
  };
}

function makeBrowserHookResult(overrides: Partial<UseChatBrowserSessionResult> = {}): UseChatBrowserSessionResult {
  const session = overrides.activeSession === undefined ? makeSession() : overrides.activeSession;
  return {
    transcriptContext: {
      hasBrowserActivity: true,
      callCount: 2,
      latestCallId: 'tool-2',
      sessionIds: session ? [session.id] : [],
      latestCall: null,
      latestScreenshotDataUrl: session?.screenshotDataUrl ?? null,
      latestUrl: session?.url ?? null,
      latestTitle: session?.title ?? null,
      transcriptActivityLog: session?.activityLog ?? [],
    },
    sessions: session ? [session] : [],
    activeSession: session,
    mode: 'compact',
    setMode: vi.fn(),
    openBox: vi.fn(),
    selectSession: vi.fn(),
    toggleControl: vi.fn().mockResolvedValue(undefined),
    interact: vi.fn().mockResolvedValue(undefined),
    refreshSnapshot: vi.fn().mockResolvedValue(undefined),
    stopSession: vi.fn().mockResolvedValue(undefined),
    startSession: vi.fn().mockResolvedValue(undefined),
    isBusy: false,
    error: null,
    clearError: vi.fn(),
    hasAnyBrowserPresence: true,
    ...overrides,
  };
}

describe('browserToolUtils', () => {
  it('detects built-in and external MCP browser tool names', () => {
    expect(isBrowserToolName('browser_navigate')).toBe(true);
    expect(isBrowserToolName('mcp__mintcli-browser__browser_click')).toBe(true);
    expect(isBrowserToolName('mcp__mintcli_browser__custom_action')).toBe(true);
    expect(isBrowserToolName('mcp__other-browser__custom_action')).toBe(false);
    expect(isBrowserToolName('mcp_ide-tools_mcp__mintcli-browser__browser_snapshot')).toBe(true);
    expect(isBrowserToolName('mcp__playwright__browser_navigate')).toBe(true);
    expect(isBrowserToolName('Read')).toBe(false);
    expect(isBrowserToolName('Bash')).toBe(false);
  });

  it('parses browser tool results, extracts sessionId and strips huge base64 strings', () => {
    const bigBase64 = `data:image/jpeg;base64,${'A'.repeat(240)}`;
    const parsed = parseBrowserToolCall(
      'mcp__mintcli-browser__browser_navigate',
      { sessionId: 'sess-99', url: 'https://github.com' },
      {
        content: JSON.stringify({
          id: 'sess-99',
          status: 'ready',
          url: 'https://github.com',
          title: 'GitHub',
          screenshotDataUrl: bigBase64,
        }),
      },
      'completed',
    );

    expect(parsed.actionLabel).toBe('打开页面');
    expect(parsed.browserSessionId).toBe('sess-99');
    expect(parsed.screenshotDataUrl).toBe(bigBase64);
    expect(parsed.sanitizedResultText).toContain('[image omitted');
    expect(parsed.sanitizedResultText).not.toContain('A'.repeat(100));
  });

  it('extracts browser context and timeline from chat messages', () => {
    const messages = [
      { id: '1', type: 'user', content: '打开 github.com', timestamp: new Date() },
      {
        id: '2',
        type: 'assistant',
        isToolUse: true,
        toolId: 't1',
        toolName: 'mcp__mintcli-browser__browser_create_session',
        toolInput: {},
        toolResult: { content: JSON.stringify({ id: 'sess-42', status: 'ready' }) },
        timestamp: new Date('2026-12-13T16:00:00Z'),
      },
      {
        id: '3',
        type: 'assistant',
        isToolUse: true,
        toolId: 't2',
        toolName: 'mcp__mintcli-browser__browser_navigate',
        toolInput: { sessionId: 'sess-42', url: 'https://github.com' },
        toolResult: {
          content: JSON.stringify({
            id: 'sess-42',
            url: 'https://github.com',
            title: 'GitHub',
            screenshotDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
          }),
        },
        timestamp: new Date('2026-12-13T16:00:03Z'),
      },
    ] as ChatMessage[];

    const ctx = extractChatBrowserContext(messages);
    expect(ctx.hasBrowserActivity).toBe(true);
    expect(ctx.callCount).toBe(2);
    expect(ctx.sessionIds).toEqual(['sess-42']);
    expect(ctx.latestUrl).toBe('https://github.com');
    expect(ctx.latestTitle).toBe('GitHub');
    expect(ctx.latestScreenshotDataUrl).toBe('data:image/jpeg;base64,ZmFrZQ==');
    expect(ctx.transcriptActivityLog).toHaveLength(2);
  });
});

describe('BrowserToolCard', () => {
  it('renders action badge, thumbnail, and opens the live chat browser box', () => {
    const onOpenBrowserBox = vi.fn();
    render(
      <BrowserToolCard
        toolName="mcp__mintcli-browser__browser_navigate"
        toolInput={{ sessionId: 'sess-123', url: 'https://example.com' }}
        toolResult={{
          content: JSON.stringify({
            id: 'sess-123',
            url: 'https://example.com',
            title: 'Example',
            screenshotDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
          }),
        }}
        toolStatus="completed"
        onOpenBrowserBox={onOpenBrowserBox}
      />,
    );

    expect(screen.getByText('打开页面')).toBeTruthy();
    expect(screen.getByText('https://example.com')).toBeTruthy();

    fireEvent.click(screen.getByText('查看控制'));
    expect(onOpenBrowserBox).toHaveBeenCalledWith('sess-123', false);
  });
});

describe('ChatBrowserWidget', () => {
  it('shows live activity, expands timeline, and toggles user takeover control', () => {
    const browser = makeBrowserHookResult({
      activeSession: makeSession({ busyAction: 'click:"Sign in"' }),
    });
    render(<ChatBrowserWidget browser={browser} />);

    expect(screen.getByTestId('chat-browser-widget')).toBeTruthy();
    expect(screen.getByText('Agent 操作中')).toBeTruthy();
    expect(screen.getByText('点击元素 · "Sign in"')).toBeTruthy();

    // Toggle takeover button
    fireEvent.click(screen.getByText('接管'));
    expect(browser.toggleControl).toHaveBeenCalledTimes(1);

    // Expand activity timeline ("动向")
    fireEvent.click(screen.getByText('动向(2)'));
    expect(screen.getByText('启动浏览器')).toBeTruthy();
    expect(screen.getByText('新浏览器会话')).toBeTruthy();
  });

  it('forwards click, URL navigation, keyboard typing, Enter key, and tab switches in user control mode', () => {
    const browser = makeBrowserHookResult({
      activeSession: makeSession({ controlMode: 'user' }),
    });
    render(<ChatBrowserWidget browser={browser} />);

    expect(screen.getByText('人工接管')).toBeTruthy();

    // Navigate via URL bar
    const urlInput = screen.getByLabelText('浏览器地址栏');
    fireEvent.focus(urlInput);
    fireEvent.change(urlInput, { target: { value: 'https://openai.com' } });
    fireEvent.submit(urlInput.closest('form')!);
    expect(browser.interact).toHaveBeenCalledWith({ action: 'navigate', url: 'https://openai.com' });

    // Switch tab
    fireEvent.click(screen.getByText('Docs'));
    expect(browser.interact).toHaveBeenCalledWith({ action: 'select_tab', tabIndex: 1 });

    // Type text and press Enter
    const textInput = screen.getByLabelText('输入文字到浏览器');
    fireEvent.change(textInput, { target: { value: 'hello world' } });
    fireEvent.submit(textInput.closest('form')!);
    expect(browser.interact).toHaveBeenCalledWith({ action: 'type', text: 'hello world' });

    fireEvent.click(screen.getByTitle('发送回车键'));
    expect(browser.interact).toHaveBeenCalledWith({ action: 'press', key: 'Enter' });
  });

  it('switches cleanly between pill and expanded modes', () => {
    const setMode = vi.fn();
    const pillBrowser = makeBrowserHookResult({ mode: 'pill', setMode });
    const { rerender } = render(<ChatBrowserWidget browser={pillBrowser} />);
    expect(screen.getByTestId('chat-browser-pill')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('展开浏览器小框'));
    expect(setMode).toHaveBeenCalledWith('compact');

    const expandedBrowser = makeBrowserHookResult({ mode: 'expanded', setMode });
    rerender(<ChatBrowserWidget browser={expandedBrowser} />);
    expect(screen.getByTestId('chat-browser-expanded')).toBeTruthy();
    expect(screen.getByText('浏览器动向')).toBeTruthy();
  });
});
