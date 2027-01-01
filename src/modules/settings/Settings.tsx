import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Check, ChevronLeft, Settings2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ProviderLoginModal } from '@/modules/provider-auth';
import { Button } from '@/shared/ui';
import { lazyPanel } from '@/shared/ui/lazyPanel';
import SettingsSidebar from '@/modules/settings/SettingsSidebar';
import AgentsSettingsTab from '@/modules/settings/tabs/agents-settings/AgentsSettingsTab';
import { PluginSettingsTab } from '@/modules/plugins';
import { useSettingsController } from '@/modules/settings/hooks/useSettingsController';
import { useSettingsMedia } from '@/modules/settings/hooks/useSettingsMedia';
import { useWebPush } from '@/modules/settings/hooks/useWebPush';
import type { AgentSettingsProject, AppearancePage, SettingsMainTab } from '@/shared/types';
import { OPEN_ACCOUNT_MANAGER_EVENT } from '@/shared/constants';
import { readPreferenceSaveStatus, retryPreferenceSave, subscribeToPreferenceSaves } from '@/shared/userSettings';
import { getDesktopNotificationsBridge } from '@/shared/utils';
import '@/modules/settings/settings.css';

const AppearanceSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/AppearanceSettingsTab'));
const SkillsSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/SkillsSettingsTab'));
const CredentialsSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/api-settings/CredentialsSettingsTab'));
const VoiceSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/VoiceSettingsTab'));
const GitSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/git-settings/GitSettingsTab'));
const BrowserUseSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/browser-use-settings/BrowserUseSettingsTab'));
const NotificationsSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/NotificationsSettingsTab'));
const TasksSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/tasks-settings/TasksSettingsTab'));
const AboutTab = lazyPanel(() => import('@/modules/settings/tabs/AboutTab'));

type SettingsProps = {
  isOpen: boolean;
  onClose: () => void;
  projects?: AgentSettingsProject[];
  initialTab?: string;
};

type DesktopNotificationsState = {
  enabled: boolean;
  supported: boolean;
  connectedCount?: number;
  targetCount?: number;
  lastError?: string | null;
};

/** Exported as the settings module's public entry point and rendered by the sidebar module as its settings dialog. */
export default function Settings({ isOpen, onClose, projects = [], initialTab = 'tools' }: SettingsProps) {
  const { t } = useTranslation('settings');
  const singlePane = useSettingsMedia('(max-width: 567px), (max-width: 767px) and (min-height: 500px)');
  // The account store debounces appearance edits while the preview changes immediately.
  const preferenceStatus = useSyncExternalStore(subscribeToPreferenceSaves, readPreferenceSaveStatus);
  const dialog = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onClose);
  // SidebarModals mounts a fresh dialog for each open or shortcut. On phones
  // only an explicit destination skips the index.
  const [detailOpen, setDetailOpen] = useState(initialTab !== 'tools');
  const detailVisible = !singlePane || detailOpen;
  const initialPage: AppearancePage = initialTab === 'ui' ? 'layout'
    : initialTab === 'appearance:preferences' ? 'preferences' : 'theme';
  // Keep the user's place in Appearance when switching to another category.
  const [appearancePage, setAppearancePage] = useState<AppearancePage>(initialPage);
  // A new search can target the same page, so each request has its own identity.
  const [highlight, setHighlight] = useState<{ query: string } | null>(null);
  const desktopNotificationsBridge = useMemo(() => getDesktopNotificationsBridge() as any, []);
  // Desktop notifications are owned by the native bridge and can change outside this panel.
  const [desktopNotificationsState, setDesktopNotificationsState] = useState<DesktopNotificationsState | null>(null);
  const {
    activeTab,
    setActiveTab,
    saveStatus: controllerStatus,
    projectSortOrder,
    setProjectSortOrder,
    codeEditorSettings,
    updateCodeEditorSetting,
    claudePermissions,
    setClaudePermissions,
    notificationPreferences,
    setNotificationPreferences,
    cursorPermissions,
    setCursorPermissions,
    codexPermissionMode,
    setCodexPermissionMode,
    providerAuthStatus,
    openLoginForProvider,
    showLoginModal,
    setShowLoginModal,
    loginProvider,
    handleLoginComplete,
  } = useSettingsController({
    isOpen,
    initialTab,
    detailVisible,
  });
  const saveStatus = controllerStatus === 'error' ? controllerStatus : preferenceStatus ?? controllerStatus;

  const {
    permission: pushPermission,
    isSubscribed: isPushSubscribed,
    isLoading: isPushLoading,
    subscribe: pushSubscribe,
    unsubscribe: pushUnsubscribe,
  } = useWebPush();

  const updatePush = async (webPush: boolean) => {
    const success = await (webPush ? pushSubscribe() : pushUnsubscribe());
    if (!success) return;
    setNotificationPreferences(current => ({
      ...current,
      channels: { ...current.channels, webPush },
    }));
  };

  useEffect(() => {
    if (!desktopNotificationsBridge) return undefined;
    let mounted = true;
    desktopNotificationsBridge.getState().then((state: any) => {
      if (mounted) {
        setDesktopNotificationsState(state?.desktopNotifications || null);
      }
    }).catch(() => {});
    const unsubscribe = desktopNotificationsBridge.onStateUpdated?.((state: any) => {
      if (mounted) {
        setDesktopNotificationsState(state?.desktopNotifications || null);
      }
    });
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, [desktopNotificationsBridge]);

  const handleEnableDesktopNotifications = async () => {
    if (!desktopNotificationsBridge) return;
    const state = await desktopNotificationsBridge.update({ enabled: true });
    setDesktopNotificationsState(state?.desktopNotifications || null);
    setNotificationPreferences({
      ...notificationPreferences,
      channels: { ...notificationPreferences.channels, desktop: true },
    });
  };

  const handleDisableDesktopNotifications = async () => {
    if (!desktopNotificationsBridge) return;
    const state = await desktopNotificationsBridge.update({ enabled: false });
    setDesktopNotificationsState(state?.desktopNotifications || null);
    setNotificationPreferences({
      ...notificationPreferences,
      channels: { ...notificationPreferences.channels, desktop: false },
    });
  };

  const openTab = (tab: SettingsMainTab, page?: AppearancePage, query?: string) => {
    setActiveTab(tab);
    if (page) setAppearancePage(page);
    setHighlight(query ? { query } : null);
    setDetailOpen(true);
  };

  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0;
  }, [activeTab, appearancePage, detailVisible, highlight]);

  // Parent renders during streaming must not reset focus or replace the original trigger.
  useLayoutEffect(() => { closeRef.current = onClose; }, [onClose]);

  // A nested dialog or a portalled menu owns the keyboard until it closes.
  useLayoutEffect(() => {
    if (!isOpen) return;
    const trigger = document.activeElement;
    const panel = dialog.current;
    const close = () => closeRef.current();
    panel?.focus({ preventScroll: true });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!panel || event.defaultPrevented || event.isComposing || document.querySelector('[data-escape-layer]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
      if (event.key !== 'Tab' || !panel.contains(document.activeElement)) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]',
      )).filter((element) => element.tabIndex >= 0 && element.getClientRects().length);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (first && last && (document.activeElement === panel ||
        (event.shiftKey ? document.activeElement === first : document.activeElement === last))) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener(OPEN_ACCOUNT_MANAGER_EVENT, close);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener(OPEN_ACCOUNT_MANAGER_EVENT, close);
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [isOpen]);

  useLayoutEffect(() => {
    if (!singlePane || !isOpen) return;
    if (detailOpen) back.current?.focus({ preventScroll: true });
    else dialog.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus({ preventScroll: true });
  }, [singlePane, detailOpen, isOpen]);

  // A click only counts as "outside" when it both started and ended on the backdrop:
  // releasing on the backdrop after selecting text inside the panel must not close it.
  const backdropMouseDownRef = useRef(false);

  const handleBackdropMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    backdropMouseDownRef.current = event.target === event.currentTarget;
  }, []);

  const handleBackdropClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const startedOnBackdrop = backdropMouseDownRef.current;
      backdropMouseDownRef.current = false;
      if (startedOnBackdrop && event.target === event.currentTarget) {
        onClose();
      }
    },
    [onClose]
  );

  if (!isOpen) {
    return null;
  }

  const currentLabel = t(`mainTabs.${activeTab === 'api' ? 'apiTokens' : activeTab}`);
  const isAuthenticated = Boolean(loginProvider && providerAuthStatus[loginProvider].authenticated);

  return (
    <div
      className="settings-backdrop modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center"
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      {/* Marked as a modal dialog so layers underneath, like the code editor, leave its Escape alone. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('title')}
        ref={dialog}
        tabIndex={-1}
        className="settings-shell"
        data-single-pane={singlePane}
        data-detail={detailVisible}
      >
        <header className="settings-header">
          {singlePane && detailVisible ? (
            <button
              ref={back}
              type="button" className="settings-header-action"
              aria-label={t('navigation.back')} onClick={() => setDetailOpen(false)}
            ><ChevronLeft size={20} aria-hidden /></button>
          ) : <span className="settings-mark"><Settings2 size={18} aria-hidden /></span>}
          <h2>{singlePane && detailVisible ? currentLabel : t('title')}</h2>
          <div className="settings-header-end">
            {saveStatus === 'saving' && <span role="status" className="text-xs text-muted-foreground">{t('saveStatus.saving')}</span>}
            {saveStatus === 'success' && (
              <span role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Check size={14} aria-hidden />{t('saveStatus.success')}
              </span>
            )}
            {saveStatus === 'error' && (
              <span role="alert" className="inline-flex items-center gap-1 text-xs text-destructive">
                {t('saveStatus.error')}
                {preferenceStatus === 'error' && (
                  <button type="button" className="min-h-11 min-w-11 underline underline-offset-2" onClick={retryPreferenceSave}>
                    {t('common:buttons.retry')}
                  </button>
                )}
              </span>
            )}
            <Button
              variant="ghost" size="sm" onClick={onClose}
              aria-label={t('navigation.close')} className="settings-header-action"
            ><X size={19} aria-hidden /></Button>
          </div>
        </header>

        <div className="settings-body">
          <SettingsSidebar activeTab={activeTab} onChange={openTab} />
          {detailVisible && (
            <main key={activeTab} ref={content} aria-label={currentLabel} className="settings-main settings-pane-enter">
              <div className="settings-panel min-w-0 p-4 md:p-6">
                {!singlePane && <h2 className="settings-panel-title">{currentLabel}</h2>}
                <Suspense fallback={<div role="status">{t('common:status.loading')}</div>}>
                  {activeTab === 'appearance' && (
                    <AppearanceSettingsTab
                      page={appearancePage}
                      onPageChange={(page) => {
                        setHighlight(null);
                        setAppearancePage(page);
                      }}
                      highlight={highlight}
                      projectSortOrder={projectSortOrder}
                      onProjectSortOrderChange={setProjectSortOrder}
                      codeEditorSettings={codeEditorSettings}
                      onCodeEditorWordWrapChange={(value) => updateCodeEditorSetting('wordWrap', value)}
                      onCodeEditorShowMinimapChange={(value) => updateCodeEditorSetting('showMinimap', value)}
                      onCodeEditorLineNumbersChange={(value) => updateCodeEditorSetting('lineNumbers', value)}
                      onCodeEditorFontSizeChange={(value) => updateCodeEditorSetting('fontSize', value)}
                    />
                  )}

                  {activeTab === 'git' && <GitSettingsTab />}

                  {activeTab === 'agents' && (
                    <AgentsSettingsTab
                      providerAuthStatus={providerAuthStatus}
                      onProviderLogin={openLoginForProvider}
                      claudePermissions={claudePermissions}
                      onClaudePermissionsChange={setClaudePermissions}
                      cursorPermissions={cursorPermissions}
                      onCursorPermissionsChange={setCursorPermissions}
                      codexPermissionMode={codexPermissionMode}
                      onCodexPermissionModeChange={setCodexPermissionMode}
                      projects={projects}
                    />
                  )}

                  {activeTab === 'skills' && <SkillsSettingsTab projects={projects} />}

                  {activeTab === 'tasks' && <TasksSettingsTab />}

                  {activeTab === 'browser' && <BrowserUseSettingsTab />}

                  {activeTab === 'notifications' && (
                    <NotificationsSettingsTab
                      notificationPreferences={notificationPreferences}
                      onNotificationPreferencesChange={setNotificationPreferences}
                      pushPermission={pushPermission}
                      isPushSubscribed={isPushSubscribed}
                      isPushLoading={isPushLoading}
                      onEnablePush={() => updatePush(true)}
                      onDisablePush={() => updatePush(false)}
                      isDesktop={Boolean(desktopNotificationsBridge)}
                      desktopNotifications={desktopNotificationsState}
                      onEnableDesktopNotifications={handleEnableDesktopNotifications}
                      onDisableDesktopNotifications={handleDisableDesktopNotifications}
                    />
                  )}

                  {activeTab === 'api' && <CredentialsSettingsTab />}

                  {activeTab === 'voice' && <VoiceSettingsTab />}

                  {activeTab === 'plugins' && <PluginSettingsTab />}

                  {activeTab === 'about' && <AboutTab />}
                </Suspense>
              </div>
            </main>
          )}
        </div>
      </div>

      <ProviderLoginModal
        key={loginProvider || 'claude'}
        isOpen={showLoginModal}
        onClose={() => setShowLoginModal(false)}
        provider={loginProvider || 'claude'}
        onComplete={handleLoginComplete}
        isAuthenticated={isAuthenticated}
      />

    </div>
  );
}

