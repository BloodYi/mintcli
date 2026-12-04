import { useCallback, useLayoutEffect, useState } from 'react';
import type { RefObject } from 'react';

/**
 * Marks a label inside the composer controls that may be cut short with an
 * ellipsis to keep the footer on one row: the model menu's model name and the
 * monitor button's returned model.
 */
export const COMPOSER_SHRINK_ATTR = 'data-composer-shrink';
const SHRINK_SELECTOR = `[${COMPOSER_SHRINK_ATTR}]`;

/** Narrowest a shortened label may get: a couple of letters and the ellipsis. */
const LABEL_MIN_WIDTH = 24;

/** Space kept between the left-hand tools and the controls on a shared row (`gap-x-2`). */
export const COMPOSER_ROW_GAP = 8;

const FIT_EPSILON = 0.5;

const hasBox = (element: Element) => element.getClientRects().length > 0;

/**
 * Width the shortened labels inside `root` hide behind their ellipsis. Added
 * back by usePermissionNameFit, so a controls group squeezed to fit still
 * measures as wide as its content wants to be.
 */
export function hiddenLabelWidth(root: Element): number {
  let hidden = 0;
  root.querySelectorAll<HTMLElement>(SHRINK_SELECTOR).forEach((label) => {
    hidden += Math.max(0, label.scrollWidth - label.clientWidth);
  });
  return hidden;
}

/** Watches every shortenable label under `root`; observing one twice is a no-op. */
export function observeShrinkLabels(observer: ResizeObserver, root: Element): void {
  root.querySelectorAll(SHRINK_SELECTOR).forEach((label) => observer.observe(label));
}

/** The controls' width with every shortenable label cut down as far as it may go. */
function minimumControlsWidth(controls: HTMLElement): number {
  const children = Array.from(controls.children).filter(hasBox);
  const gap = parseFloat(getComputedStyle(controls).columnGap) || 0;
  let width = gap * Math.max(0, children.length - 1);
  for (const child of children) {
    width += child.getBoundingClientRect().width;
  }
  controls.querySelectorAll<HTMLElement>(SHRINK_SELECTOR).forEach((label) => {
    if (!hasBox(label)) return;
    width -= label.getBoundingClientRect().width - Math.min(LABEL_MIN_WIDTH, label.scrollWidth);
  });
  return width;
}

/**
 * - `one-row`: tools and controls share the row, labels shortened as needed.
 * - `own-row`: the controls drop below the tools but stay on a single row of
 *   their own, labels shortened as needed.
 * - `wrap`: even that is too narrow; the controls wrap freely.
 */
export type ComposerRowLayout = 'one-row' | 'own-row' | 'wrap';

/**
 * How ChatComposer's footer lays out its left-hand tools and its controls.
 * Decided from the footer's own width, not the viewport, so a docked editor or
 * an open sidebar counts.
 */
export function useComposerRowFit(
  footerRef: RefObject<HTMLDivElement | null>,
  controlsRef: RefObject<HTMLDivElement | null>,
  /** False while the footer is not rendered; observing restarts when it comes back. */
  active: boolean,
): ComposerRowLayout {
  const [layout, setLayout] = useState<ComposerRowLayout>('one-row');

  const measure = useCallback(() => {
    const footer = footerRef.current;
    const controls = controlsRef.current;
    const tools = footer?.querySelector<HTMLElement>(':scope > [data-slot="prompt-input-tools"]');
    if (!footer || !controls || !tools) {
      return;
    }
    const style = getComputedStyle(footer);
    const room = footer.clientWidth
      - (parseFloat(style.paddingLeft) || 0)
      - (parseFloat(style.paddingRight) || 0);
    // A composer in a hidden tab measures zero: keep its last decision.
    if (room <= 0) {
      return;
    }
    const controlsMin = minimumControlsWidth(controls);
    const toolsWidth = tools.getBoundingClientRect().width;
    setLayout(
      toolsWidth + COMPOSER_ROW_GAP + controlsMin <= room + FIT_EPSILON
        ? 'one-row'
        : controlsMin <= room + FIT_EPSILON
          ? 'own-row'
          : 'wrap',
    );
  }, [footerRef, controlsRef]);

  useLayoutEffect(() => {
    if (!active) {
      return;
    }
    measure();
    const footer = footerRef.current;
    const controls = controlsRef.current;
    if (!footer || !controls || typeof ResizeObserver === 'undefined') {
      return;
    }
    // Labels squeezed on a shared row change size when anything beside them
    // grows (a longer speed, Fast mode appearing), even though the footer,
    // the tools and the controls group keep theirs.
    const observer = new ResizeObserver(() => {
      observeShrinkLabels(observer, controls);
      measure();
    });
    observer.observe(footer);
    observer.observe(controls);
    const tools = footer.querySelector(':scope > [data-slot="prompt-input-tools"]');
    if (tools) observer.observe(tools);
    observeShrinkLabels(observer, controls);
    return () => observer.disconnect();
  }, [active, measure, footerRef, controlsRef]);

  return layout;
}
