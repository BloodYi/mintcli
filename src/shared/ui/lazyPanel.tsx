import { lazy, useEffect, useRef, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { Button } from '@/shared/ui/Button';

type PanelModule<Props> = { default: ComponentType<Props> };

/**
 * Like React's `lazy`, for the parts of the page that are downloaded when they are opened. React removes the whole
 * page when such a download fails; here a notice takes the place of the part, and opening the part again tries again.
 *
 * Used by every module that has parts which most page loads never show. It is not in the `@/shared/ui` barrel,
 * because it runs with the first screen and the barrel would bring all shared parts along.
 *
 * `openedFor` is for a part that stays mounted when the user leaves it. It tells from the props what the part is
 * open for, or nothing while it is hidden; a change counts as opening it again.
 */
export function lazyPanel<Props extends object>(
  load: () => Promise<PanelModule<Props>>,
  openedFor: (props: Props) => unknown = () => true,
): ComponentType<Props> {
  // It takes the props of the part. TypeScript cannot tell, because a part might also take a ref.
  const download = () => lazy(() => load().catch((error: unknown): PanelModule<Props> => {
    console.error('A part of the page could not be loaded:', error);
    return { default: PanelNotLoaded };
  })) as unknown as ComponentType<Props>;
  let Panel = download();

  function PanelNotLoaded(props: Props) {
    const { t } = useTranslation();
    // Lets the user go on without the part.
    const [isShown, setIsShown] = useState(true);
    // The part from a second download, for when it is opened again without having been unmounted.
    const [NextPanel, setNextPanel] = useState<ComponentType<Props> | null>(null);
    const opened = openedFor(props);
    const lastOpened = useRef(opened);
    useEffect(() => {
      if (!NextPanel && opened && opened !== lastOpened.current) setNextPanel(() => download());
      lastOpened.current = opened;
    }, [NextPanel, opened]);
    // React keeps the outcome of a download, so the next time the part is opened needs a new one.
    useEffect(() => () => { Panel = download(); }, []);
    if (NextPanel) return <NextPanel {...props} />;
    if (!isShown || !opened) return null;

    const close = () => {
      setIsShown(false);
      if ('onClose' in props && typeof props.onClose === 'function') props.onClose();
    };
    return (
      <div
        role="alert"
        className="fixed inset-x-4 bottom-4 z-[100] mx-auto flex max-w-md items-center gap-3 rounded-lg border border-border bg-card p-3 text-sm text-foreground shadow-lg"
      >
        <span className="min-w-0 flex-1">{t('common:messages.networkError')}</span>
        <Button size="sm" onClick={() => window.location.reload()}>{t('common:buttons.refresh')}</Button>
        <Button size="icon" variant="ghost" aria-label={t('common:buttons.close')} onClick={close}><X className="h-4 w-4" /></Button>
      </div>
    );
  }

  return function LazyPanel(props: Props) {
    // The download this opening belongs to. It must not change until the part is closed.
    const [OpenedPanel] = useState(() => Panel);
    return <OpenedPanel {...props} />;
  };
}
