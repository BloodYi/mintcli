import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage, generateMessageId } from '@/shared/utils.js';

/**
 * Used by the Cursor runtime, one per process, to turn the CLI's `assistant`
 * events into rows.
 *
 * Without `--stream-partial-output` each of them is a complete paragraph. With
 * it they are pieces, and everything since the last repeat comes once more in
 * full: before a tool call, before a question or a retry, and at the end. A
 * repeat has a `model_call_id` or no `timestamp_ms`, except before a question
 * or a retry. There, only the event after it tells it from a model that says
 * the same thing twice.
 */
export class CursorLiveText {
  private readonly inPieces: boolean;
  private rowId = '';
  private written = '';
  private mayBeRepeat = false;

  constructor(inPieces: boolean) {
    this.inPieces = inPieces;
  }

  /** The rows to send for one event of the CLI. */
  read(event: AnyRecord): NormalizedMessage[] {
    const rows: NormalizedMessage[] = [];
    if (this.mayBeRepeat) {
      this.mayBeRepeat = false;
      const isRepeat = event.type === 'interaction_query' || event.type === 'retry';
      rows.push(isRepeat ? this.complete(this.written) : this.add(this.written));
    }

    const text = event.type === 'assistant' ? event.message?.content?.[0]?.text : undefined;
    if (typeof text !== 'string' || !text) {
      return rows;
    }

    if (!this.inPieces || event.model_call_id || event.timestamp_ms === undefined) {
      rows.push(this.complete(text));
    } else if (text === this.written) {
      this.mayBeRepeat = true;
    } else {
      rows.push(this.add(text));
    }
    return rows;
  }

  private add(piece: string): NormalizedMessage {
    this.written += piece;
    return this.row(this.written, { isStreaming: true });
  }

  private complete(text: string): NormalizedMessage {
    const row = this.row(text);
    this.rowId = '';
    this.written = '';
    return row;
  }

  private row(content: string, state: { isStreaming?: true } = {}): NormalizedMessage {
    this.rowId ||= generateMessageId('cursor');
    return createNormalizedMessage({ id: this.rowId, kind: 'text', role: 'assistant', content, provider: 'cursor', ...state });
  }
}
