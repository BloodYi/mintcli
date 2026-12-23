import { lazy, Suspense, useState } from 'react';
import { ArrowRightLeft, Loader2, Share2, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { LLMProviderLogo } from '@/shared/ui';
import type { AppTab, LLMProvider, Project, ProjectSession } from '@/shared/types';
import { usePlugins } from '@/modules/plugins';
import { getSessionTitle } from '@/shared/utils';
import { useSessionTitleRename } from '@/modules/project-workspace/hooks/useSessionTitleRename';

const LazyProviderHandoffModal = lazy(() =>
  import('@/modules/chat').then((m) => ({ default: m.ProviderHandoffModal })),
);
const LazyGuestShareModal = lazy(() =>
  import('@/modules/chat').then((m) => ({ default: m.GuestShareModal })),
);

type WorkspaceTitleProps = {
  activeTab: AppTab;
  selectedProject: Project;
  selectedSession: ProjectSession | null;
  shouldShowTasksTab: boolean;
  /** Single-line compact mode used by the floating mobile header pill. */
  compact?: boolean;
  /** Persists a new title for a session; resolves false when the backend refuses it. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

function getTabTitle(activeTab: AppTab, shouldShowTasksTab: boolean, t: (key: string) => string, pluginDisplayName?: string) {
  if (activeTab.startsWith('plugin:') && pluginDisplayName) {
    return pluginDisplayName;
  }

  if (activeTab === 'files') {
    return t('mainContent.projectFiles');
  }

  if (activeTab === 'git') {
    return t('tabs.git');
  }

  if (activeTab === 'tasks' && shouldShowTasksTab) {
    return 'TaskMaster';
  }

  if (activeTab === 'browser') {
    return t('tabs.browser');
  }

  return t('misc.projectFallback');
}

/**
 * Rendered by WorkspaceHeader to label the workspace with the active session or
 * tab name. On the chat tab the session title can be double-clicked to rename
 * the session in place, as a second way in beside the sidebar's rename.
 */
export default function WorkspaceTitle({
  activeTab,
  selectedProject,
  selectedSession,
  shouldShowTasksTab,
  compact = false,
  onRenameSession,
}: WorkspaceTitleProps) {
  const { t } = useTranslation();
  const { plugins } = usePlugins();
  const [generatingTitle, setGeneratingTitle] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);

  const pluginDisplayName = activeTab.startsWith('plugin:')
    ? plugins.find((p) => p.name === activeTab.replace('plugin:', ''))?.displayName
    : undefined;

  const showSessionIcon = activeTab === 'chat' && Boolean(selectedSession);
  const showChatNewSession = activeTab === 'chat' && !selectedSession;
  const sessionTitle = selectedSession ? getSessionTitle(selectedSession) : '';

  const {
    isEditing: isRenaming,
    draft: renameDraft,
    isSaving: isSavingRename,
    inputRef: renameInputRef,
    startEditing: startRenaming,
    updateDraft: updateRenameDraft,
    cancelEditing: cancelRenaming,
    handleInputKeyDown: handleRenameKeyDown,
  } = useSessionTitleRename({
    sessionId: selectedSession?.id ?? null,
    currentTitle: sessionTitle,
    onRenameSession,
  });

  return (
    <div className={compact ? 'flex min-w-0 items-center gap-1.5' : 'scrollbar-hide flex min-w-28 flex-1 items-center gap-2 overflow-x-auto'}>
      {showSessionIcon && (
        <div className={compact ? 'flex h-4 w-4 flex-shrink-0 items-center justify-center' : 'flex h-5 w-5 flex-shrink-0 items-center justify-center'}>
          <LLMProviderLogo provider={selectedSession?.__provider} className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
        </div>
      )}

      <div className="min-w-0 flex-1">
        {activeTab === 'chat' && selectedSession ? (
          <div className="min-w-0">
            {isRenaming ? (
              <input
                ref={renameInputRef}
                type="text"
                value={renameDraft}
                onChange={(event) => updateRenameDraft(event.target.value)}
                onKeyDown={handleRenameKeyDown}
                // Clicking anywhere else cancels, as the sidebar's rename does.
                onBlur={cancelRenaming}
                readOnly={isSavingRename}
                aria-busy={isSavingRename}
                aria-label={t('mainContent.renameSessionLabel')}
                // Blur cancels, so a touch keyboard needs a key that commits.
                enterKeyHint="done"
                className="w-full max-w-md rounded border border-border bg-background px-1.5 py-0.5 text-sm font-semibold leading-tight text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
              />
            ) : (
              <div className="flex min-w-0 items-center gap-1">
                <h2
                  title={t('mainContent.renameSessionHint', { title: sessionTitle })}
                  onDoubleClick={startRenaming}
                  className={compact
                    ? 'cursor-text truncate text-[13px] font-semibold leading-tight text-foreground'
                    : 'cursor-text truncate text-sm font-semibold leading-tight text-foreground'}
                >
                  {sessionTitle}
                </h2>
                {!compact && selectedSession?.id && (
                  <button
                    type="button"
                    disabled={generatingTitle}
                    onClick={async () => {
                      if (!selectedSession?.id || generatingTitle) return;
                      setGeneratingTitle(true);
                      try {
                        const res = await api.textGeneration.generateSessionTitle({
                          sessionId: selectedSession.id,
                          apply: true,
                        });
                        if (res.ok) {
                          const data = (await res.json()) as { title?: string };
                          if (data.title) {
                            await onRenameSession(selectedSession.id, data.title);
                          }
                        }
                      } catch {
                        // Silently ignore when lightweight text model is not configured.
                      } finally {
                        setGeneratingTitle(false);
                      }
                    }}
                    title="使用轻量文本模型自动重生成会话标题"
                    aria-label="自动生成会话标题"
                    className="shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-muted hover:text-primary disabled:opacity-40"
                  >
                    {generatingTitle ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                  </button>
                )}
                {!compact && selectedSession?.id && (
                  <button
                    type="button"
                    onClick={() => setHandoffOpen(true)}
                    title="会中切换引擎交接（Portable Context Handoff）"
                    aria-label="切换引擎交接"
                    className="shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-muted hover:text-primary"
                  >
                    <ArrowRightLeft className="h-3 w-3" />
                  </button>
                )}
                {!compact && selectedSession?.id && (
                  <button
                    type="button"
                    onClick={() => setShareOpen(true)}
                    title="生成 24h 访客临时围观链接（Guest Link）"
                    aria-label="分享访客链接"
                    className="shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-muted hover:text-primary"
                  >
                    <Share2 className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}
            {selectedSession?.id && handoffOpen && (
              <Suspense fallback={null}>
                <LazyProviderHandoffModal
                  isOpen={handoffOpen}
                  sourceSessionId={selectedSession.id}
                  sourceProvider={(selectedSession.__provider || 'claude') as LLMProvider}
                  onClose={() => setHandoffOpen(false)}
                  onHandoffComplete={(targetSessionId) => {
                    window.location.assign(`/session/${encodeURIComponent(targetSessionId)}`);
                  }}
                />
              </Suspense>
            )}
            {selectedSession?.id && shareOpen && (
              <Suspense fallback={null}>
                <LazyGuestShareModal
                  isOpen={shareOpen}
                  sessionId={selectedSession.id}
                  onClose={() => setShareOpen(false)}
                />
              </Suspense>
            )}
            {!compact && (
              <div className="truncate text-[11px] leading-tight text-muted-foreground">{selectedProject.displayName}</div>
            )}
          </div>
        ) : showChatNewSession ? (
          <div className="min-w-0">
            <h2 className={compact
              ? 'truncate text-[13px] font-semibold leading-tight text-foreground'
              : 'truncate text-base font-semibold leading-tight text-foreground'}>
              {t('mainContent.newSession')}
            </h2>
            {!compact && (
              <div className="truncate text-xs leading-tight text-muted-foreground">{selectedProject.displayName}</div>
            )}
          </div>
        ) : (
          <div className="min-w-0">
            <h2 className={compact
              ? 'truncate text-[13px] font-semibold leading-tight text-foreground'
              : 'truncate text-sm font-semibold leading-tight text-foreground'}>
              {getTabTitle(activeTab, shouldShowTasksTab, t, pluginDisplayName)}
            </h2>
            {!compact && (
              <div className="truncate text-[11px] leading-tight text-muted-foreground">{selectedProject.displayName}</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
