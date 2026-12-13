import { useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { ChatMessage } from '@/shared/types';

/**
 * Generates a lightweight contextual follow-up prompt suggestion once an assistant
 * turn settles and the composer is empty. Users can press Tab or click the chip to accept.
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
  const [suggestionState, setSuggestionState] = useState<{ key: string; text: string }>({ key: '', text: '' });
  const [dismissedKey, setDismissedKey] = useState('');
  const lastFetchedKeyRef = useRef('');

  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.type === 'assistant' && typeof m.content === 'string' && m.content.trim().length > 12);
  const lastUser = [...messages]
    .reverse()
    .find((m) => m.type === 'user' && typeof (m.displayText || m.content) === 'string');

  const key = lastAssistant
    ? `${sessionId || 'new'}:${messages.length}:${String(lastAssistant.content).slice(-40)}`
    : '';

  useEffect(() => {
    if (!enabled || isProcessing || !key || !lastAssistant?.content || input.trim().length > 0) {
      return;
    }
    if (key === dismissedKey || key === lastFetchedKeyRef.current) {
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (cancelled) return;
      lastFetchedKeyRef.current = key;
      try {
        const res = await api.textGeneration.suggestFollowup({
          sessionId,
          provider,
          lastAssistantText: String(lastAssistant.content).slice(-2500),
          lastUserText: lastUser ? String(lastUser.displayText || lastUser.content || '').slice(-600) : undefined,
        });
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as { suggestion?: string };
        if (!cancelled && typeof json.suggestion === 'string' && json.suggestion.trim()) {
          setSuggestionState({ key, text: json.suggestion.trim() });
        }
      } catch {
        // Non-critical suggestion.
      }
    }, 650);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [dismissedKey, enabled, input, isProcessing, key, lastAssistant?.content, lastUser, provider, sessionId]);

  const activeSuggestion =
    enabled && !isProcessing && !input.trim() && key && key !== dismissedKey && suggestionState.key === key
      ? suggestionState.text
      : '';

  return {
    suggestion: activeSuggestion,
    dismiss: () => {
      setDismissedKey(key);
      setSuggestionState({ key: '', text: '' });
    },
    consume: () => {
      const value = activeSuggestion;
      setDismissedKey(key);
      setSuggestionState({ key: '', text: '' });
      return value;
    },
  };
}
