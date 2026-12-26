import type { Response } from 'express';

/**
 * SSE Stream Writer - the HTTP response as one audience of a registered run.
 * Used by agent.routes.ts for requests that stream.
 */
export class SSEStreamWriter {
  private readonly res: Response;

  constructor(res: Response) {
    this.res = res;
  }

  /** What the gateway writer checks before forwarding: open until the response has ended. */
  get readyState(): number {
    return this.res.writableEnded ? 3 : 1;
  }

  send(data: unknown): void {
    if (this.res.writableEnded) {
      return;
    }

    this.res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  }

  end(): void {
    if (!this.res.writableEnded) {
      this.res.write('data: {"type":"done"}\n\n');
      this.res.end();
    }
  }
}

/**
 * Non-streaming response collector - the same audience role, kept in
 * memory until the run ends. Used by agent.routes.ts for requests that do not stream.
 */
export class ResponseCollector {
  private readonly messages: Array<Record<string, any>> = [];

  readonly readyState = 1;

  send(data: unknown): void {
    // The run's events arrive as JSON strings; the route's own as objects.
    // Stored as objects either way so the filters below read one shape.
    let record: unknown = data;
    if (typeof data === 'string') {
      try {
        record = JSON.parse(data);
      } catch {
        // Not JSON, keep as is
      }
    }
    if (record && typeof record === 'object') {
      this.messages.push(record as Record<string, any>);
    }
  }

  end(): void {
    // Do nothing - we'll collect all messages
  }

  getMessages(): Array<Record<string, any>> {
    return this.messages;
  }

  /**
   * The assistant's replies, as the normalized `text` events the run
   * produced.
   */
  getAssistantMessages(): Array<Record<string, any>> {
    return this.messages.filter((msg) => msg && msg.kind === 'text' && msg.role === 'assistant');
  }

  /**
   * The run's token usage, from the last context-window report the
   * runtime streamed (`status` / `token_budget`).
   */
  getTotalTokens(): {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    totalTokens: number;
  } {
    let budget: Record<string, number> | null = null;
    for (const msg of this.messages) {
      if (msg && msg.kind === 'status' && msg.text === 'token_budget' && msg.tokenBudget) {
        budget = msg.tokenBudget as Record<string, number>;
      }
    }
    const inputTokens = budget?.inputTokens ?? 0;
    const outputTokens = budget?.outputTokens ?? 0;
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens: budget?.cacheReadTokens ?? 0,
      cacheCreationTokens: budget?.cacheCreationTokens ?? 0,
      totalTokens: inputTokens + outputTokens
    };
  }
}
