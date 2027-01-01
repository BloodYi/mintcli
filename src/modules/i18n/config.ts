/**
 * i18n Configuration
 *
 * Configures i18next for internationalization support.
 * Features:
 * - One file per language, loaded when the language is used
 * - Language detection from localStorage
 * - Gaps in a translation are filled with English texts, which come in the same file (scripts/vite-language-files.mjs)
 */

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { languageFiles } from 'virtual:language-files';

// Import supported languages configuration
import { languages } from '@/modules/i18n/languages';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';

// The chosen language lives in auth.db so it follows the user between devices.
// It is read synchronously from the preference mirror because i18n has to be
// configured at module load, long before any request could resolve.
const getSavedLanguage = (): string => {
  const saved = readUserPreference<string | null>('userLanguage', null);
  // Validate that the saved language is supported
  if (saved && languages.some(lang => lang.value === saved)) {
    return saved;
  }
  return 'en';
};

/**
 * The English texts that the chosen language lacks. They are kept under a name of their own, next to 'en',
 * so that i18next uses them after the language's own texts and by the English plural rules.
 */
const ENGLISH_FOR_GAPS = 'en-US';

/** The language to start with: the saved one, or English if its texts cannot be downloaded. The choice stays saved. */
const loadSavedLanguage = async (): Promise<string> => {
  const saved = getSavedLanguage();
  return languageFiles[saved]().then(() => saved, () => languageFiles.en().then(() => 'en'));
};

/**
 * Settles once the texts of the saved language are loaded, and rejects if there are no texts at all.
 * Awaited by main.tsx, so that nothing renders without texts.
 */
export const i18nReady = loadSavedLanguage().then(lng => i18n
  .use({
    type: 'backend' as const,
    async read(language: string, namespace: string) {
      if (language === ENGLISH_FOR_GAPS) return {}; // They arrive with the language that has the gaps.
      const { texts, missing } = (await languageFiles[language]()).default;
      i18n.addResourceBundle(ENGLISH_FOR_GAPS, namespace, missing[namespace], true);
      return texts[namespace];
    },
  })
  .use(initReactI18next) // Pass i18n instance to react-i18next
  .init({
    // Ask for the texts at once instead of on the next tick
    initAsync: false,
    load: 'currentOnly',

    lng,
    fallbackLng: ENGLISH_FOR_GAPS,

    // Enable debug mode in development (logs missing keys to console)
    debug: false,

    // Namespaces - load only what's needed
    ns: ['common', 'settings', 'auth', 'sidebar', 'chat', 'codeEditor', 'tasks', 'git'],
    defaultNS: 'common',

    // Key separator for nested keys (default: '.')
    keySeparator: '.',

    // Namespace separator (default: ':')
    nsSeparator: ':',

    // Save missing translations (disabled - requires manual review)
    saveMissing: false,

    // Interpolation settings
    interpolation: {
      escapeValue: false, // React already escapes values
    },

    // React-specific settings
    react: {
      useSuspense: true, // Use Suspense for lazy-loading
      bindI18n: 'languageChanged', // Re-render on language change
      bindI18nStore: false, // Don't re-render on resource changes
    },
  }));

/** The latest choice, for when an earlier one finishes downloading after it. */
let chosenLanguage: string | null = null;

/**
 * Switches to another language once its texts are here. If they cannot be downloaded, this rejects, and the page
 * and the saved choice stay as they are. Used by LanguageSelector.
 */
export async function changeLanguage(language: string): Promise<void> {
  chosenLanguage = language;
  await languageFiles[language]();
  if (chosenLanguage === language) await i18n.changeLanguage(language);
}

void i18nReady.then(() => {
  // Screen readers and language-specific layout rules need the active UI language.
  if (typeof document !== 'undefined') document.documentElement.lang = i18n.language;
  // Save language preference when it changes. The language the page starts with is no choice of the user:
  // saving it would overwrite the choice made on another device.
  i18n.on('languageChanged', (lng: string) => {
    if (typeof document !== 'undefined') document.documentElement.lang = lng;
    writeUserPreference('userLanguage', lng);
  });

  // A language chosen on another device arrives with the hydrated preferences,
  // after i18n was already initialized with whatever the mirror held.
  subscribeToUserPreferences(() => {
    const saved = readUserPreference<string | null>('userLanguage', null);
    if (saved && saved !== i18n.language && languages.some(lang => lang.value === saved)) {
      void changeLanguage(saved).catch(() => undefined);
    }
  });
}, () => undefined); // main.tsx tells the user.

export default i18n;
