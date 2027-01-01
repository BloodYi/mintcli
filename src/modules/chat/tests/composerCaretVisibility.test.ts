import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useComposerCaretVisibility } from '@/modules/chat/hooks/useComposerCaretVisibility';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('reveals the last line after reflow only when the focused composer caret is at the end', () => {
  const field = document.createElement('textarea');
  document.body.append(field);
  const ref = { current: field };
  field.value = 'first\nsecond\nlast';
  Object.defineProperty(field, 'scrollHeight', { value: 240 });
  Object.defineProperty(field, 'clientHeight', { value: 64 });
  let resize: () => void;
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe = vi.fn();
    disconnect = disconnect;
  });
  try {
    const { rerender } = renderHook((active) => useComposerCaretVisibility(ref, active), { initialProps: true });
    field.scrollTop = 12;
    resize!();
    expect(field.scrollTop).toBe(12);
    field.focus();
    field.setSelectionRange(2, field.value.length);
    resize!();
    expect(field.scrollTop).toBe(12);
    field.setSelectionRange(4, 4);
    resize!();
    expect(field.scrollTop).toBe(12);
    field.setSelectionRange(field.value.length, field.value.length);
    resize!();
    expect(field.scrollTop).toBeGreaterThanOrEqual(field.scrollHeight - field.clientHeight);
    rerender(false);
    expect(disconnect).toHaveBeenCalledOnce();
  } finally {
    field.remove();
  }
});
