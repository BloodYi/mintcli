import { createContext } from 'react';
import type { RefObject } from 'react';

/** Nested composer popovers stay anchored to More after their row disappears. */
export const ComposerMoreContext = createContext<RefObject<HTMLButtonElement> | undefined>(undefined);
