import { expect, test } from 'vitest';

import i18n from '@/modules/i18n/config';
import { languages } from '@/modules/i18n/languages';

test('loads each selectable language and retains English fallback', async () => {
  for (const { value } of languages) {
    await i18n.changeLanguage(value);
    expect(i18n.getResource(value, 'common', 'buttons.cancel'), value).toBeTruthy();
    expect(i18n.getResourceBundle(value, 'settings'), value).toBeDefined();
  }
  await i18n.changeLanguage('en');
});
