import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const LOCALES = fileURLToPath(new URL('../src/modules/i18n/locales/', import.meta.url))
const ID = 'virtual:language-files'

/** The English texts that a language lacks. */
function missingTexts(texts, english, pluralForms) {
  const missing = {}
  for (const [key, text] of Object.entries(english)) {
    if (typeof text === 'object') {
      const nested = missingTexts(texts[key] ?? {}, text, pluralForms)
      if (Object.keys(nested).length > 0) missing[key] = nested
      continue
    }
    // Russian has more plural forms than English: until it has all of its own, the English ones are needed.
    const [, plural] = /^(.+)_(?:zero|one|two|few|many|other)$/.exec(key) ?? []
    const own = plural ? pluralForms.map(form => `${plural}_${form}`) : [key]
    if (own.some(name => !(name in texts))) missing[key] = text
  }
  return missing
}

/** Runs in the page's head: the language is known there, long before the app asks for its file. */
function preloadLanguage(files) {
  let language
  try {
    language = JSON.parse(localStorage.getItem('user-preferences')).userLanguage
  } catch {
    // Nothing saved yet: the app starts in English.
  }
  const link = document.createElement('link')
  link.rel = 'modulepreload'
  // Next to the manifest, because a proxy may serve the app below another path.
  link.href = new URL(files[language] || files.en, document.querySelector('link[rel="manifest"]').href)
  document.head.append(link)
}

/**
 * Makes one file of every language, `virtual:language-files`, for src/modules/i18n/config.ts.
 *
 * Most translations have gaps, and i18next fills them from the English texts, so every page would load
 * those too. Here each file holds its own texts and the English ones it lacks. The page asks for the file
 * of its language while the app itself is still on its way.
 *
 * Used by vite.config.js and vitest.config.ts.
 */
export function languageFiles() {
  return {
    name: 'mintcli:language-files',
    resolveId: id => (id.startsWith(ID) ? `\0${id}` : undefined),
    load(id) {
      if (!id.startsWith(`\0${ID}`)) return undefined
      const language = id.slice(ID.length + 2)
      if (!language) {
        const files = readdirSync(LOCALES).map(name => `${JSON.stringify(name)}: () => import('${ID}/${name}')`)
        return `export const languageFiles = { ${files.join(', ')} }`
      }

      const read = file => {
        if (!existsSync(file)) return {}
        this.addWatchFile(file)
        return JSON.parse(readFileSync(file, 'utf8'))
      }
      const { pluralCategories } = new Intl.PluralRules(language).resolvedOptions()
      const file = { texts: {}, missing: {} }
      for (const name of readdirSync(`${LOCALES}en`)) {
        const namespace = name.replace(/\.json$/, '')
        file.texts[namespace] = read(`${LOCALES}${language}/${name}`)
        file.missing[namespace] = missingTexts(file.texts[namespace], read(`${LOCALES}en/${name}`), pluralCategories)
      }
      // Browsers parse a string of JSON faster than an object of this size.
      return `export default JSON.parse(${JSON.stringify(JSON.stringify(file))})`
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle }) {
        const files = Object.fromEntries(Object.values(bundle ?? {})
          .filter(chunk => chunk.facadeModuleId?.startsWith(`\0${ID}/`))
          .map(chunk => [chunk.facadeModuleId.slice(ID.length + 2), chunk.fileName]))
        // The development server has no bundle and nothing to preload. The script goes in front of the
        // stylesheet, which it would otherwise wait for.
        return files.en
          ? html.replace('<script type="module"', () => `<script>(${preloadLanguage})(${JSON.stringify(files)})</script>\n    <script type="module"`)
          : html
      },
    },
  }
}
