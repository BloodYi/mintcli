import type { MouseEvent, ReactNode, Ref } from 'react';
import { Check } from 'lucide-react';

import { cn } from '@/shared/utils';
import type { ComposerMenuAnchor } from '@/shared/types';

/**
 * Shared shell for the composer popovers so that they share one surface, one
 * heading style and one row style.
 *
 * Used by chat's ComposerMoreMenu, ComposerPermissionMenu and ScheduleMessagePopover.
 */
export function ComposerMenuSurface({
  anchor,
  menuRef,
  ariaLabel,
  isFullWidth = false,
  children,
}: {
  anchor: ComposerMenuAnchor;
  menuRef: Ref<HTMLDivElement>;
  ariaLabel: string;
  /** As wide as the anchor allows instead of as its content needs, for popovers lined up with the left edge of their button. */
  isFullWidth?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      className="fixed z-[100] min-w-[min(12rem,calc(100vw-16px))] overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-xl"
      style={{
        right: anchor.right,
        bottom: anchor.bottom,
        maxHeight: anchor.maxHeight,
        maxWidth: anchor.maxWidth,
        width: isFullWidth ? anchor.maxWidth : undefined,
      }}
    >
      {children}
    </div>
  );
}

/** Used by chat's ComposerModelMenu, ComposerPermissionMenu and ScheduleMessagePopover to label a section of the popover. */
export function ComposerMenuHeading({ children }: { children: ReactNode }) {
  return (
    <p className="px-2.5 pb-1 pt-1.5 text-[11px] font-medium text-muted-foreground">{children}</p>
  );
}

/** Used by chat's ComposerModelMenu, ComposerMoreMenu and ScheduleMessagePopover to divide their sections. */
export function ComposerMenuSeparator() {
  return <div className="my-1 h-px bg-border" aria-hidden />;
}

/** Used by chat's ComposerModelMenu, ComposerMoreMenu, ComposerPermissionMenu and ScheduleMessagePopover to render one row, a choice with its checked state or an action. */
export function ComposerMenuItem({
  label,
  description,
  icon,
  isSelected,
  onSelect,
  onMouseEnter,
  isDisabled = false,
  role = 'menuitemradio',
  ariaHaspopup,
  ariaExpanded,
  trailing,
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  isSelected: boolean;
  onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
  onMouseEnter?: (event: MouseEvent<HTMLButtonElement>) => void;
  isDisabled?: boolean;
  role?: 'menuitemradio' | 'menuitem' | 'menuitemcheckbox';
  ariaHaspopup?: 'menu';
  ariaExpanded?: boolean;
  trailing?: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={role === 'menuitem' ? undefined : isSelected}
      disabled={isDisabled}
      aria-haspopup={ariaHaspopup}
      aria-expanded={ariaExpanded}
      onClick={onSelect}
      onMouseEnter={onMouseEnter}
      className={cn(
        'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors',
        'hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-45',
        isSelected ? 'text-foreground' : 'text-foreground/90',
        className,
      )}
    >
      {icon && <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block truncate leading-5">{label}</span>
        {description && (
          <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">{description}</span>
        )}
      </span>
      <span className="mt-0.5 flex min-h-4 min-w-4 shrink-0 items-center justify-end gap-1">
        {trailing ?? (isSelected ? <Check className="h-3.5 w-3.5 text-foreground" /> : null)}
      </span>
    </button>
  );
}
