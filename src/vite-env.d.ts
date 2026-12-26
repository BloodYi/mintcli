/// <reference types="vite/client" />

/**
 * Installed package version, injected by Vite's `define` at build time.
 * Read it through `APP_VERSION` in `@/shared/constants`, which also covers
 * runners such as `tsx` that do not apply Vite's define replacement.
 */
declare const __APP_VERSION__: string;

/** Git revision of the installed client bundle, if known. */
declare const __APP_COMMIT__: string;

// Made by scripts/vite-language-files.mjs.
declare module 'virtual:language-files' {
  /** Texts by namespace. */
  export type LanguageTexts = Record<string, Record<string, unknown>>;
  /** For every language its own texts, and the English ones for whatever it lacks. */
  export const languageFiles: Record<string, () => Promise<{ default: { texts: LanguageTexts; missing: LanguageTexts } }>>;
}
