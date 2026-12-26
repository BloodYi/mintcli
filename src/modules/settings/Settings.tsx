import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ProviderLoginModal } from '@/modules/provider-auth';
import { Button } from '@/shared/ui';
import { lazyPanel } from '@/shared/ui/lazyPanel';
import SettingsSidebar from '@/modules/settings/SettingsSidebar';
import AgentsSettingsTab from '@/modules/settings/tabs/agents-settings/AgentsSettingsTab';
import { PluginSettingsTab } from '@/modules/plugins';
import { useSettingsController } from '@/modules/settings/hooks/useSettingsController';
import { useWebPush } from '@/modules/settings/hooks/useWebPush';
import type { AgentSettingsProject } from '@/shared/types';
import { OPEN_ACCOUNT_MANAGER_EVENT } from '@/shared/constants';
import { getDesktopNotificationsBridge } from '@/shared/utils';

const AppearanceSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/AppearanceSettingsTab'));
const UiAdjustmentSettingsTab = lazyPanel(() => import('@/modules/settings/tabs/UiAdjustmentSettingsTab'));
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
function Settings({ isOpen, onClose, projects = [], initialTab = 'agents' }: SettingsProps) {
  const { t } = useTranslation('settings');
  const desktopNotificationsBridge = useMemo(() => getDesktopNotificationsBridge() as any, []);
  const [desktopNotificationsState, setDesktopNotificationsState] = useState<DesktopNotificationsState | null>(null);
  const {
    activeTab,
    setActiveTab,
    saveStatus,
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
    initialTab
  });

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

  // Escape closes Settings, matching the other modals in the app. Layers that open
  // on top of it — nested modals, dropdown menus — mark themselves with
  // `data-escape-layer` and get the Escape first, so dismissing a menu never also
  // pulls Settings out from under the user.
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('[data-escape-layer]')) {
        return;
      }
      onClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    // The account manager opens over the chat, so Settings gets out of its way.
    window.addEventListener(OPEN_ACCOUNT_MANAGER_EVENT, onClose);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener(OPEN_ACCOUNT_MANAGER_EVENT, onClose);
    };
  }, [isOpen, onClose]);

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

  const isAuthenticated = Boolean(loginProvider && providerAuthStatus[loginProvider].authenticated);

  return (
    <div
      className="modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center bg-background/80 backdrop-blur-sm md:p-4"
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      {/* Marked as a modal dialog so layers underneath, like the code editor, leave its Escape alone. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('title')}
        className="flex h-full w-full flex-col overflow-hidden border border-border bg-background shadow-2xl md:h-[90vh] md:max-w-4xl md:rounded-xl"
      >
        {/* Header */}
        <div className="flex flex-shrink-0 items-center justify-between border-b border-border px-4 py-3 md:px-5">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <div className="flex items-center gap-2">
            {saveStatus === 'success' && (
              <span className="animate-in fade-in text-xs text-muted-foreground">{t('saveStatus.success')}</span>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              className="h-10 w-10 touch-manipulation p-0 text-muted-foreground hover:text-foreground active:bg-accent/50"
            >
              <X className="h-5 w-5" />
            </Button>
          </div>
        </div>

        {/* Body: sidebar + content */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
          <SettingsSidebar activeTab={activeTab} onChange={setActiveTab} />

          {/* Content */}
          <main className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
            <div key={activeTab} className="settings-content-enter min-w-0 space-y-6 overflow-x-hidden p-4 pb-safe-area-inset-bottom md:space-y-8 md:p-6">
              <Suspense fallback={<div role="status">{t('common:status.loading')}</div>}>
                {activeTab === 'appearance' && (
                  <AppearanceSettingsTab
                    projectSortOrder={projectSortOrder}
                    onProjectSortOrderChange={setProjectSortOrder}
                    codeEditorSettings={codeEditorSettings}
                    onCodeEditorWordWrapChange={(value) => updateCodeEditorSetting('wordWrap', value)}
                    onCodeEditorShowMinimapChange={(value) => updateCodeEditorSetting('showMinimap', value)}
                    onCodeEditorLineNumbersChange={(value) => updateCodeEditorSetting('lineNumbers', value)}
                    onCodeEditorFontSizeChange={(value) => updateCodeEditorSetting('fontSize', value)}
                  />
                )}

                {activeTab === 'ui' && <UiAdjustmentSettingsTab />}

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

export default Settings;
