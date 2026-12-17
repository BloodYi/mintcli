import { useCallback, useState } from 'react';

import { api } from '@/shared/api';
import { extractApiErrorMessage, type ApiErrorPayload } from '@/shared/apiError';

export type SideChatEntry = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  createdAt: number;
};

type UseSideChatArgs = {
  sessionId: string | null;
  provider: string;
};

/**
 * Ephemeral side-chat state scoped to the active view. Closing/clearing leaves
 * the main conversation history completely untouched.
 */
export function useSideChat({ sessionId, provider }: UseSideChatArgs) {
  const [isOpen, setIsOpen] = useState(false);
  const [quotedText, setQuotedText] = useState<string>('');
  const [messages, setMessages] = useState<SideChatEntry[]>([]);
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sendSideMessage = useCallback(
    async (rawText: string, overrideQuote?: string) => {
      const content = rawText.trim();
      if (!content || isSending) return;

      const activeQuote = overrideQuote !== undefined ? overrideQuote : quotedText;
      const userEntry: SideChatEntry = {
        id: `side-u-${Date.now()}`,
        role: 'user',
        content,
        createdAt: Date.now(),
      };
      const priorHistory = messages.map((item) => ({ role: item.role, content: item.content }));

      setIsOpen(true);
      setMessages((prev) => [...prev, userEntry]);
      setIsSending(true);
      setError(null);

      try {
        const res = await api.textGeneration.sideChat({
          sessionId,
          provider,
          quotedText: activeQuote || undefined,
          history: priorHistory,
          message: content,
        });
        const payload = (await res.json().catch(() => null)) as (ApiErrorPayload & {
          reply?: string;
          model?: string;
        }) | null;
        if (!res.ok) {
          throw new Error(extractApiErrorMessage(payload, `HTTP ${res.status}`));
        }
        const reply = (payload?.reply ?? '').trim();
        if (!reply) {
          throw new Error('侧聊未返回内容');
        }
        setMessages((prev) => [
          ...prev,
          {
            id: `side-a-${Date.now()}`,
            role: 'assistant',
            content: reply,
            model: payload?.model,
            createdAt: Date.now(),
          },
        ]);
      } catch (err) {
        setError(err instanceof Error ? err.message : '侧聊请求失败');
      } finally {
        setIsSending(false);
      }
    },
    [isSending, messages, provider, quotedText, sessionId],
  );

  const openWithQuote = useCallback((quote: string) => {
    setQuotedText(quote.trim());
    setIsOpen(true);
    setError(null);
  }, []);

  const openWithPrompt = useCallback(
    (prompt: string) => {
      setIsOpen(true);
      if (prompt.trim()) {
        void sendSideMessage(prompt);
      }
    },
    [sendSideMessage],
  );

  const clearAndClose = useCallback(() => {
    setIsOpen(false);
    setMessages([]);
    setQuotedText('');
    setError(null);
  }, []);

  return {
    isOpen,
    setIsOpen,
    quotedText,
    setQuotedText,
    messages,
    isSending,
    error,
    sendSideMessage,
    openWithQuote,
    openWithPrompt,
    clearAndClose,
  };
}
