import { Cable, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { APP_VERSION } from '@/shared/constants';
import { LLMProviderLogo } from '@/shared/ui';
import { formatAppVersion } from '@/shared/utils';

const TOOLS = [
  ['claude', 'Claude Code'], ['codex', 'Codex'], ['cursor', 'Cursor'],
  ['opencode', 'OpenCode'], ['antigravity', 'Antigravity'],
] as const;

/** About identifies MintCLI as a CLI collection and links to the repository's license and attribution. */
export default function AboutTab() {
  const { t } = useTranslation('settings');
  return (
    <div className="settings-stack">
      <section className="settings-about-hero">
        <img src={`${import.meta.env.BASE_URL}logo-128.png`} width="54" height="54" alt="" />
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-2xl font-semibold tracking-tight">MintCLI</h3>
          <span className="rounded-full border border-border bg-card/80 px-2 py-0.5 text-xs text-muted-foreground">
            v{formatAppVersion(APP_VERSION)}
          </span>
        </div>
        <p className="text-sm leading-relaxed">{t('about.description')}</p>
      </section>
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">{t('about.tools')}</h3>
        <ul className="settings-about-tools">
          {TOOLS.map(([id, name]) => (
            <li key={id}><LLMProviderLogo provider={id} className="h-5 w-5 shrink-0" />{name}</li>
          ))}
          <li><Cable size={20} aria-hidden />{t('about.api')}</li>
        </ul>
      </section>
      <footer className="flex flex-wrap gap-x-5 gap-y-3 border-t border-border pt-4 text-xs text-muted-foreground">
        {[
          ['https://github.com/BloodYi/mintcli', t('about.source')],
          ['https://github.com/BloodYi/mintcli/blob/main/LICENSE', 'AGPL-3.0-or-later'],
          ['https://github.com/BloodYi/mintcli/blob/main/NOTICE', t('about.notices')],
        ].map(([href, label]) => (
          <a key={href} href={href} className="inline-flex items-center gap-1 hover:underline" target="_blank" rel="noreferrer">
            {label}<ExternalLink size={12} aria-hidden />
          </a>
        ))}
      </footer>
    </div>
  );
}
