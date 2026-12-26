import type { ChatMessage } from '@/shared/types';

const toMessageKeyPart = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }

  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized : null;
};

/** The id a row was first shown under, by the id it has now. */
const firstShownIds = new Map<string, string>();

/**
 * Called by the session store when a finished row takes the place of the one
 * that was being written. A row whose key changes is built anew: the text looks
 * the same, but it flickers, a selection in it is lost, and a thinking block
 * closes under the reader.
 */
export const keepMessageKey = (id: string, replacedId: string): void => {
  firstShownIds.set(id, firstShownIds.get(replacedId) ?? replacedId);
};

export const getIntrinsicMessageKey = (message: ChatMessage): string | null => {
  const candidates = [
    message.id,
    message.messageId,
    message.modelSourceId && (firstShownIds.get(message.modelSourceId) ?? message.modelSourceId),
    message.toolId,
    message.toolCallId,
    message.blobId,
    message.rowid,
    message.sequence,
  ];

  for (const candidate of candidates) {
    const keyPart = toMessageKeyPart(candidate);
    if (keyPart) {
      return `message-${message.type}-${keyPart}`;
    }
  }

  const timestamp = new Date(message.timestamp).getTime();
  if (!Number.isFinite(timestamp)) {
    return null;
  }

  const contentPreview = typeof message.content === 'string' ? message.content.slice(0, 48) : '';
  const toolName = typeof message.toolName === 'string' ? message.toolName : '';
  return `message-${message.type}-${timestamp}-${toolName}-${contentPreview}`;
};
