import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { readDraftText } from '@/shared/chatDrafts';
import type { ChatMessage, LLMProvider, PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * The first message of a brand-new chat allocates its session id with
 * `POST /api/providers/sessions` and only then sends. Nothing in the composer
 * changes while that request is out — the text stays, the send button stays
 * enabled — so on a slow server the user presses Enter (or clicks send) again.
 * Each of those submits used to allocate its own session and send the same
 * first message to it: one chat, two sessions, two agents doing the same work
 * (#1306).
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };

type PendingCreate = { resolve: (response: Response) => void };

let pendingCreates: PendingCreate[] = [];
let createdCount = 0;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Answers the session gateway only when the test says so, the way a busy
// server leaves the first request hanging while the user tries again.
const releaseCreates = async (status = 201, legacy = false) => {
  const waiting = pendingCreates;
  pendingCreates = [];
  await act(async () => {
    for (const pending of waiting) {
      createdCount += 1;
      pending.resolve(status === 201
        ? jsonResponse({ success: true, data: {
          sessionId: `session-${createdCount}`, sessionName: 'hello',
          ...(!legacy && { quotaAutoContinueOnSend: true }),
        } }, 201)
        : jsonResponse({ success: false, error: 'boom' }, status));
    }
    // Let every awaiting submit run to its end.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const createRequests = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls
  .filter(([url, init]) => String(url) === '/api/providers/sessions' && (init as RequestInit | undefined)?.method === 'POST');

const renderComposer = (initialSession: ProjectSession | null, fastMode?: boolean, transport?: {
  provider?: LLMProvider;
  accept?: () => boolean;
  autoContinue?: boolean;
}) => {
  const sent: Array<{ type: string; sessionId?: string; content?: string; options?: Record<string, unknown>; enableQuotaAutoContinue?: boolean }> = [];
  const addedMessages = vi.fn<(message: ChatMessage) => void>();
  const onSessionProcessing = vi.fn();
  const established: string[] = [];
  const view = renderHook(({ session }: { session: ProjectSession | null }) =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: session,
      currentSessionId: session?.id ?? null,
      provider: transport?.provider ?? (fastMode === undefined ? 'claude' : 'codex'),
      fastMode,
      enableQuotaAutoContinue: transport?.autoContinue,
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: false,
      canAbortSession: false,
      tokenBudget: null,
      sendMessage: (message) => {
        sent.push(message as { type: string });
        return transport?.accept?.();
      },
      onSessionProcessing,
      onSessionEstablished: (sessionId) => { established.push(sessionId); },
      scrollToBottom: () => undefined,
      addMessage: addedMessages,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
  { initialProps: { session: initialSession } });
  return { view, established, addedMessages, onSessionProcessing, chatSends: () => sent.filter((message) => message.type === 'chat.send') };
};

const renderNewChat = () => renderComposer(null);

test('only an opted-in new chat arms quota recovery on the accepted first send', async () => {
  const { view, chatSends } = renderComposer(null, true, { autoContinue: true });
  await act(async () => { view.result.current.setInput('first'); });
  await act(async () => { void view.result.current.handleSubmit({ preventDefault() {} } as never); });
  assert.equal(chatSends().length, 0);
  await releaseCreates();
  assert.equal(chatSends()[0].sessionId, 'session-1');
  assert.equal(chatSends()[0].enableQuotaAutoContinue, true);
  assert.equal(chatSends()[0].options?.permissionMode, 'default');
  assert.equal(chatSends()[0].options?.fastMode, true);
  assert.equal(fetchMock.mock.calls.some(([url]) => String(url).includes('quota-auto-continue')), false);
  view.rerender({ session: { id: 'existing' } });
  await act(async () => { view.result.current.setInput('follow-up'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
  assert.equal(chatSends()[1].enableQuotaAutoContinue, undefined);
});

test('a server awaiting restart uses the existing quota endpoint only after an accepted send', async () => {
  const accept = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const { view } = renderComposer(null, true, { autoContinue: true, accept });
  const submits = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('quota-auto-continue'));
  await act(async () => { view.result.current.setInput('first'); });
  await act(async () => { void view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await releaseCreates(201, true);
  assert.equal(submits().length, 0);
  await act(async () => { void view.result.current.handleSubmit({ preventDefault() {} } as never); });
  await releaseCreates(201, true);
  assert.equal(submits().length, 1);
  assert.equal(submits()[0][0], '/api/scheduled-messages/quota-auto-continue/session-2');
  assert.equal(JSON.parse(submits()[0][1].body).action, 'enable');
});

test('turning auto mode off during session creation takes effect before sending', async () => {
  const choice = { autoContinue: true };
  const { view, chatSends } = renderComposer(null, true, choice);
  await act(async () => { view.result.current.setInput('first'); });
  await act(async () => { void view.result.current.handleSubmit({ preventDefault() {} } as never); });
  choice.autoContinue = false;
  view.rerender({ session: null });
  await releaseCreates();
  assert.equal(chatSends()[0].enableQuotaAutoContinue, undefined);
});

test('switching sessions during creation preserves the submitted draft’s own choice', async () => {
  const choice = { autoContinue: true };
  const { view, chatSends } = renderComposer(null, true, choice);
  await act(async () => { view.result.current.setInput('first'); });
  await act(async () => { void view.result.current.handleSubmit({ preventDefault() {} } as never); });
  choice.autoContinue = false;
  view.rerender({ session: { id: 'existing' } });
  await releaseCreates();
  assert.equal(chatSends()[0].sessionId, 'session-1');
  assert.equal(chatSends()[0].enableQuotaAutoContinue, true);
});

let fetchMock: ReturnType<typeof vi.fn>;
let pendingUploads: PendingCreate[] = [];

const uploadRequests = () => fetchMock.mock.calls
  .filter(([url, init]) => String(url) === '/api/assets/files' && (init as RequestInit | undefined)?.method === 'POST');

beforeEach(() => {
  pendingCreates = [];
  pendingUploads = [];
  createdCount = 0;
  fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) === '/api/providers/sessions' && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { pendingCreates.push({ resolve }); });
    }
    if (String(url) === '/api/assets/files' && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { pendingUploads.push({ resolve }); });
    }
    return Promise.resolve(jsonResponse([]));
  });
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('Antigravity sends identify each user row and a refused send leaves only the draft', async () => {
  const accept = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const { view, chatSends, addedMessages, onSessionProcessing } = renderComposer(
    { id: 'existing-agy-session' }, undefined, { provider: 'antigravity', accept },
  );
  const submit = async () => {
    await act(async () => { view.result.current.setInput('Continue'); });
    await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });
  };

  await submit();
  assert.equal(view.result.current.input, 'Continue');
  assert.equal(addedMessages.mock.calls.length, 0);
  assert.equal(onSessionProcessing.mock.calls.length, 0);

  await submit();
  await submit();
  const acceptedIds = chatSends().slice(1).map((send) => send.options?.clientMessageId);
  assert.ok(acceptedIds.every((id) => typeof id === 'string' && id.length === 36));
  assert.equal(new Set(acceptedIds).size, 2);
  assert.deepEqual(addedMessages.mock.calls.map(([message]) => message.clientMessageId), acceptedIds);
});

test('submitting again while the new chat\'s session is being created allocates one session and sends once', async () => {
  const { view, established, chatSends } = renderNewChat();
  await act(async () => { view.result.current.setInput('hello'); });

  const secondSubmit = { preventDefault: vi.fn() };
  await act(async () => {
    // Enter, then Enter (or a click on send) while the first request is out.
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
    void view.result.current.handleSubmit(secondSubmit as never);
  });
  await releaseCreates();

  assert.equal(createRequests(fetchMock).length, 1, 'one POST /api/providers/sessions');
  assert.equal(chatSends()[0].enableQuotaAutoContinue, undefined);
  assert.deepEqual(established, ['session-1']);
  assert.deepEqual(
    chatSends().map((message) => [message.sessionId, message.content]),
    [['session-1', 'hello']],
    'the first message goes to one session, once',
  );
  // The ignored submit may come from the form: without this the browser would
  // run a native form submission and reload the page.
  assert.equal(secondSubmit.preventDefault.mock.calls.length, 1);
});

test('a failed session creation does not block the retry', async () => {
  const { view, established, chatSends } = renderNewChat();
  await act(async () => { view.result.current.setInput('hello'); });

  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  await releaseCreates(500);
  assert.equal(chatSends().length, 0);
  assert.equal(view.result.current.input, 'hello', 'the text stays for the retry');

  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  await releaseCreates();

  assert.equal(createRequests(fetchMock).length, 2);
  assert.deepEqual(established, ['session-2']);
  assert.deepEqual(chatSends().map((message) => message.sessionId), ['session-2']);
});

test('submitting again while an attachment uploads sends the message once', async () => {
  const { view, chatSends } = renderComposer({ id: 'session-existing' });
  const image = new File(['png'], 'shot.png', { type: 'image/png' });
  await act(async () => {
    view.result.current.setInput('look at this');
    view.result.current.handlePaste({
      clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => image }], files: [] },
    } as never);
  });

  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  await act(async () => {
    for (const pending of pendingUploads) {
      pending.resolve(jsonResponse({ attachments: [{ name: 'shot.png', mimeType: 'image/png' }] }));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  assert.equal(uploadRequests().length, 1, 'the attachment is uploaded once');
  assert.deepEqual(
    chatSends().map((message) => [message.sessionId, message.content]),
    [['session-existing', 'look at this']],
  );
});

test('a pending new chat does not hold up a submit in another session', async () => {
  const { view, chatSends } = renderNewChat();
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  // The user leaves the new chat while its session is still being created.
  view.rerender({ session: { id: 'session-other' } });
  await act(async () => { view.result.current.setInput('elsewhere'); });
  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  assert.deepEqual(
    chatSends().map((message) => [message.sessionId, message.content]),
    [['session-other', 'elsewhere']],
  );
  await releaseCreates();
});


for (const fastMode of [true, false]) {
  test(`new Codex conversations save Fast=${fastMode} before navigation and send it with the first turn`, async () => {
    const { view, chatSends } = renderComposer(null, fastMode);
    await act(async () => { view.result.current.setInput('hello'); });
    await act(async () => { void view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });
    const request = createRequests(fetchMock)[0];
    assert.equal(JSON.parse((request[1] as RequestInit).body as string).fastMode, fastMode);
    await releaseCreates();
    assert.equal(chatSends()[0]?.options?.fastMode, fastMode);
    assert.equal(chatSends()[0]?.options?.effort, 'medium');
  });
}

test('a late send clears its original draft and preserves the newly opened chat', async () => {
  const { view, chatSends } = renderNewChat();
  await act(async () => { view.result.current.setInput('first message'); });
  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  view.rerender({ session: { id: 'another' } });
  await act(async () => { view.result.current.setInput('still writing'); });
  await releaseCreates();
  assert.equal(chatSends().length, 1);
  assert.equal(readDraftText('project:project-1'), '');
  assert.equal(view.result.current.input, 'still writing');
  assert.equal(readDraftText('another'), 'still writing');
});
