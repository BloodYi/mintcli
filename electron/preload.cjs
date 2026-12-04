const { contextBridge, ipcRenderer } = require('electron');

/** The bundled launcher and a local mintcli server get the desktop bridges. */
function isAppOrigin(location) {
  if (location.protocol === 'file:') return true;

  return location.protocol === 'http:'
    && (location.hostname === '127.0.0.1' || location.hostname === 'localhost');
}

function onDesktopStateUpdated(callback) {
  const listener = (_event, state) => callback(state);
  ipcRenderer.on('mintcli-desktop:state-updated', listener);
  return () => {
    ipcRenderer.removeListener('mintcli-desktop:state-updated', listener);
  };
}

if (isAppOrigin(window.location)) {
  contextBridge.exposeInMainWorld('mintcliDesktopNotifications', {
    getState: () => ipcRenderer.invoke('mintcli-desktop:get-state'),
    update: (settings) => ipcRenderer.invoke('mintcli-desktop:update-desktop-notifications', settings),
    onStateUpdated: onDesktopStateUpdated,
  });
}

if (window.location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('mintcliDesktop', {
    connectCloud: () => ipcRenderer.invoke('mintcli-desktop:connect-cloud'),
    disconnectCloud: () => ipcRenderer.invoke('mintcli-desktop:disconnect-cloud'),
    copyDiagnostics: () => ipcRenderer.invoke('mintcli-desktop:copy-diagnostics'),
    copyLocalWebUrl: () => ipcRenderer.invoke('mintcli-desktop:copy-local-web-url'),
    getState: () => ipcRenderer.invoke('mintcli-desktop:get-state'),
    openCloudDashboard: () => ipcRenderer.invoke('mintcli-desktop:open-cloud-dashboard'),
    openEnvironment: (environmentId) => ipcRenderer.invoke('mintcli-desktop:open-environment', environmentId),
    runActiveEnvironmentAction: (action) => ipcRenderer.invoke('mintcli-desktop:run-active-environment-action', action),
    openLocal: () => ipcRenderer.invoke('mintcli-desktop:open-local'),
    openLocalWebUi: () => ipcRenderer.invoke('mintcli-desktop:open-local-web-ui'),
    refreshEnvironments: () => ipcRenderer.invoke('mintcli-desktop:refresh-environments'),
    refreshActiveTab: () => ipcRenderer.invoke('mintcli-desktop:reload-active-tab'),
    showEnvironmentPicker: () => ipcRenderer.invoke('mintcli-desktop:show-environment-picker'),
    showLauncher: () => ipcRenderer.invoke('mintcli-desktop:show-launcher'),
    showLocalSettings: () => ipcRenderer.invoke('mintcli-desktop:show-local-settings'),
    showDesktopSettings: () => ipcRenderer.invoke('mintcli-desktop:show-desktop-settings'),
    closeSettingsWindow: () => ipcRenderer.invoke('mintcli-desktop:close-settings-window'),
    showActiveEnvironmentActionsMenu: () => ipcRenderer.invoke('mintcli-desktop:show-active-environment-actions-menu'),
    showEnvironmentActionsMenu: (environmentId) => ipcRenderer.invoke('mintcli-desktop:show-environment-actions-menu', environmentId),
    switchTab: (tabId) => ipcRenderer.invoke('mintcli-desktop:switch-tab', tabId),
    closeTab: (tabId) => ipcRenderer.invoke('mintcli-desktop:close-tab', tabId),
    updateSetting: (key, value) => ipcRenderer.invoke('mintcli-desktop:update-setting', key, value),
    onStateUpdated: onDesktopStateUpdated,
    onLauncherCommand: (callback) => {
      ipcRenderer.on('mintcli-desktop:launcher-command', (_event, command) => callback(command));
    },
  });
}
