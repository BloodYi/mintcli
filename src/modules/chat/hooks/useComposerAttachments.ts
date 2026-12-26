import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, MutableRefObject } from 'react';
import { useDropzone } from 'react-dropzone';

import { api } from '@/shared/api';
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
export function useComposerAttachments(selectedProjectRef: MutableRefObject<Project | null>) {
  // The files in the order they were added, and the same list for callbacks.
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const attachedFilesRef = useRef<File[]>(attachedFiles);
  attachedFilesRef.current = attachedFiles;

  // How far each file's upload is.
  const [attachmentUploads, setAttachmentUploads] = useState<Map<File, AttachmentUploadState>>(() => new Map());
  // Whether a send is waiting for uploads to finish.
  const [isSubmittingUpload, setIsSubmittingUpload] = useState(false);
  // Why a file was refused, by its name.
  const [fileErrors, setFileErrors] = useState<Map<string, string>>(new Map());
  // Tells the user that a long paste became a file.
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  // Until when a paste stays text however long it is; set by Cmd/Ctrl+Shift+V.
  const forceRawPasteUntilRef = useRef<number>(0);
  const uploadRecordsRef = useRef<Map<File, AttachmentUploadRecord>>(new Map());
  // Retains already-uploaded descriptors by File object reference so editing a
  // queued draft or recovering from a refused send does not re-upload them.
  const uploadedCacheRef = useRef<WeakMap<File, ChatAttachment>>(new WeakMap());
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      for (const record of uploadRecordsRef.current.values()) {
        record.abortController?.abort();
      }
      uploadRecordsRef.current.clear();
    };
  }, []);

  const setUploadStateForFile = useCallback((file: File, nextState: AttachmentUploadState | null) => {
    if (!isMountedRef.current) {
      return;
    }
    setAttachmentUploads((previous) => {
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

  const seedUploadedAttachmentStates = useCallback((files: File[], descriptors?: unknown[]) => {
    files.forEach((file, index) => {
      const cached = uploadedCacheRef.current.get(file);
      const matchedDescriptor = cached ?? (
        descriptors && descriptors.length === files.length
          ? (descriptors[index] as ChatAttachment | undefined)
          : undefined
      );
      if (!matchedDescriptor) {
        return;
      }
      uploadedCacheRef.current.set(file, matchedDescriptor);
      const readyState: AttachmentUploadState = {
        status: 'uploaded',
        progress: 100,
        loaded: file.size,
        total: file.size,
        attachment: matchedDescriptor,
      };
      uploadRecordsRef.current.set(file, {
        state: readyState,
        promise: Promise.resolve(matchedDescriptor),
        abortController: null,
      });
      setUploadStateForFile(file, readyState);
    });
  }, [setUploadStateForFile]);

  const clearAttachedFiles = useCallback((options?: { abortInFlight?: boolean }) => {
    if (options?.abortInFlight) {
      for (const record of uploadRecordsRef.current.values()) {
        record.abortController?.abort();
      }
    }
    uploadRecordsRef.current.clear();
    attachedFilesRef.current = [];
    setAttachedFiles([]);
    setAttachmentUploads(new Map());
    setFileErrors(new Map());
  }, []);

  const startFileUpload = useCallback((file: File): Promise<ChatAttachment> => {
    const existing = uploadRecordsRef.current.get(file);
    if (existing?.state.status === 'uploaded' && existing.state.attachment) {
      return Promise.resolve(existing.state.attachment);
    }
    if (existing?.state.status === 'uploading' && existing.promise) {
      return existing.promise;
    }

    const cached = uploadedCacheRef.current.get(file);
    if (cached) {
      const readyState: AttachmentUploadState = {
        status: 'uploaded',
        progress: 100,
        loaded: file.size,
        total: file.size,
        attachment: cached,
      };
      uploadRecordsRef.current.set(file, {
        state: readyState,
        promise: Promise.resolve(cached),
        abortController: null,
      });
      setUploadStateForFile(file, readyState);
      return Promise.resolve(cached);
    }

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
      uploadedCacheRef.current.set(file, uploaded);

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
        : uploadedCacheRef.current.get(file);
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
      setIsSubmittingUpload(true);
    }
    try {
      return await Promise.all(files.map((file) => startFileUpload(file)));
    } finally {
      if (isMountedRef.current) {
        setIsSubmittingUpload(false);
      }
    }
  }, [startFileUpload]);

  const removeAttachment = useCallback((index: number) => {
    const targetFile = attachedFilesRef.current[index];
    const nextFiles = attachedFilesRef.current.filter((_, currentIndex) => currentIndex !== index);
    attachedFilesRef.current = nextFiles;
    setAttachedFiles(nextFiles);

    if (!targetFile) {
      return;
    }

    if (!nextFiles.includes(targetFile)) {
      const record = uploadRecordsRef.current.get(targetFile);
      record?.abortController?.abort();
      uploadRecordsRef.current.delete(targetFile);
      setUploadStateForFile(targetFile, null);
      setFileErrors((previous) => {
        if (!previous.has(targetFile.name)) {
          return previous;
        }
        const next = new Map(previous);
        next.delete(targetFile.name);
        return next;
      });
    }
  }, [setUploadStateForFile]);

  const retryAttachmentUpload = useCallback((index: number) => {
    const file = attachedFilesRef.current[index];
    if (!file) {
      return;
    }
    const existing = uploadRecordsRef.current.get(file);
    if (existing?.state.status === 'uploading' || existing?.state.status === 'uploaded') {
      return;
    }
    void startFileUpload(file).catch(() => {});
  }, [startFileUpload]);

  const retryFailedAttachments = useCallback(() => {
    attachedFilesRef.current.forEach((file) => {
      const existing = uploadRecordsRef.current.get(file);
      if (!existing || existing.state.status === 'error') {
        void startFileUpload(file).catch(() => {});
      }
    });
  }, [startFileUpload]);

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

      const currentFiles = attachedFilesRef.current;
      const remainingSlots = Math.max(0, MAX_ATTACHMENT_COUNT - currentFiles.length);
      const acceptedFiles = validFiles.slice(0, remainingSlots);

      if (acceptedFiles.length > 0) {
        attachedFilesRef.current = [...currentFiles, ...acceptedFiles];
        setAttachedFiles((previous) => [...previous, ...acceptedFiles].slice(0, MAX_ATTACHMENT_COUNT));

        if (selectedProjectRef.current) {
          acceptedFiles.forEach((file) => {
            void startFileUpload(file).catch(() => {});
          });
        }
      }
    }
  }, [selectedProjectRef, startFileUpload]);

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
        setPasteNotice(`已将大段粘贴文本（${sizeKb} KB）转为 .txt 附件（Cmd/Ctrl+Shift+V 可强制原样粘贴）`);
        window.setTimeout(() => setPasteNotice(null), 5000);
      }
    },
    [handleAttachmentFiles, selectedProjectRef],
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
    attachedFilesRef,
    attachmentUploads,
    isSubmittingUpload,
    fileErrors,
    pasteNotice,
    forceRawPasteUntilRef,
    seedUploadedAttachmentStates,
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
