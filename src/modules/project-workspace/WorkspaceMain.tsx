import React, { useCallback, useEffect, type Dispatch, type SetStateAction, useState } from 'react';

import { GIT_NAVIGATION } from '@/shared/constants';
import { lazyPanel } from '@/shared/ui/lazyPanel';
import { useAgyApiConnection, useThinkTranslateConfig } from '@/modules/antigravity';
import { ChatInterface } from '@/modules/chat';
import { PluginTabContent } from '@/modules/plugins';
import { BrowserUsePanel, useBrowserUseEnabled } from '@/modules/browser-use';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { TaskMasterPanel, useTaskMasterProjectSync, useTasksSettings } from '@/modules/task-master';
import type { AgentConnectionChoice, AppTab, DirectoryRevealRequest, GitPanelView, LLMProvider, Project, ProjectSession, SessionEstablishedContext, SessionNavigationOptions, SettingsMainTab } from '@/shared/types';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import { EditorSidebar, useEditorSidebar } from '@/modules/code-editor';
import WorkspaceNavigation from '@/modules/project-workspace/WorkspaceNavigation';
import WorkspaceHeader from '@/modules/project-workspace/WorkspaceHeader';
import MobileAccountSheet from '@/modules/project-workspace/MobileAccountSheet';
import MobileWorkspaceSheet from '@/modules/project-workspace/MobileWorkspaceSheet';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';
import NewChatProjectPicker from '@/modules/project-workspace/NewChatProjectPicker';
import ProjectContentSearchDialog from '@/modules/project-workspace/ProjectContentSearchDialog';

const FileTree = lazyPanel(async () => ({ default: (await import('@/modules/file-tree')).FileTree }));

const StandaloneShell = lazyPanel(async () => ({ default: (await import('@/modules/standalone-shell')).StandaloneShell }));

const GitPanel = lazyPanel(async () => ({ default: (await import('@/modules/git-panel')).GitPanel }));

const WorkspaceSkillsPanel = lazyPanel(async () => ({ default: (await import('@/modules/skills')).WorkspaceSkillsPanel }));

// One element for the whole page: it reads the projects itself, and a new element would re-render memo(ChatInterface).
const NEW_CHAT_PROJECT_PICKER = <NewChatProjectPicker />;

type WorkspaceMainProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onNavigateToSession: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  /** Switches the app to another project — used by the git panel's Worktrees view. */
  onProjectSelect: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects change. */
  onProjectsRefresh: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. Used by the header's inline rename. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

/** Rendered by ProjectMainRegion to show the selected project's active tab: chat, files, shell, git, tasks, browser or a plugin. */
function WorkspaceMain({
  selectedProject,
  selectedSession,
  activeTab,
  setActiveTab,
  ws,
  sendMessage,
  isMobile,
  onMenuClick,
  isLoading,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  externalMessageUpdate,
  newSessionTrigger,
  onProjectSelect,
  onProjectsRefresh,
  onRenameSession,
}: WorkspaceMainProps) {
  const preferences = useUiPreferences();
  // Keep the requested view across lazy loading, including navigation within an open Git panel.
  const [gitView, setGitView] = useState<GitPanelView>('changes');
  useEffect(() => {
    if (activeTab !== 'git') setGitView('changes');
  }, [activeTab]);
  useEffect(() => {
    const navigate = (event: Event) => {
      const target = GIT_NAVIGATION.find((entry) => entry.event === event.type);
      if (!target || !selectedProject) return;
      setGitView(target.view);
      setActiveTab('git');
    };
    for (const { event } of GIT_NAVIGATION) window.addEventListener(event, navigate);
    return () => {
      for (const { event } of GIT_NAVIGATION) window.removeEventListener(event, navigate);
    };
  }, [selectedProject, setActiveTab]);
  // Keep the desktop chat's translation cache keyed to the current server configuration.
  useThinkTranslateConfig(!isMobile && activeTab === 'chat' && !isLoading && Boolean(selectedProject));
  const handleStartNewSession = useCallback(() => {
    if (selectedProject) onProjectSelect(selectedProject);
  }, [onProjectSelect, selectedProject]);
  const { showRawParameters, showThinking, agyUseClaude, agyArmor, agyTransam, agyFast } = preferences;
  const [storedProvider, setStoredProvider] = useState<LLMProvider>(readSelectedProvider);
  const [activeConnection, setActiveConnection] = useState<AgentConnectionChoice | null>(null);
  const { usingApiConnection: agyUsingApiConnection, setUsingApiConnection: setAgyUsingApiConnection } = useAgyApiConnection();
  const [mobileAccountOpen, setMobileAccountOpen] = useState(false);
  const [mobileControlsOpen, setMobileControlsOpen] = useState(false);
  const [mobileAccountSlot, setMobileAccountSlot] = useState<HTMLDivElement | null>(null);
  const [mobileToolsSlot, setMobileToolsSlot] = useState<HTMLDivElement | null>(null);
  // Where the chat's export button goes: into the workspace sheet on phones, beside the title in the header otherwise.
  const [exportSlot, setExportSlot] = useState<HTMLDivElement | null>(null);
  // Header element the chat's desktop account switcher portals into; set by WorkspaceHeader's callback ref.
  const [desktopAccountSlot, setDesktopAccountSlot] = useState<HTMLDivElement | null>(null);
  const [contentSearchOpen, setContentSearchOpen] = useState(false);
  const isMobileAccountOpen = isMobile && mobileAccountOpen;
  const isMobileControlsOpen = isMobile && mobileControlsOpen;

  const handleOpenMobileAccount = useCallback(() => {
    setMobileControlsOpen(false);
    setMobileAccountOpen(true);
  }, []);

  const handleCloseMobileAccount = useCallback(() => {
    setMobileAccountOpen(false);
  }, []);

  const handleOpenMobileControls = useCallback(() => {
    setMobileAccountOpen(false);
    setMobileControlsOpen(true);
  }, []);

  const handleCloseMobileControls = useCallback(() => {
    setMobileControlsOpen(false);
  }, []);

  const handleOpenQuickSettings = useCallback(() => {
    window.dispatchEvent(new CustomEvent('mintcli:open-quick-settings'));
  }, []);

  const handleOpenPlugins = useCallback(() => {
    onShowSettings('plugins');
  }, [onShowSettings]);

  useEffect(() => {
    if (!selectedProject || isLoading) setAgyUsingApiConnection(false);
  }, [isLoading, selectedProject, setAgyUsingApiConnection]);

  useEffect(() => subscribeToUserPreferences(() => {
    setStoredProvider(readSelectedProvider());
  }), []);

  const activeProvider = selectedSession?.__provider ?? storedProvider;
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const browserUseEnabled = useBrowserUseEnabled();

  useTaskMasterProjectSync(selectedProject);
  // The folder an in-chat `path/` reference asked to reveal. Held as an object
  // so that re-clicking the same folder is a new request the tree acts on.
  const [revealDirectory, setRevealDirectory] = useState<DirectoryRevealRequest | null>(null);

  const shouldShowTasksTab = Boolean(tasksEnabled && isTaskMasterInstalled);
  // The tasks panel asks for its documents when it mounts, so it waits for its first visit. After
  // that it stays mounted while hidden, which keeps its filters.
  const [tasksTabVisited, setTasksTabVisited] = useState(false);
  useEffect(() => {
    if (activeTab === 'tasks') setTasksTabVisited(true);
  }, [activeTab]);
  const shouldShowBrowserTab = browserUseEnabled;

  const {
    editingFile,
    editorWidth,
    editorExpanded,
    hasManualWidth,
    resizeHandleRef,
    handleFileOpen,
    handleCloseEditor,
    handleToggleEditorExpand,
    handleResizeStart,
    handleUnsavedChangesChange,
  } = useEditorSidebar({
    selectedProject,
    isMobile,
  });

  // Resolves bare/partial file references (e.g. links inside chat messages) to
  // real project files before opening them in the in-app editor.
  const resolvedFileOpen = useFileOpenResolver(selectedProject, handleFileOpen);

  useEffect(() => {
    if (!shouldShowTasksTab && activeTab === 'tasks') {
      setActiveTab('chat');
    }
  }, [shouldShowTasksTab, activeTab, setActiveTab]);

  useEffect(() => {
    if (!shouldShowBrowserTab && activeTab === 'browser') {
      setActiveTab('chat');
    }
  }, [shouldShowBrowserTab, activeTab, setActiveTab]);

  // Stable so React.memo(ChatInterface) can bail out: an inline arrow here made
  // every WorkspaceMain render re-render the whole chat tree, including during
  // an editor-divider drag.
  const showAllTasks = useCallback(() => {
    setActiveTab('tasks');
  }, [setActiveTab]);

  const showBrowserTab = useCallback(() => {
    setActiveTab('browser');
  }, [setActiveTab]);

  const openFile = useCallback((filePath: string) => {
    if (handleFileOpen(filePath)) {
      setActiveTab('files');
    }
  }, [handleFileOpen, setActiveTab]);

  // Opens the editor side panel in place, keeping the current tab (e.g. chat).
  const openFileInEditor = useCallback((filePath: string, line?: number | null) => {
    resolvedFileOpen(filePath, undefined, line);
  }, [resolvedFileOpen]);

  // Directories cannot be read as text: reveal them in the file tree instead.
  const openDirectory = useCallback((directoryPath: string) => {
    setActiveTab('files');
    setRevealDirectory({ path: directoryPath });
  }, [setActiveTab]);

  // Stable arguments keep usePaletteOpsRegister's effect from tearing down and
  // rewriting the whole palette registry on every render.
  usePaletteOpsRegister({ openFile, openFileInEditor, openDirectory });

  // Global Cmd/Ctrl+Shift+F shortcut for full-project Ripgrep content search.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        if (!selectedProject) return;
        event.preventDefault();
        setContentSearchOpen((prev) => !prev);
      }
    };
    const onCustomOpen = () => {
      if (selectedProject) setContentSearchOpen(true);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mintcli:open-content-search', onCustomOpen);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mintcli:open-content-search', onCustomOpen);
    };
  }, [selectedProject]);

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  if (!selectedProject) {
    return <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  return (
    <div className="relative flex h-full flex-col">
      <WorkspaceHeader
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        selectedProject={selectedProject}
        selectedSession={selectedSession}
        shouldShowTasksTab={shouldShowTasksTab}
        shouldShowBrowserTab={shouldShowBrowserTab}
        isMobile={isMobile}
        onMenuClick={onMenuClick}
        onOpenMobileAccount={isMobile ? handleOpenMobileAccount : undefined}
        mobileAccountOpen={isMobileAccountOpen}
        activeAccount={activeConnection}
        activeProvider={activeProvider}
        onOpenMobileControls={isMobile ? handleOpenMobileControls : undefined}
        mobileControlsOpen={isMobileControlsOpen}
        onStartNewSession={isMobile ? handleStartNewSession : undefined}
        onRenameSession={onRenameSession}
        onNotifications={() => onShowSettings('notifications')}
        onOpenPlugins={handleOpenPlugins}
        onOpenContentSearch={() => setContentSearchOpen(true)}
        onDesktopAccountSlotChange={isMobile ? undefined : setDesktopAccountSlot}
        onExportSlotChange={isMobile ? undefined : setExportSlot}
      />

      <WorkspaceNavigation key={selectedProject.projectId} mobile={isMobile} tab={activeTab}
        session={selectedSession} showChat={() => setActiveTab('chat')} files={() => setActiveTab('files')}
        account={handleOpenMobileAccount} menu={onMenuClick} />
      <ProjectContentSearchDialog
        open={contentSearchOpen}
        onClose={() => setContentSearchOpen(false)}
        project={selectedProject}
        onOpenMatch={openFileInEditor}
      />

      {isMobile && (
        <>
          <MobileAccountSheet
            open={isMobileAccountOpen}
            onOpenChange={setMobileAccountOpen}
            onAccountSlotChange={setMobileAccountSlot}
          />
          <MobileWorkspaceSheet
            open={isMobileControlsOpen}
            onOpenChange={setMobileControlsOpen}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            selectedProject={selectedProject}
            selectedSession={selectedSession}
            shouldShowTasksTab={shouldShowTasksTab}
            shouldShowBrowserTab={shouldShowBrowserTab}
            onStartNewSession={handleStartNewSession}
            onShowSettings={onShowSettings}
            onOpenQuickSettings={handleOpenQuickSettings}
            onToolsSlotChange={setMobileToolsSlot}
            onExportSlotChange={setExportSlot}
          />
        </>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className={`flex min-h-0 min-w-[200px] flex-col overflow-hidden ${editorExpanded ? 'hidden' : ''} flex-1`}>
          <div className={`h-full ${activeTab === 'chat' ? 'block' : 'hidden'}`}>
            <WorkspaceErrorBoundary showDetails>
              <React.Suspense fallback={<div role="status" className="p-4 text-sm">加载聊天中…</div>}>
                <ChatInterface
                  isActive={activeTab === 'chat'}
                  isMobile={isMobile}
                  mobileAccountSlot={isMobile ? mobileAccountSlot : null}
                  desktopAccountSlot={isMobile ? null : desktopAccountSlot}
                  isEditorDocked={!isMobile && Boolean(editingFile) && !editorExpanded}
                  mobileToolsSlot={isMobile ? mobileToolsSlot : null}
                  exportSlot={exportSlot}
                  onCloseMobileAccount={isMobile ? handleCloseMobileAccount : undefined}
                  onCloseMobileControls={isMobile ? handleCloseMobileControls : undefined}
                  onActiveConnectionChange={setActiveConnection}
                  selectedProject={selectedProject}
                  selectedSession={selectedSession}
                  ws={ws}
                  sendMessage={sendMessage}
                  onFileOpen={handleFileOpen}
                  onNavigateToSession={onNavigateToSession}
                  onStartNewSession={handleStartNewSession}
                  onSessionEstablished={onSessionEstablished}
                  onShowSettings={onShowSettings}
                  showRawParameters={showRawParameters}
                  showThinking={showThinking}
                  agyUseClaude={agyUseClaude}
                  agyArmor={agyArmor}
                  agyTransam={agyTransam}
                  agyFast={agyUsingApiConnection ? false : agyFast}
                  onAgyApiConnectionChange={setAgyUsingApiConnection}
                  externalMessageUpdate={externalMessageUpdate}
                  newSessionTrigger={newSessionTrigger}
                  onShowAllTasks={tasksEnabled ? showAllTasks : null}
                  onOpenBrowserTab={shouldShowBrowserTab ? showBrowserTab : undefined}
                  projectPicker={NEW_CHAT_PROJECT_PICKER}
                />
              </React.Suspense>
            </WorkspaceErrorBoundary>
          </div>

          <React.Suspense fallback={<div role="status" className="p-4 text-sm">加载工具中…</div>}>
          {activeTab === 'files' && (
            <div className="h-full overflow-hidden">
              <FileTree
                selectedProject={selectedProject}
                onFileOpen={handleFileOpen}
                revealDirectory={revealDirectory}
              />
            </div>
          )}

          {activeTab === 'shell' && (
            <div className="h-full w-full overflow-hidden">
              <StandaloneShell
                project={selectedProject}
                session={selectedSession}
                showHeader={false}
                isActive={activeTab === 'shell'}
              />
            </div>
          )}

          {activeTab === 'git' && (
            <div className="h-full overflow-hidden">
              <GitPanel
                view={gitView}
                onViewChange={setGitView}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
                isMobile={isMobile}
                onFileOpen={handleFileOpen}
                onProjectSelect={onProjectSelect}
                onProjectsRefresh={onProjectsRefresh}
              />
            </div>
          )}

          {activeTab === 'skills' && (
            <div className="h-full overflow-hidden">
              <WorkspaceSkillsPanel
                selectedProject={selectedProject}
                activeProvider={activeProvider}
                onFileOpen={handleFileOpen}
                onOpenChat={() => setActiveTab('chat')}
              />
            </div>
          )}

          {shouldShowTasksTab && tasksTabVisited && <TaskMasterPanel isVisible={activeTab === 'tasks'} />}

          {shouldShowBrowserTab && activeTab === 'browser' && (
            <div className="h-full overflow-hidden">
              <BrowserUsePanel
                isVisible={activeTab === 'browser'}
                projectId={selectedProject?.projectId}
                onShowSettings={onShowSettings}
              />
            </div>
          )}

          {activeTab.startsWith('plugin:') && (
            <div className="h-full overflow-hidden">
              <PluginTabContent
                pluginName={activeTab.replace('plugin:', '')}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
              />
            </div>
          )}
          </React.Suspense>
        </div>

        <EditorSidebar
          editingFile={editingFile}
          isMobile={isMobile}
          editorExpanded={editorExpanded}
          editorWidth={editorWidth}
          hasManualWidth={hasManualWidth}
          resizeHandleRef={resizeHandleRef}
          onResizeStart={handleResizeStart}
          onCloseEditor={handleCloseEditor}
          onToggleEditorExpand={handleToggleEditorExpand}
          onUnsavedChangesChange={handleUnsavedChangesChange}
          projectPath={selectedProject.path}
          fillSpace={activeTab === 'files'}
        />
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);
