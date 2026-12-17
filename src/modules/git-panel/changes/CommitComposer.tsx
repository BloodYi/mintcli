import { Check, ChevronDown, GitCommit, Loader2, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { extractApiErrorMessage, type ApiErrorPayload } from '@/shared/apiError';
import type { ConfirmationRequest } from '@/shared/types';

// Persists commit messages across unmount/remount, keyed by project path
const commitMessageCache = new Map<string, string>();

type CommitComposerProps = {
  isMobile: boolean;
  projectId?: string;
  projectPath: string;
  selectedFileCount: number;
  selectedFilePaths?: string[];
  isHidden: boolean;
  onCommit: (message: string) => Promise<boolean>;
  onRequestConfirmation: (request: ConfirmationRequest) => void;
};

/** Rendered by ChangesView to compose a commit message and commit the selected files. */
export default function CommitComposer({
  isMobile,
  projectId,
  projectPath,
  selectedFileCount,
  selectedFilePaths = [],
  isHidden,
  onCommit,
  onRequestConfirmation,
}: CommitComposerProps) {
  const { t } = useTranslation();
  const [commitMessage, setCommitMessageRaw] = useState(() => commitMessageCache.get(projectPath) ?? '');

  const setCommitMessage = (msg: string) => {
    setCommitMessageRaw(msg);
    if (msg) {
      commitMessageCache.set(projectPath, msg);
    } else {
      commitMessageCache.delete(projectPath);
    }
  };

  const [isCommitting, setIsCommitting] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [isCollapsed, setIsCollapsed] = useState(isMobile);

  const handleGenerateMessage = async () => {
    if (!projectId || selectedFilePaths.length === 0 || isGenerating) return;
    setIsGenerating(true);
    setGenerateError(null);
    try {
      const response = await api.git.generateCommitMessage(projectId, selectedFilePaths, 'claude');
      const payload = (await response.json().catch(() => null)) as (ApiErrorPayload & { message?: string }) | null;
      if (!response.ok || !payload?.message) {
        throw new Error(extractApiErrorMessage(payload, `HTTP ${response.status}`));
      }
      setCommitMessage(payload.message);
    } catch (error) {
      setGenerateError(error instanceof Error ? error.message : '生成失败');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCommit = async (message = commitMessage) => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage || selectedFileCount === 0 || isCommitting) {
      return false;
    }

    setIsCommitting(true);
    try {
      const success = await onCommit(trimmedMessage);
      if (success) {
        setCommitMessage('');
      }
      return success;
    } finally {
      setIsCommitting(false);
    }
  };

  const requestCommitConfirmation = () => {
    const trimmedMessage = commitMessage.trim();
    if (!trimmedMessage || selectedFileCount === 0 || isCommitting) {
      return;
    }

    onRequestConfirmation({
      type: 'commit',
      message: t('git:composer.confirmCommit', { count: selectedFileCount, message: trimmedMessage }),
      onConfirm: async () => {
        await handleCommit(trimmedMessage);
      },
    });
  };

  return (
    <div
      className={`transition-all duration-300 ease-in-out ${
        isHidden ? 'max-h-0 -translate-y-2 overflow-hidden opacity-0' : 'max-h-96 translate-y-0 opacity-100'
      }`}
    >
      {isMobile && isCollapsed ? (
        <div className="border-b border-border/60 px-4 py-2">
          <button
            onClick={() => setIsCollapsed(false)}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground transition-colors hover:bg-primary/90"
          >
            <GitCommit className="h-4 w-4" />
            <span>{t('git:composer.commitFiles', { count: selectedFileCount })}</span>
            <ChevronDown className="h-3 w-3" />
          </button>
        </div>
      ) : (
        <div className="border-b border-border/60 px-4 py-3">
          {isMobile && (
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-medium text-foreground">{t('git:composer.title')}</span>
              <button
                onClick={() => setIsCollapsed(true)}
                className="rounded-lg p-1 transition-colors hover:bg-accent"
              >
                <ChevronDown className="h-4 w-4 rotate-180" />
              </button>
            </div>
          )}

          <textarea
            value={commitMessage}
            onChange={(event) => setCommitMessage(event.target.value)}
            placeholder={t('git:composer.placeholder')}
            className="w-full resize-none rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary/30 focus:outline-none focus:ring-2 focus:ring-primary/20"
            rows={3}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void handleCommit();
              }
            }}
          />

          <div className="mt-2 flex items-center justify-between gap-2">
            <span className="text-sm text-muted-foreground">
              {t('git:composer.filesSelected', { count: selectedFileCount })}
            </span>
            <div className="flex items-center gap-1.5">
              {projectId && (
                <button
                  type="button"
                  onClick={() => void handleGenerateMessage()}
                  disabled={selectedFilePaths.length === 0 || isGenerating || isCommitting}
                  title="AI 生成提交信息（优先使用已配置的轻量文本模型）"
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isGenerating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5 text-primary" />}
                  <span>{isGenerating ? '生成中…' : 'AI 生成'}</span>
                </button>
              )}
              <button
                onClick={requestCommitConfirmation}
                disabled={!commitMessage.trim() || selectedFileCount === 0 || isCommitting}
                className="flex items-center space-x-1 rounded-lg bg-primary px-3 py-1.5 text-sm text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Check className="h-3 w-3" />
                <span>{isCommitting ? t('git:composer.committing') : t('git:composer.commit')}</span>
              </button>
            </div>
          </div>
          {generateError && (
            <p className="mt-1.5 text-xs text-destructive">{generateError}</p>
          )}
        </div>
      )}
    </div>
  );
}
