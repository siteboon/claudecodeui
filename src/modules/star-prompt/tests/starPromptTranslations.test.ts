import { expect, test } from 'vitest';

import { i18n } from '@/modules/i18n';

type StarPromptTexts = Record<string, string>;

const LOCALES = Object.keys(i18n.options.resources ?? {});
const textsOf = (locale: string): StarPromptTexts => (
  i18n.getResourceBundle(locale, 'chat')?.starPrompt ?? {}
);

// A missing text silently falls back to English, so nothing else would notice.
test.each(LOCALES)('%s has every star prompt text', (locale) => {
  const texts = textsOf(locale);
  expect(Object.keys(texts).sort()).toEqual(Object.keys(textsOf('en')).sort());
  expect(Object.values(texts).every((text) => text.trim() !== '')).toBe(true);
  // One click must say whose account it uses.
  expect(texts.starAs).toContain('@{{account}}');
});

test('all languages were checked', () => {
  expect(LOCALES.length).toBe(15);
});
