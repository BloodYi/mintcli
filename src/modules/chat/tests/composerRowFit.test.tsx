import assert from 'node:assert/strict';

import { act, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, test, vi } from 'vitest';

import { PromptInputFooter, PromptInputTools } from '@/modules/chat/composer/PromptInput';
import { hiddenLabelWidth, useComposerRowFit } from '@/modules/chat/hooks/useComposerRowFit';

/**
 * The composer's left-hand tools sat a row above its controls whenever the
 * controls did not fit beside them at full width, which looked misaligned.
 * They now share the row while the controls fit with their model labels
 * shortened, and only drop to a row of their own below that.
 */

// Real widths for Claude in the user's composer: 220px of tools, and controls
// of schedule (32), model menu (189, of which 140 is its label), monitor
// button (236, of which 128 is its label), permission icon (32) and send (40).
const layout = { room: 842, tools: 220 };
const WIDTHS: Record<string, number> = { schedule: 32, model: 189, monitor: 236, permission: 32, send: 40 };
const LABELS: Record<string, number> = { 'model-label': 140, 'monitor-label': 128 };

const observers = new Set<{ callback: () => void }>();

const stubLayout = () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    if (this.matches('[data-slot="prompt-input-footer"]')) return layout.room;
    return LABELS[(this as HTMLElement).dataset.testid ?? ''] ?? 0;
  });
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    return LABELS[(this as HTMLElement).dataset.testid ?? ''] ?? 0;
  });
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const id = (this as HTMLElement).dataset.testid ?? '';
    const width = this.matches('[data-slot="prompt-input-tools"]')
      ? layout.tools
      : WIDTHS[id] ?? LABELS[id] ?? 0;
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: 32, width, height: 32, toJSON: () => ({}) };
  });
  vi.stubGlobal('ResizeObserver', class {
    callback: () => void;
    constructor(callback: () => void) {
      this.callback = callback;
    }
    observe() {
      observers.add(this);
    }
    disconnect() {
      observers.delete(this);
    }
  });
};

const resize = (changes: Partial<typeof layout>) => {
  act(() => {
    Object.assign(layout, changes);
    for (const observer of [...observers]) observer.callback();
  });
};

function Footer() {
  const footerRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const fit = useComposerRowFit(footerRef, controlsRef, true);
  return (
    <PromptInputFooter ref={footerRef} data-layout={fit}>
      <PromptInputTools />
      <div ref={controlsRef}>
        <button data-testid="schedule" />
        <button data-testid="model"><span data-testid="model-label" data-composer-shrink="" /></button>
        <span data-testid="monitor"><span data-testid="monitor-label" data-composer-shrink="" /></span>
        <button data-testid="permission" />
        <button data-testid="send" />
      </div>
    </PromptInputFooter>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  observers.clear();
  Object.assign(layout, { room: 842, tools: 220 });
});

test('tools and controls share one row while the controls fit beside the tools with shortened labels', () => {
  stubLayout();
  const { container } = render(<Footer />);
  const footer = container.querySelector('[data-slot="prompt-input-footer"]')!;
  // 220 + 8 + 529 (controls with both labels at full width): fits outright.
  assert.equal(footer.getAttribute('data-layout'), 'one-row');

  // 1040px window: 694px. The labels can give up 140-24 and 128-24 = 220px,
  // so the controls need 309px beside 228px of tools.
  resize({ room: 694 });
  assert.equal(footer.getAttribute('data-layout'), 'one-row');

  // 537px is exactly tools + gap + shortest controls.
  resize({ room: 537 });
  assert.equal(footer.getAttribute('data-layout'), 'one-row');
});

test('controls get a single row of their own when they no longer fit beside the tools', () => {
  stubLayout();
  layout.room = 536;
  const { container } = render(<Footer />);
  const footer = container.querySelector('[data-slot="prompt-input-footer"]')!;
  assert.equal(footer.getAttribute('data-layout'), 'own-row');

  // Narrower than even the shortest controls: they wrap freely as before.
  resize({ room: 300 });
  assert.equal(footer.getAttribute('data-layout'), 'wrap');

  resize({ room: 842 });
  assert.equal(footer.getAttribute('data-layout'), 'one-row');
});

test('a shortened label reports the width its ellipsis hides', () => {
  stubLayout();
  const { container } = render(<Footer />);
  const controls = container.querySelector('[data-slot="prompt-input-footer"] > div:last-child')!;
  assert.equal(hiddenLabelWidth(controls), 0);

  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    return (LABELS[(this as HTMLElement).dataset.testid ?? ''] ?? 0) + 30;
  });
  assert.equal(hiddenLabelWidth(controls), 60);
});
