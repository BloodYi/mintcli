import { afterEach, expect, test, vi } from 'vitest';

import i18n from '@/modules/i18n/config';
import { languages } from '@/modules/i18n/languages';

const keysOf = (texts: object, prefix = ''): string[] => Object.entries(texts).flatMap(([key, value]) => (
  value && typeof value === 'object' ? keysOf(value, `${prefix}${key}.`) : `${prefix}${key}`
));

/** Starts i18n anew, the way a page load does, with a saved language and files that may be out of reach. */
async function startPage(savedLanguage: string, unreachable: string[] = []) {
  vi.resetModules();
  const { languageFiles } = await import('virtual:language-files');
  const offline = new Set(unreachable);
  vi.doMock('virtual:language-files', () => ({
    languageFiles: Object.fromEntries(Object.entries(languageFiles).map(([language, load]) => [
      language, async () => (offline.has(language) ? Promise.reject(new TypeError('Failed to fetch')) : load()),
    ])),
  }));
  localStorage.setItem('user-preferences', JSON.stringify({ userLanguage: savedLanguage }));
  const page = await import('@/modules/i18n/config');
  const saved = () => JSON.parse(localStorage.getItem('user-preferences') ?? '{}').userLanguage as string;
  return { ...page, page: page.default, offline, saved };
}

afterEach(async () => {
  vi.doUnmock('virtual:language-files');
  localStorage.clear();
  await i18n.changeLanguage('en');
});

test('starts with the texts of the saved language and the English ones it lacks', async () => {
  const { page } = await startPage('zh-CN');
  expect(page.t('common:buttons.cancel')).toBe('取消');
  // Not loaded: the whole of English.
  expect(Object.keys(page.store.data).sort()).toEqual(['en-US', 'zh-CN']);
  expect(page.exists('common:buttons.cancel', { lng: 'en-US', fallbackLng: false })).toBe(false);
});

test('has a text for every key in each selectable language, without loading English as well', async () => {
  const namespaces = i18n.options.ns as string[];
  const english = namespaces.flatMap(namespace => keysOf(i18n.getResourceBundle('en', namespace)).map(key => `${namespace}:${key}`));
  expect(english.length).toBeGreaterThan(1500);

  for (const { value } of languages) {
    const { page } = await startPage(value);
    expect(Object.keys(page.store.data), value).toHaveLength(2);
    const hint = page.getResource(value, 'chat', 'input.mobilePlaceholder');
    expect(hint, value).toMatch(/^[^{}\r\n]+…$/u);
    expect(hint.length, value).toBeLessThan(page.t('chat:input.placeholder').length);
    expect(english.filter(key => {
      const [, plural] = /^(.+)_(?:one|other)$/.exec(key) ?? [];
      return plural ? [0, 1, 3, 5].some(count => !page.exists(plural, { count })) : !page.exists(key);
    }), value).toEqual([]);
  }
});

test('counts in English where it has to fall back to English', async () => {
  const worktrees = (count: number) => i18n.t('git:worktrees.count', { count });
  const english = [1, 3, 5, 21].map(worktrees);
  expect(english[0]).not.toBe(english[3].replace('21', '1'));
  // Neither has this text. Russian counts 21 like 1, and Japanese has one form for all.
  for (const language of ['ru', 'ja']) {
    await i18n.changeLanguage(language);
    expect([1, 3, 5, 21].map(worktrees), language).toEqual(english);
  }
});

test('a translation without plural forms is not replaced by English ones', async () => {
  await i18n.changeLanguage('ja');
  expect(i18n.t('sidebar:sessions.deleteSelected', { count: 3 })).toBe('3件のセッションを削除');
});

test('a page whose language cannot be downloaded starts in English and keeps the choice', async () => {
  const { page, offline, saved, changeLanguage } = await startPage('ja', ['ja']);
  expect(page.t('common:buttons.cancel')).toBe('Cancel');
  expect(saved()).toBe('ja');
  // The choice is applied when the preferences arrive from the server.
  offline.clear();
  await changeLanguage(saved());
  expect(page.t('common:buttons.cancel')).toBe('キャンセル');
});

test('without any language the start fails, instead of going on without texts', async () => {
  for (const saved of ['en', 'ja']) {
    await expect(startPage(saved, ['en', 'ja']), saved).rejects.toThrow('Failed to fetch');
  }
});

test('a language that cannot be downloaded changes neither the page nor the saved choice', async () => {
  const { page, offline, saved, changeLanguage } = await startPage('zh-CN', ['fr']);
  await expect(changeLanguage('fr')).rejects.toThrow('Failed to fetch');
  expect([page.language, page.t('common:buttons.cancel'), saved()]).toEqual(['zh-CN', '取消', 'zh-CN']);
  offline.clear();
  await changeLanguage('fr');
  expect([page.language, page.t('common:buttons.cancel'), saved()]).toEqual(['fr', 'Annuler', 'fr']);
});

test('the last choice counts, whichever file arrives first', async () => {
  const { page, saved, changeLanguage } = await startPage('en');
  await Promise.all([changeLanguage('ru'), changeLanguage('de')]);
  expect([page.language, saved()]).toEqual(['de', 'de']);
});
