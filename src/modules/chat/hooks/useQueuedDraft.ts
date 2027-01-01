import { useCallback, useEffect, useState } from 'react';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import type { TFunction } from 'i18next';

import { ApiRequestError } from '@/shared/api';
import { chatDraftFiles } from '@/shared/chatDraftFiles';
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
  setAttachedFiles: Dispatch<SetStateAction<File[]>>;
  consumeAttachments: (files: File[]) => void;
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
  setAttachedFiles,
  consumeAttachments,
  recordSentMessage,
  addMessage,
  t,
}: UseQueuedDraftArgs) {
  // Keep the card and scope together. A switch must replace the card before
  // rendering its Edit/Delete actions, even if a queue response arrives late.
  const [card, setCard] = useState(() => ({
    scope: sessionKey,
    draft: typeof window !== 'undefined' && sessionKey ? restoreQueuedDraft(sessionKey) : null,
  }));
  if (card.scope !== sessionKey) {
    setCard({ scope: sessionKey, draft: sessionKey ? restoreQueuedDraft(sessionKey) : null });
  }
  const queuedDraft = card.draft;
  const setQueuedDraft = useCallback((update: SetStateAction<QueuedDraft | null>) => {
    setCard((previous) => {
      if (previous.scope !== sessionKey) return previous;
      const draft = typeof update === 'function' ? update(previous.draft) : update;
      return previous.draft === draft ? previous : { scope: sessionKey, draft };
    });
  }, [sessionKey]);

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
      const origin = queuedSessionKey || draftScopeRef.current;
      const clearedFiles = origin
        ? durableDraft.attachments.filter((file) => chatDraftFiles.read(origin).includes(file))
        : [];
      consumeAttachments(clearedFiles);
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
          } else if (removedDraft) {
            writeDraftText(queuedSessionKey, withTypedSince(readDraftText(queuedSessionKey)));
          }
          // The setter is bound to the conversation that initiated queueing.
          if (clearedFiles.length) setAttachedFiles((current) => [...clearedFiles, ...current]);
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
      addMessage, consumeAttachments, recordSentMessage, resetCommandMenuState, setInput, setQueuedDraft, t,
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
  }, [queuedDraft, sessionKey, setQueuedDraft]);

  // Editing or deleting the card takes the message off the server's queue at
  // once, before the dispatcher's next poll can send it.
  const editQueuedDraft = useCallback(() => {
    if (!queuedDraft || sessionKeyRef.current !== sessionKey || composerGeneration.current !== draftGeneration()) return;
    if (sessionKey) clearQueuedMessage(sessionKey);
    setQueuedDraft(null);
    // Taking back the card must not replace the next message the user started.
    const restored = [queuedDraft.content, inputValueRef.current].filter(Boolean).join('\n\n');
    setInput(restored);
    inputValueRef.current = restored;
    const descriptors = queuedDraft.uploadedAttachments;
    const files = descriptors?.length
      ? chatDraftFiles.fromHistory(descriptors, queuedDraft.attachments)
      : queuedDraft.attachments;
    if (files.length) setAttachedFiles((pending) => [...files, ...pending]);
    textareaRef.current?.focus();
  }, [composerGeneration, inputValueRef, queuedDraft, sessionKey, sessionKeyRef, setAttachedFiles, setInput, setQueuedDraft, textareaRef]);

  const deleteQueuedDraft = useCallback(() => {
    if (sessionKeyRef.current !== sessionKey || composerGeneration.current !== draftGeneration()) return;
    if (sessionKey) clearQueuedMessage(sessionKey);
    setQueuedDraft(null);
  }, [composerGeneration, sessionKey, sessionKeyRef, setQueuedDraft]);

  return { queuedDraft, setQueuedDraft, queueMessage, editQueuedDraft, deleteQueuedDraft };
}
