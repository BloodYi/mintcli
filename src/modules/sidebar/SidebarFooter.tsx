import { AlertTriangle, Info, Settings } from 'lucide-react';
import type { TFunction } from 'i18next';

import { UsageShortcuts } from '@/modules/sidebar/UsageShortcuts';
import SidebarHostPressureWarning from '@/modules/sidebar/SidebarHostPressureWarning';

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
  const versionAction = t(updateAvailable ? 'version.updateAvailable' : 'version.check');
  return <div className="flex-shrink-0" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0)' }}>
    <div className="nav-divider" />
    <div className="sidebar-notices pt-2">
      <SidebarHostPressureWarning />
      {restartRequired && <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-amber-600"><AlertTriangle className="h-4 w-4 shrink-0" />{t('version.restartRequired')}</div>}
    </div>
    <div className="sidebar-actions">
      <div className="sidebar-shortcuts px-3 py-2">
        <UsageShortcuts />
        <button type="button" onClick={onShowSettings} aria-label={t('actions.settings')} title={t('actions.settings')}
          className="sidebar-settings flex min-h-10 w-full items-center gap-2 rounded-lg px-2.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground">
          <Settings className="h-4 w-4 shrink-0" /><span className="truncate">{t('actions.settings')}</span>
        </button>
      </div>
      <button type="button" onClick={onShowVersionModal} aria-haspopup="dialog"
        aria-label={`mintcli v${currentVersion} · ${versionAction}`} title={`mintcli v${currentVersion} · ${versionAction}`}
        className="sidebar-version flex min-h-11 w-full flex-wrap items-center justify-between gap-1 px-5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
        <Info aria-hidden className={updateAvailable ? 'hidden text-primary' : 'hidden'} size={18} />
        <span>mintcli v{currentVersion}</span>
        <span className={updateAvailable ? 'rounded-full bg-primary/10 px-2 py-1 font-medium text-primary' : ''}>
          {versionAction}
        </span>
      </button>
    </div>
  </div>;
}
