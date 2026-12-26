import { readAssistantModel } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

/** The part of an answer the model is writing at the moment. An answer is written one part at a time. */
type UnfinishedPart = {
  rowId: string;
  kind: 'text' | 'thinking';
  content: string;
};

/**
 * Used by the Claude runtime, one per run, to show an answer while the model
 * writes it.
 *
 * With `includePartialMessages` the CLI reports each part of an answer twice:
 * in pieces as the API sends them, and once complete, as before. Only the
 * complete one is in the transcript and has the `uuid` the row is known by
 * from then on, so the pieces are shown under an id of their own and
 * `complete` says which row they became.
 *
 * Only the main conversation is followed: of a subagent the CLI reports
 * nothing but complete messages.
 */
export class ClaudeLiveText {
  private messageId = '';
  private model: string | undefined;
  private part: UnfinishedPart | null = null;

  /** Reads one `stream_event`. Returns the row to send for it, if it changes what is shown. */
  read(message: AnyRecord): NormalizedMessage | null {
    const event = message.event;
    if (message.parent_tool_use_id || !event) {
      return null;
    }

    if (event.type === 'content_block_delta') {
      const piece = event.delta?.text ?? event.delta?.thinking;
      if (!this.part || typeof piece !== 'string') {
        return null;
      }
      this.part.content += piece;
      return this.row(this.part);
    }

    // The CLI completes each part before it goes on. One that is left over was
    // broken off with the connection: the CLI asks again, and the answer starts
    // from the beginning.
    const leftOver = this.part;
    if (event.type === 'content_block_start') {
      const block = event.content_block ?? {};
      this.part = block.type === 'text' || block.type === 'thinking'
        ? { rowId: `live_${this.messageId}_${event.index}`, kind: block.type, content: '' }
        : null;
    } else if (event.type === 'message_start' || event.type === 'message_stop') {
      this.part = null;
      this.messageId = event.message?.id ?? '';
      this.model = readAssistantModel(event.message?.model);
    } else {
      return null;
    }
    return leftOver?.content ? this.row({ ...leftOver, content: '' }) : null;
  }

  /** Marks the row of a complete message that takes the place of what was shown while it was written. */
  complete(message: AnyRecord, rows: NormalizedMessage[]): void {
    const { part } = this;
    if (!part || message.type !== 'assistant' || message.parent_tool_use_id || message.message?.id !== this.messageId) {
      return;
    }
    const row = rows.find((candidate) => candidate.kind === part.kind);
    if (row) {
      row.replacesRowId = part.rowId;
      this.part = null;
    }
  }

  private row({ rowId, kind, content }: UnfinishedPart): NormalizedMessage {
    return createNormalizedMessage({
      id: rowId,
      kind,
      content,
      isStreaming: true,
      provider: 'claude',
      ...(kind === 'text' ? { role: 'assistant', model: this.model } : {}),
    });
  }
}
