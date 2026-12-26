import type { ChatRunEvent, NormalizedMessage } from '@/shared/types.js';

/**
 * How often the text of a reply that is being written goes out. About seven steps a
 * second read as writing; a CLI reports up to a hundred, and each one would be
 * a frame on the wire and a render in every open tab.
 */
const LIVE_TEXT_INTERVAL_MS = 150;

/** A row that is still being written. */
type OpenRow = {
  latest: NormalizedMessage;
  /** What the clients have of its text. */
  sent: string;
};

function isBeingWritten(message: NormalizedMessage): boolean {
  return message.isStreaming === true
    && typeof message.content === 'string'
    && (message.kind === 'thinking' || (message.kind === 'text' && message.role === 'assistant'));
}

/** How much of the text the clients have still stands. Providers add to it, and now and then rewrite the end. */
function keptLength(sent: string, content: string): number {
  if (content.startsWith(sent)) {
    return sent.length;
  }
  let kept = 0;
  while (kept < content.length && sent[kept] === content[kept]) {
    kept += 1;
  }
  return kept;
}

/**
 * Used by ChatSessionWriter, one per run, so that the replies of every provider
 * appear while they are written.
 *
 * A provider sends a growing row in full each time, with `isStreaming`. That is
 * the simplest thing to get right in a runtime, and the wrong thing to put on
 * the wire: a reply of ten thousand characters would be sent hundreds of times.
 * This passes on only what was added, at most every LIVE_TEXT_INTERVAL_MS, and
 * then the complete row once, when it comes without the flag.
 *
 * Everything else goes through at once and in order: text that is waiting is
 * sent before it.
 */
export class LiveTextStream {
  private readonly emit: (event: ChatRunEvent) => void;
  private readonly openRows = new Map<string, OpenRow>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSentAt = 0;
  private stopped = false;

  constructor(emit: (event: ChatRunEvent) => void) {
    this.emit = emit;
  }

  accept(message: NormalizedMessage): void {
    if (isBeingWritten(message)) {
      // A runtime that was stopped may still report its last few words, and
      // would never say that they are the last.
      if (this.stopped) {
        return;
      }
      const row = this.openRows.get(message.id);
      this.openRows.set(message.id, {
        latest: { ...message, timestamp: row?.latest.timestamp ?? message.timestamp },
        sent: row?.sent ?? '',
      });
      this.schedule();
      return;
    }

    // The complete row says all of it, so the rest of its text need not go out first.
    this.openRows.delete(message.replacesRowId ?? message.id);
    this.sendWaitingText();

    // A run may also fail after its `complete`, while it still works in the background.
    if (message.kind === 'complete' || message.kind === 'error') {
      this.settleOpenRows();
    }
    if (message.kind === 'complete') {
      this.stopped = message.aborted === true;
    }

    this.emit(message);
  }

  /** A run that ends before its reply does, stopped or crashed, has no complete row to offer: what is there is all there will be. */
  private settleOpenRows(): void {
    for (const { latest } of this.openRows.values()) {
      if (latest.content?.trim()) {
        this.emit({ ...latest, isStreaming: undefined, isCutOff: true });
      }
    }
    this.openRows.clear();
  }

  private schedule(): void {
    if (this.timer) {
      return;
    }
    const wait = this.lastSentAt + LIVE_TEXT_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      this.sendWaitingText();
      return;
    }
    this.timer = setTimeout(() => this.sendWaitingText(), wait);
    this.timer.unref?.();
  }

  private sendWaitingText(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const [rowId, row] of this.openRows) {
      const { latest } = row;
      const content = latest.content ?? '';
      if (content === row.sent || (!row.sent && !content.trim())) {
        continue;
      }
      const offset = keptLength(row.sent, content);
      row.sent = content;
      this.lastSentAt = Date.now();
      this.emit({
        kind: 'text_delta',
        sessionId: latest.sessionId,
        provider: latest.provider,
        timestamp: latest.timestamp,
        rowId,
        rowKind: latest.kind === 'thinking' ? 'thinking' : 'text',
        offset,
        content: content.slice(offset),
        ...(latest.model ? { model: latest.model } : {}),
        ...(typeof latest.parentToolUseId === 'string' ? { parentToolUseId: latest.parentToolUseId } : {}),
      });
    }
  }
}
