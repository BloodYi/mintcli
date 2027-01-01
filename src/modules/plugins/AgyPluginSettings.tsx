import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, ExternalLink, Languages, Rocket, Shield, Workflow } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  AUTO_FREE_FREEPRO_ACCOUNT_ID,
  formatThinkTranslateAccountLabel,
  formatThinkTranslateAccountPoolStatus,
  isThinkTranslateFreeOrFreeProAccount,
  useAgyApiConnection,
  useAgyFastStatus,
  useArmorStatus,
  useThinkTranslateConfig,
} from '@/modules/antigravity';
import PluginToggle from '@/modules/plugins/PluginToggle';
import { Button } from '@/shared/ui';
import { useSetUiPreference, useUiPreferences } from '@/shared/context/UiPreferencesContext';

type AgyPluginRowProps = {
  icon: LucideIcon;
  title: string;
  description: string;
  version?: string | null;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
  children?: ReactNode;
};

function AgyPluginRow({ icon: Icon, title, description, version, checked, disabled, onChange, children }: AgyPluginRowProps) {
  return (
    <div className="px-3 py-3 sm:px-4">
      <div className="flex items-start gap-3">
        <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h5 className="text-sm font-medium text-foreground">{title}</h5>
            {version && <span className="rounded bg-muted px-1.5 text-xs text-muted-foreground">v{version}</span>}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
        <PluginToggle ariaLabel={title} checked={checked && !disabled} disabled={disabled} onChange={onChange} />
      </div>
      {children}
    </div>
  );
}

function PluginDetailsSummary({ children }: { children: ReactNode }) {
  return (
    <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
      <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
      {children}
    </summary>
  );
}

/** Used by the plugins tab to manage AGY features and their configuration above the installed plugin list. */
export default function AgyPluginSettings() {
  const { t } = useTranslation('settings', { keyPrefix: 'pluginSettings.agy' });
  const preferences = useUiPreferences();
  const setPreference = useSetUiPreference();
  const { usingApiConnection } = useAgyApiConnection();
  const armor = useArmorStatus();
  const fast = useAgyFastStatus();
  const translation = useThinkTranslateConfig(false);
  const lastNonPoolAccountRef = useRef('');
  const isAutoFreePool = translation.config.account_id === AUTO_FREE_FREEPRO_ACCOUNT_ID;
  const freePoolAccounts = translation.accounts.filter(isThinkTranslateFreeOrFreeProAccount);
  useEffect(() => {
    if (translation.config.account_id !== AUTO_FREE_FREEPRO_ACCOUNT_ID) {
      lastNonPoolAccountRef.current = translation.config.account_id;
    }
  }, [translation.config.account_id]);
  const armorBusy = armor.checking || armor.updating;
  const armorError = armor.error || armor.status?.last_error;
  const fastBusy = fast.checking || fast.updating;
  const fastError = fast.error || fast.status?.last_error;

  return (
    <section className="space-y-2" aria-labelledby="agy-plugins-heading">
      <h4 id="agy-plugins-heading" className="text-sm font-semibold text-foreground">{t('title')}</h4>
      <div className="divide-y divide-border rounded-lg border border-border bg-card">
        <AgyPluginRow
          icon={Shield}
          title={t('armor')}
          description={t('armorDescription')}
          version={armor.status?.installed_version || '4.0.1'}
          checked={preferences.agyArmor}
          onChange={(enabled) => setPreference('agyArmor', enabled)}
        >
          <div className="mt-2 space-y-2 pl-7">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="sm" disabled={armorBusy} onClick={() => void armor.checkUpdate()}>
                {t(armor.checking ? 'fastChecking' : 'fastCheckUpdate')}
              </Button>
              <Button type="button" size="sm" disabled={armorBusy} onClick={() => void armor.runUpdate(false)}>
                {t(armor.updating ? 'fastUpdating' : armor.status?.update_available ? 'fastUpdate' : 'fastSync')}
              </Button>
              <a
                href={armor.status?.repo_url || 'https://github.com/Minglink/Antigravity-jailbreak'}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                GitHub <ExternalLink aria-hidden="true" className="h-3 w-3" />
              </a>
            </div>
            {armor.message && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">{armor.message}</p>}
            {armorError && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{armorError}</p>}
          </div>
        </AgyPluginRow>
        {fast.status?.installed && (
          <AgyPluginRow
            icon={Rocket}
            title="agy-fast"
            description={usingApiConnection ? t('nativeAccountRequired') : t('fastDescription')}
            version={fast.status.installed_version}
            checked={preferences.agyFast}
            disabled={usingApiConnection}
            onChange={(enabled) => setPreference('agyFast', enabled)}
          >
            <div className="mt-2 space-y-2 pl-7">
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={fastBusy} onClick={() => void fast.checkUpdate()}>
                  {t(fast.checking ? 'fastChecking' : 'fastCheckUpdate')}
                </Button>
                <Button type="button" size="sm" disabled={fastBusy} onClick={() => void fast.runUpdate(false)}>
                  {t(fast.updating ? 'fastUpdating' : fast.status.update_available ? 'fastUpdate' : 'fastSync')}
                </Button>
                {fast.status.repo_url && (
                  <a
                    href={fast.status.repo_url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    GitHub <ExternalLink aria-hidden="true" className="h-3 w-3" />
                  </a>
                )}
              </div>
              {fast.message && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">{fast.message}</p>}
              {fastError && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{fastError}</p>}
            </div>
            <details className="group mt-2 pl-7">
              <PluginDetailsSummary>{t('fastSettings')}</PluginDetailsSummary>
              <div className="mt-3 space-y-3 rounded-md border border-border bg-background p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">{t('fastAutoUpdate')}</span>
                  <PluginToggle
                    ariaLabel={t('fastAutoUpdate')}
                    checked={fast.status.auto_update_enabled}
                    disabled={fastBusy}
                    onChange={() => void fast.toggleAutoUpdate()}
                  />
                </div>
                {fast.status.adapted_tools.length > 0 && (
                  <ul aria-label={t('fastTools')} className="flex flex-wrap gap-1">
                    {fast.status.adapted_tools.map((tool) => (
                      <li key={tool} className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{tool}</li>
                    ))}
                  </ul>
                )}
              </div>
            </details>
          </AgyPluginRow>
        )}
        <AgyPluginRow
          icon={Languages}
          title={t('translation')}
          description={t('translationDescription')}
          checked={preferences.agyThinkTranslate}
          onChange={(enabled) => {
            setPreference('agyThinkTranslate', enabled);
            if (enabled && !preferences.showThinking) setPreference('showThinking', true);
          }}
        >
          <details
            className="group mt-2 pl-7"
            onToggle={(event) => {
              if (event.currentTarget.open) void translation.refresh();
            }}
          >
            <PluginDetailsSummary>{t('translationSettings')}</PluginDetailsSummary>
            <div className="mt-3 space-y-3 rounded-md border border-border bg-background p-3">
              <div className="rounded-md border border-border/80 bg-muted/20 p-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-foreground">{t('translationAutoFreePoolSwitch')}</p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                      {t('translationAutoFreePoolDescription')}
                    </p>
                  </div>
                  <PluginToggle
                    ariaLabel={t('translationAutoFreePoolSwitch')}
                    checked={isAutoFreePool}
                    disabled={translation.loading || translation.saving}
                    onChange={(enabled) => {
                      void translation.saveConfig({
                        account_id: enabled ? AUTO_FREE_FREEPRO_ACCOUNT_ID : lastNonPoolAccountRef.current,
                      });
                    }}
                  />
                </div>
                {translation.accounts.length > 0 && (
                  <p className="mt-1.5 break-all text-[11px] text-muted-foreground">
                    {freePoolAccounts.length > 0
                      ? t('translationAutoFreePoolCount', {
                          count: freePoolAccounts.length,
                          accounts: freePoolAccounts.map((acc) => formatThinkTranslateAccountPoolStatus(acc)).join('、'),
                        })
                      : t('translationAutoFreePoolEmpty')}
                  </p>
                )}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <label htmlFor="agy-translation-account" className="text-xs text-muted-foreground">{t('translationAccount')}</label>
                  <select
                    id="agy-translation-account"
                    value={translation.config.account_id}
                    disabled={translation.loading || translation.saving}
                    onChange={(event) => void translation.saveConfig({ account_id: event.target.value })}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground disabled:opacity-60"
                  >
                    <option value="">{t('translationActiveAccount')}</option>
                    <option value={AUTO_FREE_FREEPRO_ACCOUNT_ID}>{t('translationAutoFreePool')}</option>
                    {translation.accounts.map((account) => (
                      <option key={account.id} value={account.id}>{formatThinkTranslateAccountLabel(account)}</option>
                    ))}
                  </select>
                </div>
                <div className="flex min-w-0 flex-col gap-1">
                  <label htmlFor="agy-translation-model" className="text-xs text-muted-foreground">{t('translationModel')}</label>
                  <select
                    id="agy-translation-model"
                    value={translation.config.model}
                    disabled={translation.loading || translation.saving}
                    onChange={(event) => void translation.saveConfig({ model: event.target.value })}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground disabled:opacity-60"
                  >
                    <option value="">{t('translationDefaultModel')}</option>
                    {translation.models.map((model) => (
                      <option key={model.id} value={model.id}>{model.name || model.id}</option>
                    ))}
                  </select>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={translation.loading || translation.saving}
                onClick={() => void translation.refresh()}
              >
                {t(translation.loading ? 'translationLoading' : 'translationRefresh')}
              </Button>
              {translation.message && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">{translation.message}</p>}
              {translation.error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{translation.error}</p>}
            </div>
          </details>
        </AgyPluginRow>
        <AgyPluginRow
          icon={Workflow}
          title="Claude → agy"
          description={usingApiConnection ? t('nativeAccountRequired') : t('claudeDescription')}
          checked={preferences.agyUseClaude}
          disabled={usingApiConnection}
          onChange={(enabled) => setPreference('agyUseClaude', enabled)}
        />
      </div>
    </section>
  );
}
