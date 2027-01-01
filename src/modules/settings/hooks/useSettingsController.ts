import { useCallback, useEffect, useRef, useState } from 'react';

import { useTheme } from '@/shared/context/ThemeContext';
import { api } from '@/shared/api';
import { SETTINGS_MAIN_TABS } from '@/shared/constants';
import { setNotificationSoundEnabled } from '@/shared/utils';
import {
  readCodeEditorSettings,
  writeCodeEditorSettings,
} from '@/shared/codeEditorSettings';
import {
  readUserPreference,
  writeUserPreferences,
} from '@/shared/userSettings';
import { useProviderAuthStatus } from '@/modules/provider-auth';
import type { AgentProvider, ClaudePermissionsState, CodeEditorSettingsState, CodexPermissionMode, CursorPermissionsState, NotificationPreferencesState, ProjectSortOrder, SettingsMainTab } from '@/shared/types';

const DEFAULT_CURSOR_PERMISSIONS: CursorPermissionsState = {
  allowedCommands: [],
  disallowedCommands: [],
  skipPermissions: false,
};

type ThemeContextValue = {
  isDarkMode: boolean;
  toggleDarkMode: () => void;
};

type UseSettingsControllerArgs = {
  isOpen: boolean;
  initialTab: string;
  detailVisible?: boolean;
};

type ClaudeSettingsStorage = {
  allowedTools?: string[];
  disallowedTools?: string[];
  skipPermissions?: boolean;
  projectSortOrder?: ProjectSortOrder;
};

type CursorSettingsStorage = {
  allowedCommands?: string[];
  disallowedCommands?: string[];
  skipPermissions?: boolean;
};

type CodexSettingsStorage = {
  permissionMode?: CodexPermissionMode;
};

type NotificationPreferencesResponse = {
  success?: boolean;
  preferences?: NotificationPreferencesState;
};

type ActiveLoginProvider = AgentProvider | '';

const normalizeMainTab = (tab: string): SettingsMainTab => {
  // Existing deep links to the old layout panel still reach Appearance.
  if (tab === 'ui' || tab === 'appearance:preferences') return 'appearance';
  return SETTINGS_MAIN_TABS.find(({ id }) => id === tab)?.id ?? 'agents';
};

const toCodexPermissionMode = (value: unknown): CodexPermissionMode => {
  if (value === 'acceptEdits' || value === 'bypassPermissions') {
    return value;
  }

  return 'default';
};

const toResponseJson = async <T>(response: Response): Promise<T> => response.json() as Promise<T>;

const createEmptyClaudePermissions = (): ClaudePermissionsState => ({
  allowedTools: [],
  disallowedTools: [],
  skipPermissions: false,
});

const createEmptyCursorPermissions = (): CursorPermissionsState => ({
  ...DEFAULT_CURSOR_PERMISSIONS,
});

const createDefaultNotificationPreferences = (): NotificationPreferencesState => ({
  channels: {
    inApp: true,
    webPush: false,
    desktop: false,
    sound: true,
  },
  events: {
    actionRequired: true,
    stop: true,
    error: true,
  },
});

const normalizeNotificationPreferences = (
  preferences?: Partial<NotificationPreferencesState> | null,
): NotificationPreferencesState => {
  const defaults = createDefaultNotificationPreferences();

  return {
    channels: {
      inApp: preferences?.channels?.inApp ?? defaults.channels.inApp,
      webPush: preferences?.channels?.webPush ?? defaults.channels.webPush,
      desktop: preferences?.channels?.desktop ?? defaults.channels.desktop,
      sound: preferences?.channels?.sound ?? defaults.channels.sound,
    },
    events: {
      actionRequired: preferences?.events?.actionRequired ?? defaults.events.actionRequired,
      stop: preferences?.events?.stop ?? defaults.events.stop,
      error: preferences?.events?.error ?? defaults.events.error,
    },
  };
};

export function useSettingsController({ isOpen, initialTab, detailVisible = true }: UseSettingsControllerArgs) {
  const { isDarkMode, toggleDarkMode } = useTheme() as ThemeContextValue;
  // Only edits may schedule writes. A late notification read must never undo an edit.
  const dirty = useRef({ local: false, notifications: false });
  const notificationEdited = useRef(false);

  const [activeTab, setActiveTab] = useState<SettingsMainTab>(() => normalizeMainTab(initialTab));
  const [saveStatus, setSaveStatus] = useState<'success' | 'error' | null>(null);
  const [projectSortOrder, setProjectSortOrder] = useState<ProjectSortOrder>('name');
  const [codeEditorSettings, setCodeEditorSettings] = useState<CodeEditorSettingsState>(() => (
    readCodeEditorSettings()
  ));

  const [claudePermissions, setClaudePermissions] = useState<ClaudePermissionsState>(() => (
    createEmptyClaudePermissions()
  ));
  const [cursorPermissions, setCursorPermissions] = useState<CursorPermissionsState>(() => (
    createEmptyCursorPermissions()
  ));
  const [notificationPreferences, setNotificationPreferences] = useState<NotificationPreferencesState>(() => (
    createDefaultNotificationPreferences()
  ));
  const [codexPermissionMode, setCodexPermissionMode] = useState<CodexPermissionMode>('default');

  const [showLoginModal, setShowLoginModal] = useState(false);
  const [loginProvider, setLoginProvider] = useState<ActiveLoginProvider>('');
  const {
    providerAuthStatus,
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  } = useProviderAuthStatus();

  const loadSettings = useCallback(async () => {
    try {
      const savedClaudeSettings = readUserPreference<ClaudeSettingsStorage>('claudePermissions', {});
      setClaudePermissions({
        allowedTools: savedClaudeSettings.allowedTools || [],
        disallowedTools: savedClaudeSettings.disallowedTools || [],
        skipPermissions: Boolean(savedClaudeSettings.skipPermissions),
      });
      setProjectSortOrder(readUserPreference<ProjectSortOrder>('projectSortOrder', 'name') === 'date' ? 'date' : 'name');

      const savedCursorSettings = readUserPreference<CursorSettingsStorage>('cursorPermissions', {});
      setCursorPermissions({
        allowedCommands: savedCursorSettings.allowedCommands || [],
        disallowedCommands: savedCursorSettings.disallowedCommands || [],
        skipPermissions: Boolean(savedCursorSettings.skipPermissions),
      });

      const savedCodexSettings = readUserPreference<CodexSettingsStorage>('codexPermissions', {});
      setCodexPermissionMode(toCodexPermissionMode(savedCodexSettings.permissionMode));

      const response = await api.settings.notificationPreferences();
      if (!response.ok) return;
      const data = await toResponseJson<NotificationPreferencesResponse>(response);
      if (!notificationEdited.current && data.success && data.preferences) {
        setNotificationPreferences(normalizeNotificationPreferences(data.preferences));
      }
    } catch (error) {
      console.error('Error loading settings:', error);
    }
  }, []);

  const openLoginForProvider = useCallback((provider: AgentProvider) => {
    setLoginProvider(provider);
    setShowLoginModal(true);
  }, []);

  const handleLoginComplete = useCallback((exitCode: number) => {
    if (!loginProvider) {
      return;
    }

    void (async () => {
      const authStatus = await checkProviderAuthStatus(loginProvider);

      if (exitCode !== 0) {
        console.warn(`Login process exited with code ${exitCode}; refreshing auth status before setting save status.`);
      }

      setSaveStatus(authStatus.authenticated ? 'success' : 'error');
    })();
  }, [checkProviderAuthStatus, loginProvider]);

  const saveSettings = useCallback(async () => {
    try {
      const changes = dirty.current;
      dirty.current = { local: false, notifications: false };
      if (changes.local) {
        writeUserPreferences({
          claudePermissions,
          projectSortOrder,
          cursorPermissions,
          codexPermissions: { permissionMode: codexPermissionMode },
        });
      }
      if (changes.notifications) {
        setSaveStatus(null);
        const response = await api.settings.saveNotificationPreferences(notificationPreferences);
        if (!response.ok) throw new Error('Failed to save notification preferences');
        setSaveStatus('success');
      }
    } catch (error) {
      console.error('Error saving settings:', error);
      setSaveStatus('error');
    }
  }, [
    claudePermissions,
    cursorPermissions,
    codexPermissionMode,
    notificationPreferences,
    projectSortOrder,
  ]);

  // Persist on the user's edit rather than in an effect keyed on the settings
  // object. The effect form also ran on mount, so merely opening this dialog
  // rewrote all four keys — which reset the editor's font size for anyone who
  // had never changed it.
  //
  // The other three keys are merged from storage rather than from the rendered
  // state, so two edits landing in one React batch cannot write the second one
  // on top of a pre-first-edit snapshot. Storage is the newest value because
  // this is the only writer that can be behind — the editor's own wordWrap
  // mirror in useCodeEditorSettings only ever writes back what it just read.
  const updateCodeEditorSetting = useCallback(
    <K extends keyof CodeEditorSettingsState>(key: K, value: CodeEditorSettingsState[K]) => {
      const next = { ...readCodeEditorSettings(), [key]: value };
      setCodeEditorSettings(next);
      writeCodeEditorSettings(next);
    },
    [],
  );

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    setActiveTab(normalizeMainTab(initialTab));
    void loadSettings();
  }, [initialTab, isOpen, loadSettings]);

  // A direct link to appearance or another tab needs no CLI status requests.
  const checkedProviders = useRef(false);
  useEffect(() => {
    if (!isOpen) {
      checkedProviders.current = false;
    } else if (detailVisible && activeTab === 'agents' && !checkedProviders.current) {
      checkedProviders.current = true;
      void refreshProviderAuthStatuses();
    }
  }, [activeTab, detailVisible, isOpen, refreshProviderAuthStatuses]);

  useEffect(() => {
    setNotificationSoundEnabled(notificationPreferences.channels.sound);
  }, [notificationPreferences.channels.sound]);

  // Keep the latest committed edit available for a close before the debounce expires.
  const pendingSave = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    if (!dirty.current.local && !dirty.current.notifications) return;
    pendingSave.current = saveSettings;
    const timer = window.setTimeout(() => {
      pendingSave.current = null;
      void saveSettings();
    }, 500);
    return () => window.clearTimeout(timer);
  }, [saveSettings]);

  useEffect(() => () => {
    void pendingSave.current?.();
    pendingSave.current = null;
  }, []);

  // Keep failed saves visible until the next attempt.
  useEffect(() => {
    if (saveStatus !== 'success') {
      return;
    }

    const timer = window.setTimeout(() => setSaveStatus(null), 2000);
    return () => window.clearTimeout(timer);
  }, [saveStatus]);

  function editPreference<T>(setValue: (value: T) => void) {
    return (value: T) => {
      dirty.current.local = true;
      setValue(value);
    };
  }

  return {
    activeTab,
    setActiveTab,
    isDarkMode,
    toggleDarkMode,
    saveStatus,
    projectSortOrder,
    setProjectSortOrder: editPreference(setProjectSortOrder),
    codeEditorSettings,
    updateCodeEditorSetting,
    claudePermissions,
    setClaudePermissions: editPreference(setClaudePermissions),
    cursorPermissions,
    setCursorPermissions: editPreference(setCursorPermissions),
    notificationPreferences,
    setNotificationPreferences: (value: Parameters<typeof setNotificationPreferences>[0]) => {
      notificationEdited.current = true;
      dirty.current.notifications = true;
      setNotificationPreferences(value);
    },
    codexPermissionMode,
    setCodexPermissionMode: editPreference(setCodexPermissionMode),
    providerAuthStatus,
    openLoginForProvider,
    showLoginModal,
    setShowLoginModal,
    loginProvider,
    handleLoginComplete,
  };
}
