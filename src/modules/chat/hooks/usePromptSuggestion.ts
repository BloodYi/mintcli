import { useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { ChatMessage } from '@/shared/types';

/** The end of the last exchange in a transcript: what a follow-up is suggested from. */
function readLastExchange(messages: ChatMessage[]): { assistantText: string; userText: string } {
  const newestFirst = [...messages].reverse();
  const lastAssistant = newestFirst
    .find((message) => message.type === 'assistant' && typeof message.content === 'string' && message.content.trim().length > 12);
  const lastUser = newestFirst
    .find((message) => message.type === 'user' && typeof (message.displayText || message.content) === 'string');

  return {
    assistantText: String(lastAssistant?.content ?? '').slice(-2500),
    userText: String(lastUser?.displayText || lastUser?.content || '').slice(-600),
  };
}

/**
 * Generates a lightweight contextual follow-up prompt suggestion once an assistant
 * turn settles and the composer is empty. Users can press Tab or click the chip to accept.
 *
 * A suggestion may cost a model call, so it is asked for once per exchange: the
 * exchange is told by its text, not by the transcript around it, which keeps
 * changing while older messages load.
 */
export function usePromptSuggestion(params: {
  enabled: boolean;
  sessionId?: string | null;
  provider?: string;
  isProcessing: boolean;
  input: string;
  messages: ChatMessage[];
}) {
  const { enabled, sessionId, provider, isProcessing, input, messages } = params;
  // Suggestions by the exchange they belong to, so that one arriving late is not
  // shown for another reply. An empty one was accepted or dismissed.
  const [suggestions, setSuggestions] = useState<Record<string, string>>({});
  const requestedKeysRef = useRef(new Set<string>());

  const { assistantText, userText } = useMemo(() => readLastExchange(messages), [messages]);
  const key = assistantText ? JSON.stringify([sessionId || 'new', userText, assistantText]) : '';
  const isWaiting = enabled && !isProcessing && !input.trim() && Boolean(key);

  useEffect(() => {
    if (!isWaiting || requestedKeysRef.current.has(key)) {
      return;
    }

    const timer = window.setTimeout(async () => {
      requestedKeysRef.current.add(key);
      try {
        const res = await api.textGeneration.suggestFollowup({
          sessionId,
          provider,
          lastAssistantText: assistantText,
          lastUserText: userText || undefined,
        });
        if (!res.ok) return;
        const { suggestion } = (await res.json()) as { suggestion?: string };
        if (typeof suggestion === 'string' && suggestion.trim()) {
          setSuggestions((current) => ({ ...current, [key]: suggestion.trim() }));
        }
      } catch {
        // Non-critical suggestion.
      }
    }, 650);

    return () => window.clearTimeout(timer);
  }, [assistantText, isWaiting, key, provider, sessionId, userText]);

  const suggestion = isWaiting ? suggestions[key] ?? '' : '';
  const dismiss = () => setSuggestions((current) => ({ ...current, [key]: '' }));

  return {
    suggestion,
    dismiss,
    consume: () => {
      dismiss();
      return suggestion;
    },
  };
}
