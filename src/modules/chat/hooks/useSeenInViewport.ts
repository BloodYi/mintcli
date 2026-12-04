import * as React from 'react';

/**
 * Used by chat's auto-translation to translate only what the reader has
 * scrolled near, so opening a long history does not translate every turn.
 *
 * Latches: once the element has come within `rootMargin` of the viewport the
 * hook keeps returning true. Without IntersectionObserver it reports true.
 */
export function useSeenInViewport<T extends Element>(
  ref: React.RefObject<T | null>,
  enabled: boolean,
  rootMargin = '300px 0px',
): boolean {
  const [seen, setSeen] = React.useState(false);

  React.useEffect(() => {
    if (!enabled || seen) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return undefined;
    }
    const element = ref.current;
    if (!element) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setSeen(true);
          observer.disconnect();
        }
      },
      { rootMargin },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, ref, rootMargin, seen]);

  return seen;
}
