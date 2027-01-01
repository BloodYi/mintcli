import type { ReactNode } from 'react';

import { cn } from '@/shared/utils';

type SettingsRowProps = {
  label: string;
  description?: string;
  children: ReactNode;
  className?: string;
  wideControl?: boolean;
};

/** Used by the settings module's tabs to lay out one labelled setting and its control. */
export default function SettingsRow({ label, description, children, className, wideControl }: SettingsRowProps) {
  return (
    <div data-setting-label={label} className={cn('settings-row', wideControl && 'settings-row-wide', className)}>
      <div className="settings-row-copy">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {description && (
          <div className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</div>
        )}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}
