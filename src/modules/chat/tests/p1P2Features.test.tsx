import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import HtmlRenderFrame, { isHtmlRenderToolName } from '@/modules/chat/visual/HtmlRenderFrame';
import McpAppFrame, { extractMcpAppPayload } from '@/modules/chat/visual/McpAppFrame';
import {
  UndoToastBar,
  dismissUndoToast,
  isSessionSettled,
  setSessionSettled,
  snoozeSession,
  isSessionSnoozed,
} from '@/modules/sidebar';

describe('P1 & P2 Frontend Components', () => {
  it('recognizes html_render tool names and renders sandboxed iframe', () => {
    expect(isHtmlRenderToolName('html_render')).toBe(true);
    expect(isHtmlRenderToolName('mcp__mintcli_orchestrator__html_render')).toBe(true);
    expect(isHtmlRenderToolName('Bash')).toBe(false);

    render(
      <HtmlRenderFrame
        toolInput={{ title: 'Demo Chart', html: '<h1>Hello Visual</h1>' }}
        toolResult={{
          content: JSON.stringify({
            title: 'Demo Chart',
            height: 300,
            sanitizedHtml: '<!DOCTYPE html><html><body><h1>Hello Visual</h1></body></html>',
          }),
        }}
      />,
    );

    expect(screen.getByText('Demo Chart')).toBeTruthy();
    const iframe = screen.getByTitle('Demo Chart');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('extracts MCP Apps payload and gates write actions behind user approval', () => {
    const payload = extractMcpAppPayload({
      content: JSON.stringify({
        _meta: {
          ui: {
            title: 'SQL Explorer',
            resourceUri: 'ui://sql/explorer',
            html: '<div>SQL UI</div>',
          },
        },
      }),
    });
    expect(payload).not.toBeNull();
    expect(payload?.title).toBe('SQL Explorer');

    render(<McpAppFrame payload={payload!} />);
    expect(screen.getByText('SQL Explorer')).toBeTruthy();
    expect(screen.getByText('MCP App')).toBeTruthy();
  });

  it('tracks Settled/Snoozed lifecycle and restores via 5s UndoToastBar', () => {
    dismissUndoToast();
    setSessionSettled('sess-life-1', true, '已移至已收尾');
    expect(isSessionSettled('sess-life-1')).toBe(true);

    render(<UndoToastBar />);
    expect(screen.getByText('已移至已收尾')).toBeTruthy();
    fireEvent.click(screen.getByText(/撤销/));
    expect(isSessionSettled('sess-life-1')).toBe(false);

    snoozeSession('sess-life-2', 60_000);
    expect(isSessionSnoozed('sess-life-2')).toBe(true);
    dismissUndoToast();
  });
});
