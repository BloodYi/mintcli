import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import ComposerAttachment, { type AttachmentUploadState } from '@/modules/chat/composer/ComposerAttachment';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import { getStoredAuthToken, storeAuthToken } from '@/shared/authToken';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };
const SESSION: ProjectSession = { id: 'session-1' };

const INITIAL_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnMQ';
const REFRESHED_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnMg';

type FakeXhrInstance = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: FormData | null;
  status: number;
  statusText: string;
  responseText: string;
  responseHeaders: Record<string, string>;
  aborted: boolean;
  upload: {
    onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
    onload: (() => void) | null;
  };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  open: (method: string, url: string) => void;
  setRequestHeader: (name: string, value: string) => void;
  getResponseHeader: (name: string) => string | null;
  send: (body: FormData) => void;
  abort: () => void;
  emitProgress: (loaded: number, total: number) => void;
  emitUploadComplete: () => void;
  respond: (status: number, body: unknown, responseHeaders?: Record<string, string>) => void;
  failNetwork: () => void;
};

let xhrInstances: FakeXhrInstance[] = [];

const createFakeXhrInstance = (): FakeXhrInstance => {
  const instance: FakeXhrInstance = {
    method: '',
    url: '',
    headers: {},
    body: null,
    status: 0,
    statusText: '',
    responseText: '',
    responseHeaders: {},
    aborted: false,
    upload: { onprogress: null, onload: null },
    onload: null,
    onerror: null,
    onabort: null,
    open(method: string, url: string) {
      instance.method = method;
      instance.url = url;
    },
    setRequestHeader(name: string, value: string) {
      instance.headers[name.toLowerCase()] = value;
    },
    getResponseHeader(name: string) {
      const lower = name.toLowerCase();
      for (const [key, val] of Object.entries(instance.responseHeaders)) {
        if (key.toLowerCase() === lower) {
          return val;
        }
      }
      return null;
    },
    send(body: FormData) {
      instance.body = body;
    },
    abort() {
      instance.aborted = true;
      instance.onabort?.();
    },
    emitProgress(loaded: number, total: number) {
      instance.upload.onprogress?.({ lengthComputable: true, loaded, total });
    },
    emitUploadComplete() {
      instance.upload.onload?.();
    },
    respond(status: number, body: unknown, responseHeaders: Record<string, string> = {}) {
      instance.status = status;
      instance.statusText = status >= 200 && status < 300 ? 'OK' : 'Error';
      instance.responseText = typeof body === 'string' ? body : JSON.stringify(body);
      instance.responseHeaders = { 'Content-Type': 'application/json', ...responseHeaders };
      instance.onload?.();
    },
    failNetwork() {
      instance.onerror?.();
    },
  };
  xhrInstances.push(instance);
  return instance;
};

const installFakeXhr = () => {
  xhrInstances = [];
  const fakeXhrCtor = vi.fn(function createFakeXhr() {
    return createFakeXhrInstance();
  });
  vi.stubGlobal('XMLHttpRequest', fakeXhrCtor);
};

const renderComposer = () => {
  const sent: Array<{ type: string; sessionId?: string; content?: string; options?: Record<string, unknown> }> = [];
  const errors: string[] = [];
  const view = renderHook(({ session }) =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: session,
      currentSessionId: session.id,
      provider: 'antigravity',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'gemini-4-neon-high',
      currentProviderEffort: 'high',
      isLoading: false,
      canAbortSession: false,
      tokenBudget: null,
      sendMessage: (message) => { sent.push(message as { type: string }); },
      scrollToBottom: () => undefined,
      addMessage: (message) => {
        if (message.type === 'error') {
          errors.push(message.content || '');
        }
      },
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }), { initialProps: { session: SESSION } },
  );
  return {
    view,
    errors,
    chatSends: () => sent.filter((message) => message.type === 'chat.send'),
  };
};

const pasteFiles = (view: ReturnType<typeof renderComposer>['view'], files: File[]) => {
  view.result.current.handlePaste({
    clipboardData: {
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      files,
    },
  } as never);
};

beforeEach(() => {
  resetChatDrafts();
  installFakeXhr();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })));
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('eager attachment upload with progress tracking', () => {
  test('starts uploading immediately when a file is attached, tracks XHR progress, and sends instantly without re-uploading', async () => {
    storeAuthToken(INITIAL_JWT);
    const { view, chatSends } = renderComposer();
    const video = new File([new Uint8Array(1024)], 'demo.mp4', { type: 'video/mp4' });

    await act(async () => {
      pasteFiles(view, [video]);
    });

    // Upload begins immediately before clicking Send.
    assert.equal(xhrInstances.length, 1);
    assert.equal(xhrInstances[0]?.url, '/api/assets/files');
    assert.equal(xhrInstances[0]?.headers.authorization, `Bearer ${INITIAL_JWT}`);
    assert.equal(view.result.current.attachmentUploads.get(video)?.status, 'uploading');
    assert.equal(view.result.current.attachmentUploads.get(video)?.progress, 0);

    await act(async () => {
      xhrInstances[0]?.emitProgress(420, 1000);
    });
    assert.equal(view.result.current.attachmentUploads.get(video)?.progress, 42);

    await act(async () => {
      xhrInstances[0]?.emitUploadComplete();
    });
    assert.equal(view.result.current.attachmentUploads.get(video)?.progress, 99);

    const uploadedRecord = {
      name: 'demo.mp4',
      storedName: '123-demo.mp4',
      path: '/var/lib/mintcli/.mintcli/assets/123-demo.mp4',
      mimeType: 'video/mp4',
      size: 1024,
    };

    await act(async () => {
      xhrInstances[0]?.respond(200, { attachments: [uploadedRecord] }, { 'X-Refreshed-Token': REFRESHED_JWT });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.equal(getStoredAuthToken(), REFRESHED_JWT);
    assert.equal(view.result.current.attachmentUploads.get(video)?.status, 'uploaded');
    assert.equal(view.result.current.attachmentUploads.get(video)?.progress, 100);

    // Sending reuses the pre-uploaded attachment immediately without another upload request.
    await act(async () => {
      view.result.current.setInput('analyze this video');
    });
    await act(async () => {
      await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
    });

    assert.equal(xhrInstances.length, 1, 'must not upload the file a second time on send');
    assert.equal(chatSends().length, 1);
    assert.equal(chatSends()[0]?.content, 'analyze this video');
    assert.deepEqual(chatSends()[0]?.options?.attachments, [uploadedRecord]);
    assert.equal(view.result.current.attachedFiles.length, 0);
    assert.equal(view.result.current.attachmentUploads.size, 0);
  });

  test('submitting while an eager upload is still in flight awaits that upload without duplicating it', async () => {
    const { view, chatSends } = renderComposer();
    const doc = new File(['hello world'], 'report.pdf', { type: 'application/pdf' });

    await act(async () => {
      pasteFiles(view, [doc]);
      view.result.current.setInput('summarize');
    });
    assert.equal(xhrInstances.length, 1);

    let pendingSubmit!: Promise<void>;
    await act(async () => {
      pendingSubmit = view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
    });
    assert.equal(xhrInstances.length, 1, 'submit reuses the in-flight upload');
    assert.equal(view.result.current.isSubmittingUpload, true);
    assert.equal(chatSends().length, 0);

    const uploadedRecord = { name: 'report.pdf', path: '/uploads/report.pdf', mimeType: 'application/pdf', size: 11 };
    await act(async () => {
      xhrInstances[0]?.respond(200, { attachments: [uploadedRecord] });
      await pendingSubmit;
    });

    assert.equal(xhrInstances.length, 1);
    assert.equal(view.result.current.isSubmittingUpload, false);
    assert.equal(chatSends().length, 1);
    assert.deepEqual(chatSends()[0]?.options?.attachments, [uploadedRecord]);
  });

  test('removing an attachment while uploading aborts the in-flight XHR and clears upload state', async () => {
    const { view } = renderComposer();
    const archive = new File(['zip'], 'bundle.zip', { type: 'application/zip' });

    await act(async () => {
      pasteFiles(view, [archive]);
    });
    assert.equal(xhrInstances.length, 1);
    assert.equal(xhrInstances[0]?.aborted, false);

    await act(async () => {
      view.result.current.removeAttachment(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.equal(xhrInstances[0]?.aborted, true);
    assert.equal(view.result.current.attachedFiles.length, 0);
    assert.equal(view.result.current.attachmentUploads.size, 0);
  });

  test('records upload failure cleanly and allows retrying a failed file', async () => {
    const { view } = renderComposer();
    const log = new File(['trace'], 'crash.log', { type: 'text/plain' });

    await act(async () => {
      pasteFiles(view, [log]);
    });
    await act(async () => {
      xhrInstances[0]?.respond(500, { error: 'Disk full' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.equal(view.result.current.attachmentUploads.get(log)?.status, 'error');
    assert.equal(view.result.current.attachmentUploads.get(log)?.error, 'Disk full');

    await act(async () => {
      view.result.current.retryAttachmentUpload(0);
    });
    assert.equal(xhrInstances.length, 2);
    assert.equal(view.result.current.attachmentUploads.get(log)?.status, 'uploading');

    await act(async () => {
      xhrInstances[1]?.respond(200, { attachments: [{ name: 'crash.log', path: '/uploads/crash.log' }] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.equal(view.result.current.attachmentUploads.get(log)?.status, 'uploaded');
    assert.equal(view.result.current.attachmentUploads.get(log)?.progress, 100);
  });

  test('uploads multiple attached files independently in parallel and tracks each file separately', async () => {
    const { view, chatSends } = renderComposer();
    const smallImg = new File([new Uint8Array(200)], 'shot.png', { type: 'image/png' });
    const bigVid = new File([new Uint8Array(2000)], 'clip.mp4', { type: 'video/mp4' });

    await act(async () => {
      pasteFiles(view, [smallImg, bigVid]);
    });
    assert.equal(xhrInstances.length, 2);

    const imgRecord = { name: 'shot.png', path: '/uploads/shot.png', mimeType: 'image/png', size: 200 };
    const vidRecord = { name: 'clip.mp4', path: '/uploads/clip.mp4', mimeType: 'video/mp4', size: 2000 };

    await act(async () => {
      xhrInstances[0]?.respond(200, { attachments: [imgRecord] });
      xhrInstances[1]?.emitProgress(500, 2000);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.equal(view.result.current.attachmentUploads.get(smallImg)?.status, 'uploaded');
    assert.equal(view.result.current.attachmentUploads.get(bigVid)?.status, 'uploading');
    assert.equal(view.result.current.attachmentUploads.get(bigVid)?.progress, 25);

    await act(async () => {
      xhrInstances[1]?.respond(200, { attachments: [vidRecord] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.equal(view.result.current.attachmentUploads.get(bigVid)?.status, 'uploaded');

    await act(async () => {
      await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
    });

    assert.equal(xhrInstances.length, 2);
    assert.equal(chatSends().length, 1);
    assert.deepEqual(chatSends()[0]?.options?.attachments, [imgRecord, vidRecord]);
  });
});

describe('ComposerAttachment progress bar UI', () => {
  test('renders live progress bar while uploading, ready state when done, and retry button on failure', async () => {
    const previousLanguage = i18n.language;
    await i18n.changeLanguage('zh-CN');
    try {
      const file = new File([new Uint8Array(2048)], 'archive.tar.gz', { type: 'application/gzip' });
      const onRetry = vi.fn();
      const uploadingState: AttachmentUploadState = {
        status: 'uploading',
        progress: 64,
        loaded: 1310,
        total: 2048,
      };

      const { rerender } = render(
        <ComposerAttachment
          file={file}
          onRemove={() => {}}
          uploadState={uploadingState}
          onRetry={onRetry}
        />,
      );

      const bar = screen.getByRole('progressbar', { name: 'archive.tar.gz' });
      expect(bar.getAttribute('aria-valuenow')).toBe('64');
      expect(screen.getByText('上传中 64%')).toBeTruthy();

      rerender(
        <ComposerAttachment
          file={file}
          onRemove={() => {}}
          uploadState={{
            status: 'uploaded',
            progress: 100,
            loaded: 2048,
            total: 2048,
            attachment: { name: 'archive.tar.gz', path: '/uploads/archive.tar.gz' },
          }}
          onRetry={onRetry}
        />,
      );

      expect(screen.queryByRole('progressbar')).toBeNull();
      expect(screen.getByText('已上传')).toBeTruthy();

      rerender(
        <ComposerAttachment
          file={file}
          onRemove={() => {}}
          uploadState={{
            status: 'error',
            progress: 64,
            loaded: 1310,
            total: 2048,
            error: 'Network timeout',
          }}
          onRetry={onRetry}
        />,
      );

      expect(screen.getByText('上传失败')).toBeTruthy();
      expect(screen.getByText('Network timeout')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });
});

describe('the attachment draft belongs to the conversation', () => {
  const other = { id: 'other' };
  const makeFile = (content: string) => new File([content], 'same.png', { type: 'image/png' });

  test('navigation separates text, same-name files and progress without cancelling the other chat', async () => {
    const { view } = renderComposer();
    const [a, b] = [makeFile('A'), makeFile('B')];
    act(() => {
      view.result.current.setInput('text A');
      pasteFiles(view, [a]);
    });
    view.rerender({ session: other });
    expect(view.result.current.attachedFiles).toHaveLength(0);
    expect(view.result.current.input).toBe('');
    act(() => {
      view.result.current.setInput('text B');
      pasteFiles(view, [b]);
      xhrInstances[0].emitProgress(63, 100);
    });
    expect(view.result.current.attachmentUploads.has(a)).toBe(false);
    expect(view.result.current.attachedFiles[0]).toBe(b);
    view.rerender({ session: SESSION });
    expect(view.result.current.input).toBe('text A');
    expect(view.result.current.attachedFiles[0]).toBe(a);
    expect(view.result.current.attachmentUploads.get(a)?.progress).toBe(63);
    act(() => view.result.current.removeAttachment(0));
    expect(xhrInstances[0].aborted).toBe(true);
    expect(xhrInstances[1].aborted).toBe(false);
    view.rerender({ session: other });
    expect(view.result.current.input).toBe('text B');
    expect(view.result.current.attachedFiles[0]).toBe(b);
    expect(xhrInstances).toHaveLength(2);
  });

  test('an upload completing after navigation sends once and only consumes the original draft', async () => {
    const { view, chatSends } = renderComposer();
    const [a, b] = [makeFile('A'), makeFile('B')];
    act(() => {
      view.result.current.setInput('text A');
      pasteFiles(view, [a]);
    });
    let pending!: Promise<void>;
    act(() => { pending = view.result.current.handleSubmit({ preventDefault() {} } as never); });
    view.rerender({ session: other });
    expect(view.result.current.isSubmittingUpload).toBe(false);
    act(() => {
      view.result.current.setInput('text B');
      pasteFiles(view, [b]);
    });
    const asset = { path: '/uploads/a.png', name: a.name, mimeType: a.type };
    await act(async () => {
      xhrInstances[0].respond(200, { attachments: [asset] });
      await pending;
    });
    expect(chatSends()).toMatchObject([{ sessionId: SESSION.id, content: 'text A', options: { attachments: [asset] } }]);
    expect(view.result.current.attachedFiles[0]).toBe(b);
    expect(view.result.current.input).toBe('text B');
    view.rerender({ session: SESSION });
    expect(view.result.current.attachedFiles).toHaveLength(0);
    expect(view.result.current.input).toBe('');
  });

  test('a late recall keeps the other chat untouched and restores images and documents without uploading placeholders', async () => {
    const { view, chatSends } = renderComposer();
    const restore = view.result.current.loadRecalledInput;
    const image = { path: '/uploads/timestamp-photo.png', name: 'photo.png' };
    const file = { path: '/uploads/notes.pdf', size: 2048 };
    view.rerender({ session: other });
    act(() => {
      view.result.current.setInput('text B');
      restore(SESSION.id, 'restored', [image, file]);
    });
    expect(view.result.current.input).toBe('text B');
    expect(view.result.current.attachedFiles).toHaveLength(0);
    view.rerender({ session: SESSION });
    const { attachedFiles, attachmentUploads, input } = view.result.current;
    expect(input).toBe('restored');
    expect(attachedFiles.map((item) => item.name)).toEqual(['photo.png', 'notes.pdf']);
    expect(attachedFiles[0].type).toBe('image/png');
    expect(attachmentUploads.get(attachedFiles[1])?.total).toBe(2048);
    const chip = render(<ComposerAttachment
      file={attachedFiles[0]} onRemove={() => {}} uploadState={attachmentUploads.get(attachedFiles[0])}
    />);
    expect(chip.getByRole('img').getAttribute('src')).toContain('/api/assets/images/timestamp-photo.png');
    await act(async () => view.result.current.handleSubmit({ preventDefault() {} } as never));
    expect(xhrInstances).toHaveLength(0);
    expect(chatSends()[0].options?.attachments).toEqual([image, file]);
    expect(view.result.current.attachedFiles).toHaveLength(0);
  });

  test('an image-only inline recall restores real bytes, uploads once and survives a composer remount', async () => {
    const { view } = renderComposer();
    act(() => view.result.current.loadRecalledInput(SESSION.id, '', [{ data: 'data:image/png;base64,QUJD' }]));
    const recovered = view.result.current.attachedFiles[0];
    expect(recovered.size).toBe(3);
    expect(recovered.type).toBe('image/png');
    expect(xhrInstances[0].body?.get('files')).toBe(recovered);
    const asset = { path: '/uploads/recovered.png' };
    await act(async () => xhrInstances[0].respond(200, { attachments: [asset] }));
    view.unmount();
    const next = renderComposer();
    expect(next.view.result.current.attachedFiles[0]).toBe(recovered);
    await act(async () => next.view.result.current.handleSubmit({ preventDefault() {} } as never));
    expect(xhrInstances).toHaveLength(1);
    expect(next.chatSends()[0].options?.attachments).toEqual([asset]);
  });

  test('recall preserves unsent changes and a signed-out callback cannot replace another account’s draft', () => {
    const { view } = renderComposer();
    const restore = view.result.current.loadRecalledInput;
    act(() => {
      view.result.current.setInput('new draft');
      pasteFiles(view, [makeFile('B')]);
    });
    act(() => restore(SESSION.id, 'original', [{ path: '/uploads/a.png' }]));
    expect(view.result.current.input).toBe('original\n\nnew draft');
    expect(view.result.current.attachedFiles.map((item) => item.name)).toEqual(['a.png', 'same.png']);
    view.unmount();
    resetChatDrafts();
    restore(SESSION.id, 'private', [{ path: '/uploads/private.png' }]);
    const next = renderComposer();
    expect(next.view.result.current.input).toBe('');
    expect(next.view.result.current.attachedFiles).toHaveLength(0);
  });
});
