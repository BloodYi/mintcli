import * as React from 'react';

import { useSeenInViewport } from '@/modules/chat/hooks/useSeenInViewport';
import { useAutoTranslateEnabled, useTextTranslation } from '@/modules/chat/hooks/useTextTranslation';
import { Reasoning, ReasoningContent, ReasoningTrigger } from '@/modules/chat/transcript/Reasoning';
import { TranslateToggleButton } from '@/modules/chat/transcript/TranslateToggleButton';

export const ToolGroupExpandedContext = React.createContext<boolean>(false);

type ThinkingTranslateBlockProps = {
  text: string;
  isStreaming?: boolean;
  defaultOpen?: boolean;
  isExporting?: boolean;
  className?: string;
  renderContent: (displayText: string, showingTranslation: boolean) => React.ReactNode;
};

/**
 * Wraps the Reasoning accordion with an always-available translate button
 * plus automatic translation when the global auto-translate toggle is on.
 *
 * Auto-translation runs for every CLI once the block has finished streaming
 * and has scrolled into view, whether or not it is expanded. Providers such
 * as Claude deliver thinking as finished blocks that never stream, so waiting
 * for a streaming→done transition or for the user to expand it missed them.
 */
export const ThinkingTranslateBlock = React.memo<ThinkingTranslateBlockProps>(
  ({ text, isStreaming = false, defaultOpen, isExporting = false, className, renderContent }) => {
    const autoTranslate = useAutoTranslateEnabled();
    const inExpandedToolGroup = React.useContext(ToolGroupExpandedContext);
    const headerRef = React.useRef<HTMLDivElement | null>(null);

    const [isOpen, setIsOpen] = React.useState<boolean>(() => defaultOpen ?? isStreaming);
    const seen = useSeenInViewport(headerRef, autoTranslate && !isExporting);

    // Declared before useTextTranslation so it runs before the auto-translate effect.
    const wasStreamingRef = React.useRef(isStreaming);
    const justFinishedStreamingRef = React.useRef(false);
    React.useEffect(() => {
      if (wasStreamingRef.current && !isStreaming) justFinishedStreamingRef.current = true;
      wasStreamingRef.current = isStreaming;
    }, [isStreaming]);

    const translation = useTextTranslation(text, {
      autoEnabled: autoTranslate,
      ready: !isStreaming && !isExporting && (seen || isOpen || inExpandedToolGroup),
      onAutoStart: () => {
        // A block that was open while it streamed stays open to show its translation.
        if ((justFinishedStreamingRef.current && defaultOpen !== false) || inExpandedToolGroup) setIsOpen(true);
        justFinishedStreamingRef.current = false;
      },
    });

    const { cleaned, showingTranslation, translated, translating, error } = translation;
    const displayText = showingTranslation && translated ? translated : text;
    const preventAutoClose = Boolean(
      translating || showingTranslation || (autoTranslate && translation.isAutoCandidate),
    );

    return (
      <Reasoning
        isStreaming={isStreaming}
        open={isExporting ? true : isOpen}
        onOpenChange={setIsOpen}
        defaultOpen={defaultOpen}
        disableAutoClose={preventAutoClose}
        className={className}
      >
        <div ref={headerRef} className="flex items-center justify-between gap-2">
          <ReasoningTrigger className="w-auto min-w-0 flex-1" />
          {!isExporting && cleaned && !isStreaming && (
            <TranslateToggleButton
              state={translation}
              subject="思考内容"
              onClick={() => {
                if (!isOpen) setIsOpen(true);
              }}
            />
          )}
        </div>
        {(isOpen || isExporting) && (
          <ReasoningContent>
            {error && (
              <p className="mb-2 text-xs text-red-500">{error}</p>
            )}
            {renderContent(displayText, showingTranslation)}
          </ReasoningContent>
        )}
      </Reasoning>
    );
  },
);
ThinkingTranslateBlock.displayName = 'ThinkingTranslateBlock';
