import { Suspense, useState } from 'react';
import { GitCommit, ArrowRightLeft, Ellipsis, Pencil, Share2, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { GIT_NAVIGATION } from '@/shared/constants';
import { api } from '@/shared/api';
import { ActionMenu, LLMProviderLogo } from '@/shared/ui';
import { lazyPanel } from '@/shared/ui/lazyPanel';
import type { AppTab, LLMProvider, Project, ProjectSession } from '@/shared/types';
import { usePlugins } from '@/modules/plugins';
import { getSessionTitle } from '@/shared/utils';
import { useSessionTitleRename } from '@/modules/project-workspace/hooks/useSessionTitleRename';

const LazyProviderHandoffModal = lazyPanel(() =>
  import('@/modules/chat').then((m) => ({ default: m.ProviderHandoffModal })),
);
const LazyGuestShareModal = lazyPanel(() =>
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
 * the session in place, as a second way in beside the sidebar's rename. What
 * else can be done with the session sits in the menu behind the title.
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

  const generateTitle = async () => {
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
  };

  return (
    <div className={compact ? 'flex min-w-0 items-center gap-1.5' : 'flex min-w-28 items-center gap-2'}>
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
                {!compact && selectedSession.id && (
                  <ActionMenu
                    label={t('mainContent.sessionActions')}
                    icon={Ellipsis}
                    iconOnly
                    portal
                    align="left"
                    variant="ghost"
                    size="icon"
                    triggerClassName="h-6 w-6 shrink-0 rounded-md text-muted-foreground hover:text-foreground"
                    items={[
                      {
                        key: 'review-turns',
                        label: GIT_NAVIGATION[0].label,
                        icon: GitCommit,
                        onSelect: () => window.dispatchEvent(new Event(GIT_NAVIGATION[0].event)),
                      },
                      { key: 'rename', label: '重命名', badge: '双击标题', icon: Pencil, onSelect: startRenaming },
                      {
                        key: 'generate-title',
                        label: '自动生成标题',
                        description: '用轻量文本模型重新取名',
                        icon: Sparkles,
                        loading: generatingTitle,
                        onSelect: () => void generateTitle(),
                      },
                      {
                        key: 'handoff',
                        label: '切换引擎交接',
                        description: '带上当前上下文，换一个引擎继续',
                        icon: ArrowRightLeft,
                        showDividerBefore: true,
                        onSelect: () => setHandoffOpen(true),
                      },
                      {
                        key: 'share',
                        label: '分享访客链接',
                        description: '生成 24 小时内有效的临时围观链接',
                        icon: Share2,
                        onSelect: () => setShareOpen(true),
                      },
                    ]}
                  />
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
