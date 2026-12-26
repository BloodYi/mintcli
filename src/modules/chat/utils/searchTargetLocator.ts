import type { ChatMessage } from '@/shared/types';

/**
 * Locates the message a sidebar search result points at, against the loaded
 * transcript rather than the rendered DOM.
 *
 * The jump used to render the entire transcript and then scan `.chat-message`
 * textContent for the snippet, retrying fifteen times before giving up
 * silently. Resolving the index from the data first means the caller can size
 * the render window so the target is guaranteed to be on screen, and a miss is
 * knowable instead of being papered over by the nearest-timestamp fallback.
 */

/** Shorter fragments match too many messages to identify one. */
const MIN_SNIPPET_LENGTH = 10;

/** The sidebar sends an elided fragment; only the leading part is reliable. */
const MAX_SNIPPET_LENGTH = 80;

export type SearchTarget = {
  snippet?: string;
  timestamp?: string;
};

/** Every field of a message that ends up as rendered text. */
function getSearchableText(message: ChatMessage): string {
  const parts = [message.displayText, message.content];

  if (typeof message.toolInput === 'string') {
    parts.push(message.toolInput);
  }
  const toolResultContent = message.toolResult?.content;
  if (typeof toolResultContent === 'string') {
    parts.push(toolResultContent);
  }

  return parts.filter(Boolean).join('\n').toLowerCase();
}

function normalizeSearchSnippet(snippet: string): string {
  return snippet
    .replace(/^\.{3}/, '')
    .replace(/\.{3}$/, '')
    .trim()
    .slice(0, MAX_SNIPPET_LENGTH)
    .toLowerCase()
    .trim();
}

/** A partial page can only prove a hit with an exact time and matching text. */
export function findExactSearchTargetIndex(messages: ChatMessage[], target: SearchTarget): number {
  const time = Date.parse(target.timestamp ?? '');
  const phrase = normalizeSearchSnippet(target.snippet ?? '');
  if (!Number.isFinite(time) || !phrase) return -1;
  return messages.findIndex(message =>
    new Date(message.timestamp).getTime() === time && getSearchableText(message).includes(phrase),
  );
}

/**
 * Returns the index of the best match, or -1 when the target is not in the
 * loaded transcript. The snippet is authoritative; the timestamp only breaks a
 * tie when no snippet matched, mirroring what the previous DOM scan did.
 */
export function findSearchTargetIndex(
  messages: ChatMessage[],
  target: SearchTarget,
): number {
  if (target.snippet) {
    const phrase = normalizeSearchSnippet(target.snippet);
    if (phrase.length >= MIN_SNIPPET_LENGTH) {
      const matchIndex = messages.findIndex((message) =>
        getSearchableText(message).includes(phrase),
      );
      if (matchIndex >= 0) {
        return matchIndex;
      }
    }
  }

  if (target.timestamp) {
    const targetTime = new Date(target.timestamp).getTime();
    if (Number.isFinite(targetTime)) {
      let closestIndex = -1;
      let closestDistance = Infinity;

      for (const [index, message] of messages.entries()) {
        const messageTime = new Date(message.timestamp).getTime();
        if (!Number.isFinite(messageTime)) {
          continue;
        }

        const distance = Math.abs(messageTime - targetTime);
        if (distance < closestDistance) {
          closestDistance = distance;
          closestIndex = index;
        }
      }

      return closestIndex;
    }
  }

  return -1;
}

/**
 * How many trailing messages must be rendered for `targetIndex` to be on screen.
 *
 * `visibleMessages` is a tail slice, so covering an old hit means rendering
 * everything after it. Exported for the caller and pinned by tests because an
 * off-by-one here scrolls to the wrong row or to nothing at all.
 */
export function resolveSearchWindowSize(
  messageCount: number,
  targetIndex: number,
  trailingContext: number,
): number {
  return messageCount - targetIndex + trailingContext;
}

/**
 * Finds the rendered row for a resolved search target.
 *
 * Only an exact timestamp match counts while retries remain: the widened window
 * may not be committed yet, and accepting the nearest row then would scroll to
 * an arbitrary message and flash the highlight on it — the silent wrong answer
 * this rewrite exists to remove. `allowNearest` is used on the final attempt
 * because a hit on the second or later call of a collapsed tool group has no row
 * of its own; groupConsecutiveTools stamps the group with the run's FIRST
 * timestamp, so the group row is the nearest, not an exact, match.
 *
 * Used by useSearchTargetJump and by useChatSessionState's revealMessage.
 */
export function findRenderedMessageElement(
  container: HTMLElement,
  timestamp: unknown,
  allowNearest: boolean,
): HTMLElement | null {
  const targetTimestamp = String(timestamp);
  const targetTime = new Date(targetTimestamp).getTime();
  const candidates = container.querySelectorAll<HTMLElement>('[data-message-timestamp]');

  let nearest: HTMLElement | null = null;
  let nearestDistance = Infinity;

  for (const candidate of candidates) {
    const candidateTimestamp = candidate.getAttribute('data-message-timestamp');
    if (!candidateTimestamp) {
      continue;
    }
    if (candidateTimestamp === targetTimestamp) {
      return candidate;
    }

    if (!allowNearest) {
      continue;
    }

    const candidateTime = new Date(candidateTimestamp).getTime();
    if (!Number.isFinite(candidateTime) || !Number.isFinite(targetTime)) {
      continue;
    }

    const distance = Math.abs(candidateTime - targetTime);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = candidate;
    }
  }

  return nearest;
}
