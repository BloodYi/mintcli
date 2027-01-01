import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ClipboardEvent, MutableRefObject, SetStateAction } from 'react';
import { useDropzone } from 'react-dropzone';

import { api } from '@/shared/api';
import { chatDraftFiles } from '@/shared/chatDraftFiles';
import { draftGeneration } from '@/shared/chatDrafts';
import { MAX_FILE_UPLOAD_SIZE_BYTES, MAX_FILE_UPLOAD_SIZE_LABEL } from '@/shared/constants';
import type { AttachmentUploadState } from '@/modules/chat/composer/ComposerAttachment';
import type { ChatAttachment, Project } from '@/shared/types';

const MAX_ATTACHMENT_COUNT = 10;
const MAX_ATTACHMENT_SIZE = MAX_FILE_UPLOAD_SIZE_BYTES;
/** Pasting >=32 KiB plain text turns into a .txt attachment (Cmd/Ctrl+Shift+V forces raw paste). */
const LARGE_PASTE_CHAR_THRESHOLD = 32 * 1024;

type AttachmentUploadRecord = {
  state: AttachmentUploadState;
  promise: Promise<ChatAttachment> | null;
  abortController: AbortController | null;
};

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AbortError';

/**
 * The files of the message being written: added with the picker, by dropping or
 * by pasting, uploaded while the user still types, and kept for an edit or a
 * second try. Used by useChatComposerState.
 */
export function useComposerAttachments(selectedProjectRef: MutableRefObject<Project | null>, draftScope: string | null) {
  // Before any project is selected a file belongs to this composer alone.
  const instanceId = useId();
  const scope = draftScope ?? instanceId;
  const generation = useRef(draftGeneration());
  const attachedFiles = useSyncExternalStore(chatDraftFiles.subscribe, () => chatDraftFiles.read(scope));
  // Uploads can finish in a hidden conversation. Only expose the visible files to the UI.
  const [uploadStates, setUploadStates] = useState<Map<File, AttachmentUploadState>>(() => new Map());
  const attachmentUploads = useMemo(() => {
    const visible = new Map<File, AttachmentUploadState>();
    for (const file of attachedFiles) {
      const state = uploadStates.get(file);
      const cached = chatDraftFiles.uploaded(file);
      if (state) visible.set(file, state);
      else if (cached) visible.set(file, {
        status: 'uploaded', progress: 100, loaded: cached.size ?? file.size,
        total: cached.size ?? file.size, attachment: cached,
      });
    }
    return visible;
  }, [attachedFiles, uploadStates]);

  // A slow send must not disable Send in a different chat.
  const [waitingScopes, setWaitingScopes] = useState(() => new Set<string>());
  const isSubmittingUpload = waitingScopes.has(scope);
  // A rejection or paste notice is only relevant to the composer where it happened.
  const [errors, setErrors] = useState(() => ({ scope, value: new Map<string, string>() }));
  const fileErrors = errors.scope === scope ? errors.value : new Map<string, string>();
  const setFileErrors = useCallback((update: SetStateAction<Map<string, string>>) => {
    setErrors((previous) => ({
      scope,
      value: typeof update === 'function' ? update(previous.scope === scope ? previous.value : new Map()) : update,
    }));
  }, [scope]);
  // The notice expires independently of chat navigation.
  const [notice, setNotice] = useState<{ scope: string; text: string } | null>(null);
  const pasteNotice = notice?.scope === scope ? notice.text : null;
  // Until when a paste stays text however long it is; set by Cmd/Ctrl+Shift+V.
  const forceRawPasteUntilRef = useRef<number>(0);
  const uploadRecordsRef = useRef<Map<File, AttachmentUploadRecord>>(new Map());
  const isMountedRef = useRef(true);

  useEffect(() => {
    const records = uploadRecordsRef.current;
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      for (const record of records.values()) {
        record.abortController?.abort();
      }
      records.clear();
      if (chatDraftFiles.read(instanceId).length) chatDraftFiles.write(instanceId, []);
    };
  }, [instanceId]);

  const setUploadStateForFile = useCallback((file: File, nextState: AttachmentUploadState | null) => {
    if (!isMountedRef.current) {
      return;
    }
    setUploadStates((previous) => {
      if (nextState === null) {
        if (!previous.has(file)) {
          return previous;
        }
        const next = new Map(previous);
        next.delete(file);
        return next;
      }
      const current = previous.get(file);
      if (
        current
        && current.status === nextState.status
        && current.progress === nextState.progress
        && current.error === nextState.error
        && current.attachment === nextState.attachment
      ) {
        return previous;
      }
      const next = new Map(previous);
      next.set(file, nextState);
      return next;
    });
  }, []);

  // Bind these callbacks to the scope at dispatch, even if a send finishes
  // while a different conversation is visible. Compare File identity, not names.
  const setAttachedFiles = useCallback((update: SetStateAction<File[]>) => {
    if (generation.current !== draftGeneration()) return;
    const previous = chatDraftFiles.read(scope);
    const next = typeof update === 'function' ? update(previous) : update;
    if (previous === next) return;
    for (const file of previous) {
      if (next.includes(file)) continue;
      uploadRecordsRef.current.get(file)?.abortController?.abort();
      uploadRecordsRef.current.delete(file);
      setUploadStateForFile(file, null);
    }
    chatDraftFiles.write(scope, next);
  }, [scope, setUploadStateForFile]);

  const consumeAttachments = useCallback((submitted: File[]) => {
    if (submitted.length) setAttachedFiles((files) => files.filter((file) => !submitted.includes(file)));
  }, [setAttachedFiles]);

  const clearAttachedFiles = useCallback(() => {
    setAttachedFiles([]);
    setFileErrors(new Map());
  }, [setAttachedFiles, setFileErrors]);

  const startFileUpload = useCallback((file: File): Promise<ChatAttachment> => {
    const existing = uploadRecordsRef.current.get(file);
    if (existing?.state.status === 'uploaded' && existing.state.attachment) {
      return Promise.resolve(existing.state.attachment);
    }
    if (existing?.state.status === 'uploading' && existing.promise) {
      return existing.promise;
    }

    const cached = chatDraftFiles.uploaded(file);
    if (cached) return Promise.resolve(cached);

    const abortController = new AbortController();
    const initialState: AttachmentUploadState = {
      status: 'uploading',
      progress: 0,
      loaded: 0,
      total: file.size,
    };
    const record: AttachmentUploadRecord = {
      state: initialState,
      promise: null,
      abortController,
    };
    uploadRecordsRef.current.set(file, record);
    setUploadStateForFile(file, initialState);

    const promise = (async () => {
      const formData = new FormData();
      formData.append('files', file);

      const response = await api.assets.uploadFilesWithProgress(formData, {
        signal: abortController.signal,
        onProgress: ({ loaded, total, percent }) => {
          if (uploadRecordsRef.current.get(file) !== record) {
            return;
          }
          const nextProgress = Math.min(99, Math.max(0, percent));
          const nextTotal = total || file.size;
          if (nextProgress === record.state.progress && loaded === record.state.loaded) {
            return;
          }
          const nextState: AttachmentUploadState = {
            status: 'uploading',
            progress: nextProgress,
            loaded,
            total: nextTotal,
          };
          record.state = nextState;
          setUploadStateForFile(file, nextState);
        },
      });

      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || body?.message || 'Failed to upload files');
      }

      const result = await response.json();
      if (!Array.isArray(result.attachments) || result.attachments.length !== 1) {
        throw new Error('File upload returned an incomplete result');
      }

      const uploaded = result.attachments[0] as ChatAttachment;
      if (generation.current !== draftGeneration()) throw new DOMException('Draft session ended', 'AbortError');
      chatDraftFiles.rememberUpload(file, uploaded);

      if (uploadRecordsRef.current.get(file) === record) {
        const doneState: AttachmentUploadState = {
          status: 'uploaded',
          progress: 100,
          loaded: file.size,
          total: file.size,
          attachment: uploaded,
        };
        record.state = doneState;
        record.abortController = null;
        setUploadStateForFile(file, doneState);
      }

      return uploaded;
    })().catch((error: unknown) => {
      if (uploadRecordsRef.current.get(file) === record) {
        record.abortController = null;
        record.promise = null;
        if (isAbortError(error)) {
          uploadRecordsRef.current.delete(file);
          setUploadStateForFile(file, null);
        } else {
          const message = error instanceof Error ? error.message : 'Failed to upload files';
          const failedState: AttachmentUploadState = {
            status: 'error',
            progress: record.state.progress,
            loaded: record.state.loaded,
            total: record.state.total,
            error: message,
          };
          record.state = failedState;
          setUploadStateForFile(file, failedState);
        }
      }
      throw error;
    });

    record.promise = promise;
    return promise;
  }, [setUploadStateForFile]);

  useEffect(() => {
    if (!selectedProjectRef.current || generation.current !== draftGeneration()) return;
    for (const file of attachedFiles) {
      if (!chatDraftFiles.uploaded(file) && !uploadRecordsRef.current.has(file)) {
        void startFileUpload(file).catch(() => {});
      }
    }
  }, [attachedFiles, selectedProjectRef, startFileUpload]);

  const ensureAttachmentsUploaded = useCallback(async (files: File[]): Promise<ChatAttachment[]> => {
    if (files.length === 0) {
      return [];
    }

    const readyDescriptors: ChatAttachment[] = [];
    let allReady = true;
    for (const file of files) {
      const record = uploadRecordsRef.current.get(file);
      const readyAttachment = record?.state.status === 'uploaded'
        ? record.state.attachment
        : chatDraftFiles.uploaded(file);
      if (readyAttachment) {
        readyDescriptors.push(readyAttachment);
      } else {
        allReady = false;
        break;
      }
    }
    if (allReady) {
      return readyDescriptors;
    }

    if (isMountedRef.current) {
      setWaitingScopes((previous) => new Set(previous).add(scope));
    }
    try {
      return await Promise.all(files.map((file) => startFileUpload(file)));
    } finally {
      if (isMountedRef.current) {
        setWaitingScopes((previous) => {
          const next = new Set(previous);
          next.delete(scope);
          return next;
        });
      }
    }
  }, [scope, startFileUpload]);

  const removeAttachment = useCallback((index: number) => {
    const targetFile = chatDraftFiles.read(scope)[index];
    if (!targetFile) return;
    setAttachedFiles((files) => files.filter((_, currentIndex) => currentIndex !== index));
    setFileErrors((previous) => {
      const next = new Map(previous);
      next.delete(targetFile.name);
      return next;
    });
  }, [scope, setAttachedFiles, setFileErrors]);

  const retryAttachmentUpload = useCallback((index: number) => {
    const file = chatDraftFiles.read(scope)[index];
    if (!file) {
      return;
    }
    const existing = uploadRecordsRef.current.get(file);
    if (existing?.state.status === 'uploading' || existing?.state.status === 'uploaded') {
      return;
    }
    void startFileUpload(file).catch(() => {});
  }, [scope, startFileUpload]);

  const retryFailedAttachments = useCallback(() => {
    chatDraftFiles.read(scope).forEach((file) => {
      const existing = uploadRecordsRef.current.get(file);
      if (!existing || existing.state.status === 'error') {
        void startFileUpload(file).catch(() => {});
      }
    });
  }, [scope, startFileUpload]);

  const handleAttachmentFiles = useCallback((files: File[]) => {
    const validFiles = files.filter((file) => {
      try {
        if (!file || typeof file !== 'object') {
          console.warn('Invalid file object:', file);
          return false;
        }

        if (file.size > MAX_ATTACHMENT_SIZE) {
          const fileName = file.name || 'Unknown file';
          setFileErrors((previous) => {
            const next = new Map(previous);
            next.set(fileName, `File too large (max ${MAX_FILE_UPLOAD_SIZE_LABEL})`);
            return next;
          });
          return false;
        }

        return true;
      } catch (error) {
        console.error('Error validating file:', error, file);
        return false;
      }
    });

    if (validFiles.length > 0) {
      setFileErrors((previous) => {
        const next = new Map(previous);
        validFiles.forEach((file) => next.delete(file.name));
        return next;
      });

      const currentFiles = chatDraftFiles.read(scope);
      const remainingSlots = Math.max(0, MAX_ATTACHMENT_COUNT - currentFiles.length);
      const acceptedFiles = validFiles.slice(0, remainingSlots);

      if (acceptedFiles.length > 0) {
        setAttachedFiles((previous) => [...previous, ...acceptedFiles].slice(0, MAX_ATTACHMENT_COUNT));

        if (selectedProjectRef.current) {
          acceptedFiles.forEach((file) => {
            void startFileUpload(file).catch(() => {});
          });
        }
      }
    }
  }, [scope, selectedProjectRef, setAttachedFiles, setFileErrors, startFileUpload]);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(event.clipboardData.items);
      const pastedFiles: File[] = [];

      items.forEach((item) => {
        if (item.kind !== 'file') {
          return;
        }
        const file = item.getAsFile();
        if (file) {
          pastedFiles.push(file);
        }
      });

      if (pastedFiles.length > 0) {
        handleAttachmentFiles(pastedFiles);
        return;
      }

      if (items.length === 0 && event.clipboardData.files.length > 0) {
        const files = Array.from(event.clipboardData.files);
        if (files.length > 0) {
          handleAttachmentFiles(files);
          return;
        }
      }

      // Large plain-text paste (>=32 KiB) automatically converts into a .txt attachment
      // so huge logs/JSON don't freeze the textarea. Cmd/Ctrl+Shift+V bypasses this.
      const pastedText = event.clipboardData.getData('text/plain');
      const allowRaw = performance.now() <= forceRawPasteUntilRef.current;
      if (
        !allowRaw
        && pastedText
        && pastedText.length >= LARGE_PASTE_CHAR_THRESHOLD
        && selectedProjectRef.current
      ) {
        event.preventDefault();
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const txtFile = new File([pastedText], `pasted-text-${stamp}.txt`, { type: 'text/plain' });
        handleAttachmentFiles([txtFile]);
        const sizeKb = Math.max(1, Math.round(pastedText.length / 1024));
        const nextNotice = { scope, text: `已将大段粘贴文本（${sizeKb} KB）转为 .txt 附件（Cmd/Ctrl+Shift+V 可强制原样粘贴）` };
        setNotice(nextNotice);
        window.setTimeout(() => setNotice((current) => current === nextNotice ? null : current), 5000);
      }
    },
    [handleAttachmentFiles, scope, selectedProjectRef],
  );

  const { getRootProps, getInputProps, isDragActive, open } = useDropzone({
    maxSize: MAX_ATTACHMENT_SIZE,
    maxFiles: MAX_ATTACHMENT_COUNT,
    onDrop: handleAttachmentFiles,
    onDropRejected: (rejections) => {
      setFileErrors(new Map(rejections.map(({ file, errors }) => [
        file.name,
        errors.some((error) => error.code === 'file-too-large')
          ? `File too large (max ${MAX_FILE_UPLOAD_SIZE_LABEL})`
          : `You can attach up to ${MAX_ATTACHMENT_COUNT} files at once.`,
      ])));
    },
    noClick: true,
    noKeyboard: true,
  });

  return {
    attachedFiles,
    setAttachedFiles,
    attachmentUploads,
    isSubmittingUpload,
    fileErrors,
    pasteNotice,
    forceRawPasteUntilRef,
    consumeAttachments,
    clearAttachedFiles,
    ensureAttachmentsUploaded,
    removeAttachment,
    retryAttachmentUpload,
    retryFailedAttachments,
    handlePaste,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker: open,
  };
}
