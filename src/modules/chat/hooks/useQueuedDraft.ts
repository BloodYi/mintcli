import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import type { TFunction } from 'i18next';

import { ApiRequestError } from '@/shared/api';
import {
  appendQueuedMessage,
  clearQueuedMessage,
  draftGeneration,
  hydrateChatDrafts,
  readDraftText,
  readQueuedMessage,
  writeDraftText,
} from '@/shared/chatDrafts';
import type { ChatMessage, QueuedDraft } from '@/shared/types';

const restoreQueuedDraft = (sessionKey: string): QueuedDraft | null => {
  const saved = readQueuedMessage(sessionKey);
  return saved
    ? {
        content: saved.content,
        attachments: [],
        uploadedAttachments: saved.attachments ?? saved.images,
        options: saved.options,
      }
    : null;
};

// Whether the card already shows this stored queued message. Send options are
// not compared: the card does not show them.
const showsQueuedMessage = (card: QueuedDraft, stored: QueuedDraft): boolean => (
  card.content === stored.content
  && JSON.stringify(card.uploadedAttachments ?? []) === JSON.stringify(stored.uploadedAttachments ?? [])
);

// Whether a stored queued message is the card's message with more added after
// it (by this tab or another one), rather than a different message: only then
// do the card's browser files still belong to it. A card holds browser files
// only for attachments it uploaded, and every upload gets its own descriptor,
// so the stored message must start with the card's descriptors.
const extendsQueuedMessage = (card: QueuedDraft, stored: QueuedDraft): boolean => {
  const cardUploads = card.uploadedAttachments ?? [];
  const storedUploads = stored.uploadedAttachments ?? [];
  return JSON.stringify(storedUploads.slice(0, cardUploads.length)) === JSON.stringify(cardUploads);
};

type UseQueuedDraftArgs = {
  /** The open session, or null for a chat that has not been sent yet. */
  sessionKey: string | null;
  sessionKeyRef: MutableRefObject<string | null>;
  draftScopeRef: MutableRefObject<string | null>;
  /** The drafts' generation this composer belongs to; it changes when the account signs out. */
  composerGeneration: MutableRefObject<number>;
  setInput: Dispatch<SetStateAction<string>>;
  inputValueRef: MutableRefObject<string>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  setIsTextareaExpanded: Dispatch<SetStateAction<boolean>>;
  resetCommandMenuState: () => void;
  attachedFilesRef: MutableRefObject<File[]>;
  setAttachedFiles: Dispatch<SetStateAction<File[]>>;
  clearAttachedFiles: (options?: { abortInFlight?: boolean }) => void;
  seedUploadedAttachmentStates: (files: File[], descriptors?: unknown[]) => void;
  recordSentMessage: (text: string, scopeOverride?: string | null) => void;
  addMessage: (msg: ChatMessage) => void;
  t: TFunction<'chat'>;
};

/**
 * The one message a session has waiting for its turn to finish: queueing it,
 * showing it as a card, and taking it back. Used by useChatComposerState.
 */
export function useQueuedDraft({
  sessionKey,
  sessionKeyRef,
  draftScopeRef,
  composerGeneration,
  setInput,
  inputValueRef,
  textareaRef,
  setIsTextareaExpanded,
  resetCommandMenuState,
  attachedFilesRef,
  setAttachedFiles,
  clearAttachedFiles,
  seedUploadedAttachmentStates,
  recordSentMessage,
  addMessage,
  t,
}: UseQueuedDraftArgs) {
  // The waiting message as the card shows it.
  const [queuedDraft, setQueuedDraft] = useState<QueuedDraft | null>(() => {
    if (typeof window === 'undefined' || !sessionKey) {
      return null;
    }
    return restoreQueuedDraft(sessionKey);
  });
  // Which session the in-memory `queuedDraft` belongs to, so editing or
  // deleting the card clears that session's queued message. On a session
  // switch there is one commit where `sessionKey` already points at the new
  // session while `queuedDraft` still holds the old session's draft.
  const queuedDraftSessionRef = useRef<string | null>(sessionKey);

  // Persist a message to send "when this finishes" and show it as the queued
  // card. Used while a turn is in flight and when the user chooses to queue
  // behind background work. Attachments must already be uploaded.
  //
  // A session has one queued turn. A message queued while another is still
  // waiting is added after it rather than replacing it, so a burst of
  // follow-ups all reach the provider, in order, as that turn. The server
  // does the append against what it has stored, and the card shows what it
  // returns: exactly what will be sent.
  //
  // The composer empties when the message is taken, as it does for a direct
  // send, not when the server answers: what the user types during that round
  // trip is the next follow-up and must not be erased with this one. If the
  // server refuses the message, it goes back into the composer, in front of
  // anything typed since, and the composer says so, rather than showing a card
  // nothing will send.
  const queueMessage = useCallback(
    async (durableDraft: QueuedDraft, queuedSessionKey: string | null, originalText: string) => {
      if (composerGeneration.current !== draftGeneration()) return;
      const queuedFromOpenComposer = !queuedSessionKey || sessionKeyRef.current === queuedSessionKey;
      // A review is serialized into the wire payload only. Restore plain text on rejection.
      const clearedText = queuedFromOpenComposer && inputValueRef.current === originalText;
      const clearedFiles = queuedFromOpenComposer && attachedFilesRef.current === durableDraft.attachments;
      if (clearedFiles) clearAttachedFiles();
      let removedDraft = clearedText;
      if (clearedText) {
        setInput('');
        inputValueRef.current = '';
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }
        if (draftScopeRef.current) {
          writeDraftText(draftScopeRef.current, '');
        }
      } else if (!queuedFromOpenComposer && queuedSessionKey && readDraftText(queuedSessionKey) === originalText) {
        removedDraft = true;
        // The user changed sessions during the upload. The composer they left
        // still holds the text as its draft: clear it, or going back and
        // pressing Enter would queue the same message a second time.
        writeDraftText(queuedSessionKey, '');
      }

      let queuedCard = durableDraft;
      let appendedToEarlierMessage = false;
      if (queuedSessionKey) {
        try {
          const { queuedMessage, appended } = await appendQueuedMessage(queuedSessionKey, {
            content: durableDraft.content,
            options: durableDraft.options,
            attachments: durableDraft.uploadedAttachments,
          });
          if (composerGeneration.current !== draftGeneration()) return;
          appendedToEarlierMessage = appended;
          queuedCard = {
            content: queuedMessage.content,
            attachments: durableDraft.attachments,
            uploadedAttachments: queuedMessage.attachments,
            options: queuedMessage.options,
          };
        } catch (error) {
          if (composerGeneration.current !== draftGeneration()) return;
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Failed to queue message:', error);
          addMessage({
            type: 'error',
            // A slash command is refused by design, and the reason is said in
            // the user's language; any other failure shows the server's text.
            content: error instanceof ApiRequestError && error.code === 'QUEUED_MESSAGE_NOT_COMBINABLE'
              ? t('input.queue.notCombinable')
              : `Failed to queue message: ${message}`,
            timestamp: new Date(),
          });
          const withTypedSince = (typedSince: string) => (
            [originalText, typedSince].filter((part) => part.trim()).join('\n\n')
          );
          if (sessionKeyRef.current === queuedSessionKey) {
            if (removedDraft) {
              const restored = withTypedSince(inputValueRef.current);
              setInput(restored);
              inputValueRef.current = restored;
              if (draftScopeRef.current) writeDraftText(draftScopeRef.current, restored);
            }
            if (clearedFiles) {
              setAttachedFiles((current) => [...durableDraft.attachments, ...current]);
              seedUploadedAttachmentStates(durableDraft.attachments, durableDraft.uploadedAttachments);
            }
          } else if (removedDraft) {
            // Browser files cannot follow it into a composer that is not open.
            writeDraftText(queuedSessionKey, withTypedSince(readDraftText(queuedSessionKey)));
          }
          return;
        }
      }

      // Recorded under the session the message was queued FOR, and before
      // the session-switch return below — the queued text must be
      // recallable even when it dispatches without this composer.
      recordSentMessage(durableDraft.content, queuedSessionKey);

      // The server owns dispatch after persistence. If the user changed
      // sessions meanwhile, the durable record is already enough; do not
      // attach its UI card to the newly opened composer.
      if (queuedSessionKey && sessionKeyRef.current !== queuedSessionKey) {
        return true;
      }

      queuedDraftSessionRef.current = queuedSessionKey;
      // The browser files of the messages queued before this one stay with
      // the card, so editing it brings all of them back into the composer;
      // not when the earlier one was already sent and this one queued alone.
      setQueuedDraft((previous) => ({
        ...queuedCard,
        attachments: appendedToEarlierMessage && previous && extendsQueuedMessage(previous, queuedCard)
          ? [...previous.attachments, ...queuedCard.attachments]
          : queuedCard.attachments,
      }));
      return Boolean(queuedSessionKey);
    },
    [
      attachedFilesRef, addMessage, clearAttachedFiles, recordSentMessage, resetCommandMenuState, seedUploadedAttachmentStates, setInput, t,
      // Refs and setters never change; they are listed because this hook receives them.
      composerGeneration, draftScopeRef, inputValueRef, sessionKeyRef, setAttachedFiles, setIsTextareaExpanded, textareaRef,
    ],
  );

  // The VPS dispatcher owns sending. While the card is visible, periodically
  // reconcile it with the server, so the UI notices when the server claims it
  // or another tab adds to it.
  useEffect(() => {
    if (!sessionKey || !queuedDraft) {
      return;
    }
    let cancelled = false;
    const reconcile = async () => {
      await hydrateChatDrafts();
      if (!cancelled && !readQueuedMessage(sessionKey)) {
        queuedDraftSessionRef.current = sessionKey;
        setQueuedDraft(null);
      }
      // Another tab may have added to the queued message; the card shows what
      // will be sent, so it follows the server's copy.
      const stored = cancelled ? null : restoreQueuedDraft(sessionKey);
      if (stored) {
        setQueuedDraft((card) => {
          if (!card || showsQueuedMessage(card, stored)) {
            return card;
          }
          // This tab's browser files stay with its part of the message, so
          // editing the card still brings them back into the composer.
          return extendsQueuedMessage(card, stored) ? { ...stored, attachments: card.attachments } : stored;
        });
      }
    };
    const timer = setInterval(() => { if (!document.hidden) void reconcile(); }, 5_000);
    // A hidden tab's timers are throttled (to about once a minute after a few
    // minutes), so its card can be far behind; catch up as soon as it is shown.
    const reconcileWhenShown = () => {
      if (document.visibilityState === 'visible') {
        void reconcile();
      }
    };
    document.addEventListener('visibilitychange', reconcileWhenShown);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', reconcileWhenShown);
    };
  }, [queuedDraft, sessionKey]);

  // Editing or deleting the card takes the message off the server's queue at
  // once, before the dispatcher's next poll can send it.
  const editQueuedDraft = useCallback(() => {
    if (!queuedDraft) {
      return;
    }
    if (queuedDraftSessionRef.current) {
      clearQueuedMessage(queuedDraftSessionRef.current);
    }
    setQueuedDraft(null);
    setInput(queuedDraft.content);
    inputValueRef.current = queuedDraft.content;
    attachedFilesRef.current = queuedDraft.attachments;
    setAttachedFiles(queuedDraft.attachments);
    seedUploadedAttachmentStates(queuedDraft.attachments, queuedDraft.uploadedAttachments);
    textareaRef.current?.focus();
  }, [attachedFilesRef, inputValueRef, queuedDraft, seedUploadedAttachmentStates, setAttachedFiles, setInput, textareaRef]);

  const deleteQueuedDraft = useCallback(() => {
    if (queuedDraftSessionRef.current) {
      clearQueuedMessage(queuedDraftSessionRef.current);
    }
    setQueuedDraft(null);
  }, []);

  // The card is never written back to storage: the server owns the queued
  // message, and this page's copy of it may already be out of date (sent, or
  // added to from another tab). Queueing appends on the server; editing and
  // deleting clear it there.

  // Switching sessions swaps in that session's queued draft. Browser File
  // objects are local to the mounted composer, while their already-uploaded
  // descriptors restore from storage and remain sendable.
  useEffect(() => {
    queuedDraftSessionRef.current = sessionKey;
    if (!sessionKey) {
      setQueuedDraft(null);
      return;
    }
    setQueuedDraft(restoreQueuedDraft(sessionKey));
  }, [sessionKey]);

  return { queuedDraft, setQueuedDraft, queuedDraftSessionRef, queueMessage, editQueuedDraft, deleteQueuedDraft };
}
