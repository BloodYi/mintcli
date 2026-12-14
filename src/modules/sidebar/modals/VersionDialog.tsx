import { ArrowUpRight, RefreshCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { useVersionCheck } from '@/modules/sidebar/hooks/useVersionCheck';
import { APP_COMMIT, APP_DISPLAY_VERSION } from '@/shared/constants';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';

type VersionDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  version: ReturnType<typeof useVersionCheck>;
};

/** Used by sidebar navigation on desktop and mobile to inspect and recheck the installed build. */
export function VersionDialog({ open, onOpenChange, version }: VersionDialogProps) {
  const { t } = useTranslation(['sidebar', 'common']);
  const checking = version.status === 'checking';
  const changes = version.updateAvailable
    ? `compare/${APP_COMMIT}...${version.latest}`
    : 'commits/main/';
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-labelledby="mint-version" className="max-h-[85dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto p-5">
        <div className="flex items-center justify-between">
          <DialogTitle id="mint-version" className="not-sr-only text-base font-semibold">{t('version.title')}</DialogTitle>
          <button type="button" className="grid h-11 w-11 place-items-center rounded-lg hover:bg-accent"
            aria-label={t('common:buttons.close')} onClick={() => onOpenChange(false)}><X size={18} /></button>
        </div>
        <dl className="my-3 space-y-3 rounded-xl bg-muted/60 p-4 text-sm">
          <div className="flex flex-wrap justify-between gap-2">
            <dt>{t('version.installed')}</dt>
            <dd className="font-mono">v{APP_DISPLAY_VERSION}{APP_COMMIT && ' · ' + APP_COMMIT.slice(0, 8)}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt>GitHub · main</dt><dd className="font-mono">{version.latest?.slice(0, 8) ?? '—'}</dd>
          </div>
        </dl>
        <p role="status" className="text-sm text-muted-foreground">{t(`version.${version.status}`)}</p>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <a className="inline-flex min-h-11 items-center gap-1 text-sm hover:underline"
            href={`https://github.com/BloodYi/mintcli/${changes}`} target="_blank" rel="noopener noreferrer">
            {t('version.changes')}<ArrowUpRight size={16} />
          </a>
          <button type="button" disabled={checking} onClick={() => void version.check()}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-primary px-4 text-sm text-primary-foreground disabled:opacity-60">
            <RefreshCw size={15} className={checking ? 'animate-spin' : ''} />{t('version.check')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
