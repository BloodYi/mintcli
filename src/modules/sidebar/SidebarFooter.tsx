import { Settings, AlertTriangle } from 'lucide-react';
import type { TFunction } from 'i18next';

import { UsageShortcuts } from '@/modules/sidebar/UsageShortcuts';
import SidebarHostPressureWarning from '@/modules/sidebar/SidebarHostPressureWarning';
import { preloadSettingsDialog } from '@/modules/sidebar/utils/settingsLoader';

type SidebarFooterProps = {
  updateAvailable: boolean;
  restartRequired: boolean;
  currentVersion: string;
  onShowVersionModal: () => void;
  onShowSettings: () => void;
  t: TFunction;
};

/** Used by SidebarContent for settings and the installed mintcli version. */
export default function SidebarFooter({ updateAvailable, onShowVersionModal, restartRequired, currentVersion, onShowSettings, t }: SidebarFooterProps) {
  return <div className="flex-shrink-0" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0)' }}>
    <div className="nav-divider" />
    <div className="pt-2">
      <SidebarHostPressureWarning />
    </div>
    {restartRequired && <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-amber-600"><AlertTriangle className="h-4 w-4" />{t('version.restartRequired')}</div>}
    <div className="px-3 py-2">
      <UsageShortcuts />
      <button type="button" onPointerEnter={preloadSettingsDialog}
        onFocus={preloadSettingsDialog}
        onClick={onShowSettings} className="flex min-h-10 w-full items-center gap-2 rounded-lg px-2.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"><Settings className="h-4 w-4" />{t('actions.settings')}</button>
    </div>
    <button type="button" onClick={onShowVersionModal} aria-haspopup="dialog"
      className="flex min-h-11 w-full flex-wrap items-center justify-between gap-1 px-5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
      <span>mintcli v{currentVersion}</span>
      <span className={updateAvailable ? 'rounded-full bg-primary/10 px-2 py-1 font-medium text-primary' : ''}>
        {t(updateAvailable ? 'version.updateAvailable' : 'version.check')}
      </span>
    </button>
  </div>;
}
