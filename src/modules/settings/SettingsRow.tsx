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
    <div className={cn('flex flex-wrap items-center justify-between gap-3 p-4', className)}>
      <div className="min-w-0 flex-1 basis-44">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {description && (
          <div className="mt-0.5 text-sm text-muted-foreground">{description}</div>
        )}
      </div>
      <div className={cn('min-w-0 max-w-full', wideControl && 'w-full sm:w-auto')}>{children}</div>
    </div>
  );
}
