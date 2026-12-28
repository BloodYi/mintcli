import { useCallback, useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { useGitPanelController } from '@/modules/git-panel/hooks/useGitPanelController';
import { useRevertLocalCommit } from '@/modules/git-panel/hooks/useRevertLocalCommit';
import type { ConfirmationRequest, FileOpenHandler, GitPanelView, Project, ProjectSession } from '@/shared/types';
import { getChangedFileCount } from '@/modules/git-panel/utils/gitPanelUtils';
import ChangesView from '@/modules/git-panel/changes/ChangesView';
import TurnDiffsView from '@/modules/git-panel/turns/TurnDiffsView';
import PrWatchAndGuideView from '@/modules/git-panel/prs/PrWatchAndGuideView';
import CreatePrModal from '@/modules/git-panel/prs/CreatePrModal';
import GitHubIssuesView from '@/modules/git-panel/issues/GitHubIssuesView';
import CompareView from '@/modules/git-panel/compare/CompareView';
import HistoryView from '@/modules/git-panel/history/HistoryView';
import BranchesView from '@/modules/git-panel/branches/BranchesView';
import WorktreesView from '@/modules/git-panel/worktrees/WorktreesView';
import GitPanelHeader from '@/modules/git-panel/GitPanelHeader';
import GitRepositoryErrorState from '@/modules/git-panel/GitRepositoryErrorState';
import GitViewTabs from '@/modules/git-panel/GitViewTabs';
import ConfirmActionModal from '@/modules/git-panel/modals/ConfirmActionModal';

type GitPanelProps = {
  view?: GitPanelView;
  onViewChange?: (view: GitPanelView) => void;
  selectedProject: Project | null;
  selectedSession?: ProjectSession | null;
  isMobile?: boolean;
  onFileOpen?: FileOpenHandler;
  /** Switches the app to another project — used by the Worktrees view to jump into a worktree. */
  onProjectSelect?: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects are created/archived. */
  onProjectsRefresh?: () => void;
};

/** Exported through the git-panel barrel; the project-workspace module renders it as the source-control sidebar tab. */
export default function GitPanel({
  view,
  onViewChange,
  selectedProject,
  selectedSession = null,
  isMobile = false,
  onFileOpen,
  onProjectSelect,
  onProjectsRefresh,
}: GitPanelProps) {
  const { t } = useTranslation();
  // Standalone hosts can still manage navigation locally.
  const [localView, setLocalView] = useState<GitPanelView>('changes');
  const activeView = view ?? localView;
  const setActiveView = onViewChange ?? setLocalView;
  const [wrapText, setWrapText] = useState(true);
  const [hasExpandedFiles, setHasExpandedFiles] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmationRequest | null>(null);
  const [showCreatePrModal, setShowCreatePrModal] = useState(false);
  const [checkoutGuard, setCheckoutGuard] = useState<{
    busy: boolean;
    activeSessions: Array<{ sessionId: string; title: string; provider: string }>;
  } | null>(null);

  useEffect(() => {
    const projectId = selectedProject?.projectId;
    if (!projectId) {
      setCheckoutGuard(null);
      return;
    }
    let cancelled = false;
    const check = async () => {
      try {
        const res = await api.git.checkoutGuard(projectId);
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as {
          busy?: boolean;
          activeSessions?: Array<{ sessionId: string; title: string; provider: string }>;
        };
        if (!cancelled) {
          setCheckoutGuard({ busy: Boolean(json.busy), activeSessions: json.activeSessions ?? [] });
        }
      } catch {
        // Non-critical guard check.
      }
    };
    void check();
    const timer = window.setInterval(() => {
      if (!document.hidden) void check();
    }, 10_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [selectedProject?.projectId]);

  const {
    gitStatus,
    gitDiff,
    isLoading,
    isLoadingCommits,
    currentBranch,
    branches,
    localBranches,
    remoteBranches,
    remoteRefs,
    recentCommits,
    commitDiffs,
    remoteStatus,
    isCreatingBranch,
    isFetching,
    isPulling,
    isPushing,
    isPublishing,
    isCreatingInitialCommit,
    isInitializingRepository,
    operationError,
    clearOperationError,
    refreshAll,
    switchBranch,
    createBranch,
    deleteBranch,
    handleFetch,
    handlePull,
    handlePush,
    handlePublish,
    discardChanges,
    deleteUntrackedFile,
    stageFiles,
    unstageFiles,
    fetchCommitDiff,
    commitChanges,
    createInitialCommit,
    initRepository,
    openFile,
  } = useGitPanelController({
    selectedProject,
    activeView,
    onFileOpen,
  });

  const { isRevertingLocalCommit, revertLatestLocalCommit } = useRevertLocalCommit({
    // `projectId` (DB primary key) is forwarded to the revert API which uses it
    // as the `project` body param.
    projectId: selectedProject?.projectId ?? null,
    onSuccess: refreshAll,
  });

  const executeConfirmedAction = useCallback(async (useAlternateConfirmation = false) => {
    if (!confirmAction) return;
    const actionToExecute = confirmAction;
    setConfirmAction(null);
    try {
      const confirmationHandler = useAlternateConfirmation
        ? actionToExecute.alternateConfirmation?.onConfirm ?? actionToExecute.onConfirm
        : actionToExecute.onConfirm;
      await confirmationHandler();
    } catch (error) {
      console.error('Error executing confirmation action:', error);
    }
  }, [confirmAction]);

  const changeCount = getChangedFileCount(gitStatus);
  // Without a repository the branch/fetch/refresh header controls are all
  // meaningless — hide the whole header and let the init state own the panel.
  const isMissingRepository = Boolean(gitStatus?.notGitRepository);

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <p>{t('git:panel.selectProject')}</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-background">
      {!isMissingRepository && (
        <GitPanelHeader
          isMobile={isMobile}
          currentBranch={currentBranch}
          branches={branches}
          remoteStatus={remoteStatus}
          isLoading={isLoading}
          isCreatingBranch={isCreatingBranch}
          isFetching={isFetching}
          isPulling={isPulling}
          isPushing={isPushing}
          isPublishing={isPublishing}
          isRevertingLocalCommit={isRevertingLocalCommit}
          operationError={operationError}
          onRefresh={refreshAll}
          onRevertLocalCommit={revertLatestLocalCommit}
          onSwitchBranch={switchBranch}
          onCreateBranch={createBranch}
          onFetch={handleFetch}
          onPull={handlePull}
          onPush={handlePush}
          onPublish={handlePublish}
          onClearError={clearOperationError}
          onRequestConfirmation={setConfirmAction}
        />
      )}

      {gitStatus?.error ? (
        <GitRepositoryErrorState
          error={gitStatus.error}
          details={gitStatus.details}
          canInitRepository={isMissingRepository}
          isInitializingRepository={isInitializingRepository}
          initError={isMissingRepository ? operationError : null}
          onInitRepository={() => {
            clearOperationError();
            void initRepository();
          }}
        />
      ) : (
        <>
          <GitViewTabs
            activeView={activeView}
            isHidden={hasExpandedFiles}
            changeCount={changeCount}
            onChange={setActiveView}
          />

          {checkoutGuard?.busy && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                共享工作区保护已激活：{checkoutGuard.activeSessions.map((s) => s.title).join(', ')} 正在此目录运行，切分支 / Pull / 丢弃操作将自动拦截。
              </span>
              <button
                type="button"
                onClick={() => setActiveView('worktrees')}
                className="shrink-0 rounded-md border border-amber-500/40 bg-background/80 px-2 py-0.5 text-[10px] font-medium hover:bg-background"
              >
                去建 Worktree
              </button>
            </div>
          )}

          {activeView === 'changes' && (
            <ChangesView
              key={selectedProject.fullPath}
              isMobile={isMobile}
              projectId={selectedProject.projectId}
              projectPath={selectedProject.fullPath}
              gitStatus={gitStatus}
              gitDiff={gitDiff}
              isLoading={isLoading}
              wrapText={wrapText}
              isCreatingInitialCommit={isCreatingInitialCommit}
              onWrapTextChange={setWrapText}
              onCreateInitialCommit={createInitialCommit}
              onOpenFile={openFile}
              onDiscardFile={discardChanges}
              onDeleteFile={deleteUntrackedFile}
              onStageFiles={stageFiles}
              onUnstageFiles={unstageFiles}
              onCommitChanges={commitChanges}
              onRequestConfirmation={setConfirmAction}
              onExpandedFilesChange={setHasExpandedFiles}
            />
          )}

          {activeView === 'turns' && (
            <TurnDiffsView
              key={JSON.stringify([selectedProject.projectId, selectedSession?.id])}
              projectId={selectedProject.projectId}
              sessionId={selectedSession?.id ?? null}
              isMobile={isMobile}
              wrapText={wrapText}
              onOpenFile={(filePath) => { void openFile(filePath); }}
            />
          )}

          {activeView === 'prs' && (
            <PrWatchAndGuideView
              projectId={selectedProject.projectId}
              projectPath={selectedProject.fullPath}
              sessionId={selectedSession?.id ?? null}
              onOpenCreatePr={() => setShowCreatePrModal(true)}
            />
          )}

          {activeView === 'issues' && (
            <GitHubIssuesView
              projectId={selectedProject.projectId}
              projectPath={selectedProject.fullPath}
              onProjectSelect={onProjectSelect}
              onProjectsRefresh={onProjectsRefresh}
            />
          )}

          {activeView === 'compare' && (
            <CompareView
              key={selectedProject.fullPath}
              projectId={selectedProject.projectId}
              currentBranch={currentBranch}
              localBranches={localBranches}
              remoteRefs={remoteRefs}
              gitStatus={gitStatus}
              isMobile={isMobile}
              wrapText={wrapText}
              onWrapTextChange={setWrapText}
              onOpenFile={openFile}
            />
          )}

          {activeView === 'history' && (
            <HistoryView
              isMobile={isMobile}
              // Treat an in-flight commits request as loading only while the
              // list is empty, so "No commits found" never flashes before the
              // first response and refetches don't blank an existing list.
              isLoading={isLoading || (recentCommits.length === 0 && isLoadingCommits)}
              recentCommits={recentCommits}
              commitDiffs={commitDiffs}
              wrapText={wrapText}
              onFetchCommitDiff={fetchCommitDiff}
            />
          )}

          {activeView === 'worktrees' && (
            <WorktreesView
              key={selectedProject.fullPath}
              isMobile={isMobile}
              selectedProject={selectedProject}
              localBranches={localBranches}
              onProjectSelect={onProjectSelect}
              onProjectsRefresh={onProjectsRefresh}
            />
          )}

          {activeView === 'branches' && (
            <BranchesView
              isMobile={isMobile}
              isLoading={isLoading}
              currentBranch={currentBranch}
              localBranches={localBranches}
              remoteBranches={remoteBranches}
              remoteStatus={remoteStatus}
              isCreatingBranch={isCreatingBranch}
              onSwitchBranch={switchBranch}
              onCreateBranch={createBranch}
              onDeleteBranch={deleteBranch}
              onRequestConfirmation={setConfirmAction}
            />
          )}
        </>
      )}

      <ConfirmActionModal
        action={confirmAction}
        onCancel={() => setConfirmAction(null)}
        onConfirm={(useAlternateConfirmation) => {
          void executeConfirmedAction(useAlternateConfirmation);
        }}
      />

      <CreatePrModal
        isOpen={showCreatePrModal}
        projectPath={selectedProject.fullPath}
        currentBranch={currentBranch}
        branches={localBranches.length > 0 ? localBranches : branches}
        onClose={() => setShowCreatePrModal(false)}
        onCreated={() => {
          refreshAll();
        }}
      />
    </div>
  );
}
