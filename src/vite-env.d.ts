/// <reference types="vite/client" />

/**
 * Installed version from `server/version.json`, injected by Vite's `define` at build time.
 * Read it through `APP_VERSION` in `@/shared/constants`, which also covers
 * runners such as `tsx` that do not apply Vite's define replacement.
 */
declare const __APP_VERSION__: string;

/** Version that last changed the server. An older running process needs a restart. */
declare const __APP_SERVER_VERSION__: string;

// Made by scripts/vite-language-files.mjs.
declare module 'virtual:language-files' {
  /** Texts by namespace. */
  export type LanguageTexts = Record<string, Record<string, unknown>>;
  /** For every language its own texts, and the English ones for whatever it lacks. */
  export const languageFiles: Record<string, () => Promise<{ default: { texts: LanguageTexts; missing: LanguageTexts } }>>;
}
