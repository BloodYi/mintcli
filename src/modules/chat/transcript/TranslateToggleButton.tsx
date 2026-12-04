import { Languages, Loader2 } from 'lucide-react';

import type { TextTranslationState } from '@/modules/chat/hooks/useTextTranslation';
import { cn } from '@/shared/utils';

type TranslateToggleButtonProps = {
  state: TextTranslationState;
  /** What is being translated, for the tooltip. */
  subject: '思考内容' | '回复内容';
  onClick?: () => void;
  className?: string;
};

function describeMeta(state: TextTranslationState): string | undefined {
  const meta = state.meta;
  if (!meta) return undefined;
  const model = meta.reportedModel || meta.model;
  if (meta.fallbackUsed) {
    return `原配置账号受限，已自动切换至 ${meta.accountId || '备用账号'}${model ? ` (${model})` : ''} 完成翻译${meta.fallbackReason ? ` · ${meta.fallbackReason}` : ''}`;
  }
  return model ? `翻译模型：${model}` : undefined;
}

/**
 * Used by ThinkingTranslateBlock and MessageComponent: the "已译" badge plus
 * the translate / original toggle for one block of text.
 */
export function TranslateToggleButton({ state, subject, onClick, className }: TranslateToggleButtonProps) {
  const { translated, showingTranslation, translating, error } = state;
  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    state.toggle();
    onClick?.();
  };

  const title = translating
    ? `正在使用配置的翻译模型翻译${subject}…`
    : translated !== null
      ? showingTranslation
        ? '切换回原文'
        : `查看翻译后的${subject}`
      : error
        ? `翻译失败：${error}（点击重试）`
        : `点击翻译这段${subject}`;

  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5', className)}>
      {showingTranslation && (
        <span
          title={describeMeta(state)}
          className={cn(
            'rounded px-1.5 py-0.5 text-[10px] font-medium',
            state.meta?.fallbackUsed
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
              : 'bg-violet-500/15 text-violet-600 dark:text-violet-400',
          )}
        >
          {state.meta?.fallbackUsed ? '容灾已译' : '已译'}
        </span>
      )}
      <button
        type="button"
        disabled={translating}
        onClick={handleClick}
        title={title}
        aria-label={title}
        className={cn(
          'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
          showingTranslation
            ? 'border-violet-500/40 bg-violet-500/10 text-violet-600 hover:bg-violet-500/20 dark:text-violet-400'
            : 'border-border/70 bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground',
          'disabled:cursor-wait disabled:opacity-60',
        )}
      >
        {translating ? (
          <>
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>翻译中</span>
          </>
        ) : (
          <>
            <Languages className="h-3 w-3" />
            <span>{translated !== null ? (showingTranslation ? '原文' : '译文') : error ? '重试' : '翻译'}</span>
          </>
        )}
      </button>
    </span>
  );
}
