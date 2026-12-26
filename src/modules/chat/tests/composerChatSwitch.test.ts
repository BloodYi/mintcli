import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { readDraftText, resetChatDrafts, writeDraftText } from '@/shared/chatDrafts';
import type { PermissionMode, Project } from '@/shared/types';

/**
 * One composer serves every chat, so it lives on when another chat is opened.
 * An edit that was begun, or a command the server is still reading, belongs to
 * the chat it was started in: neither may send into the chat that is open now
 * or take its draft away.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };

/** The commands the server is reading, the oldest first. */
let commands: Array<(result: object) => void> = [];
const answerCommand = (result: object) => act(async () => {
  assert.ok(commands.length > 0, 'a command is waiting');
  commands.shift()?.(result);
  // The answer is read in a few steps, none of which may wait for a timer.
  for (let step = 0; step < 5; step += 1) await new Promise((next) => { setImmediate(next); });
});

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  commands = [];
  resetChatDrafts();
  writeDraftText('B', 'draft of B');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/commands/list') {
      return jsonResponse({ builtIn: [{ name: '/cost', namespace: 'builtin' }], custom: [{ name: '/echo', namespace: 'project', path: '/tmp/echo.md' }], count: 2 });
    }
    if (url === '/api/commands/execute') {
      return new Promise<Response>((resolve) => { commands.push((result) => resolve(jsonResponse(result))); });
    }
    return jsonResponse(url.includes('/skills') ? { success: true, data: { skills: [] } } : []);
  }));
});

afterEach(() => {
  resetChatDrafts();
  vi.unstubAllGlobals();
});

async function openChatA() {
  const sent: Array<{ type: string; sessionId: string; content: string; anchorId?: string }> = [];
  const view = renderHook(({ id }) => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: { id },
    currentSessionId: id,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: (message) => { sent.push(message as (typeof sent)[number]); },
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }), { initialProps: { id: 'A' } });
  await waitFor(() => assert.equal(view.result.current.slashCommandsCount, 2));
  const composer = () => view.result.current;
  return {
    composer,
    sent,
    open: (id: string) => act(async () => { view.rerender({ id }); }),
    type: (text: string) => act(async () => { composer().setInput(text); }),
    submit: () => act(async () => { await composer().handleSubmit({ preventDefault: () => undefined } as never); }),
  };
}

test('a custom command read after a chat switch waits in its own chat', async () => {
  const { composer, sent, open, type, submit } = await openChatA();
  await type('/echo hello');
  await submit();
  await open('B');
  await answerCommand({ type: 'custom', content: 'expanded for A' });
  assert.deepEqual(sent, []);
  assert.equal(composer().input, 'draft of B');
  assert.equal(readDraftText('B'), 'draft of B');
  await open('A');
  assert.equal(composer().input, '/echo hello');

  // With its chat still open it is sent there, as always.
  await submit();
  await answerCommand({ type: 'custom', content: 'expanded for A' });
  assert.deepEqual(sent.map(({ type: kind, sessionId, content }) => [kind, sessionId, content]), [['chat.send', 'A', 'expanded for A']]);
  assert.equal(composer().input, '');
});

test('a custom command read after the user has signed out leaves no draft for the next one', async () => {
  const { sent, open, type, submit } = await openChatA();
  await type('/echo private words');
  await submit();
  await open('B');
  resetChatDrafts();
  vi.mocked(fetch).mockClear();
  await answerCommand({ type: 'custom', content: 'expanded for A' });
  assert.deepEqual(sent, []);
  assert.equal(readDraftText('A'), '');
  assert.equal(localStorage.getItem('chat-drafts')?.includes('private words') ?? false, false);
  // Longer than a draft waits to be saved.
  await act(() => new Promise((done) => setTimeout(done, 1_100)));
  assert.equal(vi.mocked(fetch).mock.calls.length, 0);
});

test('a custom command is sent in the step that brings its text, so nothing can come in between', async () => {
  const { composer, sent, open, type, submit } = await openChatA();
  await type('/echo private words');
  await submit();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    await answerCommand({ type: 'custom', content: 'expanded for A' });
    assert.deepEqual(sent.map(({ sessionId, content }) => [sessionId, content]), [['A', 'expanded for A']]);
    assert.equal(composer().input, '');
    // Neither a send by hand, nor another chat, nor a sign-out finds anything of it.
    await submit();
    await open('B');
    resetChatDrafts();
    vi.mocked(fetch).mockClear();
    await act(async () => { vi.runAllTimers(); });
  } finally {
    vi.useRealTimers();
  }
  assert.equal(sent.length, 1);
  assert.equal(readDraftText('A'), '');
  assert.equal(localStorage.getItem('chat-drafts')?.includes('private words') ?? false, false);
  assert.equal(vi.mocked(fetch).mock.calls.length, 0);
});

test('what the user writes while the server reads a command stays for the next message', async () => {
  const { composer, sent, type, submit } = await openChatA();
  await type('/echo hello');
  await submit();
  await type('the next message');
  await answerCommand({ type: 'custom', content: 'expanded for A' });
  assert.deepEqual(sent.map(({ content }) => content), ['expanded for A']);
  assert.equal(composer().input, 'the next message');
  assert.equal(readDraftText('A'), 'the next message');
  await submit();
  assert.deepEqual(sent.map(({ content }) => content), ['expanded for A', 'the next message']);

  // Picked from the menu, the command itself is still there and is what its text replaces.
  await type('/echo');
  act(() => { composer().handleCommandSelect({ name: '/echo', namespace: 'project', path: '/tmp/echo.md' }, 1, false); });
  await answerCommand({ type: 'custom', content: 'expanded again' });
  assert.equal(sent.at(-1)?.content, 'expanded again');
  assert.equal(composer().input, '');
});

test('two commands that are read at the same time are both sent', async () => {
  const { composer, sent, type, submit } = await openChatA();
  for (const command of ['/echo one', '/echo two']) {
    await type(command);
    await submit();
  }
  await answerCommand({ type: 'custom', content: 'text one' });
  await answerCommand({ type: 'custom', content: 'text two' });
  assert.deepEqual(sent.map(({ content }) => content), ['text one', 'text two']);
  assert.equal(composer().input, '');
});

test('compacting an idle chat leaves what the user is writing', async () => {
  const { composer, sent, open, type } = await openChatA();
  await type('half a sentence');
  await act(async () => { composer().triggerIdleCompaction(); });
  assert.deepEqual(sent.map(({ sessionId, content }) => [sessionId, content]), [['A', '/compact']]);
  assert.equal(composer().input, 'half a sentence');
  await open('B');
  assert.equal(composer().input, 'draft of B');
  assert.equal(readDraftText('A'), 'half a sentence');
  assert.equal(sent.length, 1);
});

test('a built-in command clears its own text and no other', async () => {
  const { composer, open, type, submit } = await openChatA();
  await type('/cost');
  await submit();
  await open('B');
  await answerCommand({ type: 'builtin', action: 'cost', data: {} });
  assert.equal(composer().commandModalPayload?.kind, 'cost');
  assert.equal(composer().input, 'draft of B');
  assert.equal(readDraftText('B'), 'draft of B');

  await open('A');
  await type('/cost');
  await submit();
  await type('typed while waiting');
  await answerCommand({ type: 'builtin', action: 'cost', data: {} });
  assert.equal(composer().input, 'typed while waiting');

  // Picked from the menu, the text is still there when the answer comes.
  await type('/cost');
  act(() => { composer().handleCommandSelect({ name: '/cost', namespace: 'builtin' }, 0, false); });
  await answerCommand({ type: 'builtin', action: 'cost', data: {} });
  assert.equal(composer().input, '');
});

test('an edit stays with its chat: another chat sends a new message, and the edit goes on afterwards', async () => {
  const { composer, sent, open, submit } = await openChatA();
  await act(async () => { composer().beginEditMessage({ type: 'user', content: 'first version', timestamp: 0, transcriptAnchorId: 'anchor-A' }); });
  assert.equal(composer().editingAnchorId, 'anchor-A');
  await open('B');
  assert.equal(composer().editingAnchorId, null);
  await submit();
  await open('A');
  assert.equal(composer().editingAnchorId, 'anchor-A');
  assert.equal(composer().input, 'first version');
  await submit();
  assert.equal(composer().editingAnchorId, null);
  assert.deepEqual(sent.map(({ type, sessionId, content, anchorId }) => [type, sessionId, content, anchorId]), [
    ['chat.send', 'B', 'draft of B', undefined],
    ['chat.edit-send', 'A', 'first version', 'anchor-A'],
  ]);
});
