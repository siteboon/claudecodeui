import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { i18n } from '@/modules/i18n';

// The Forgejo strings were first added in English only, so every other
// language showed English wherever a GitHub string was already translated.
// These tests keep the two forges at the same translation level.
const LOCALES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'locales',
);

/** Every locale that ships next to English. */
const TRANSLATED_LOCALES = fs
  .readdirSync(LOCALES_DIR)
  .filter(entry => entry !== 'en' && fs.statSync(path.join(LOCALES_DIR, entry)).isDirectory())
  .sort();

/** Flattens a bundle into `a.b.c` -> leaf value, the form i18next resolves. */
const flatten = (
  value: unknown,
  prefix = '',
  into = new Map<string, string>(),
): Map<string, string> => {
  if (value === null || typeof value !== 'object') {
    into.set(prefix, String(value));
    return into;
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    flatten(child, prefix ? `${prefix}.${key}` : key, into);
  }

  return into;
};

/** `{{ name }}` interpolations a translation must keep verbatim. */
const placeholdersOf = (text: string): string =>
  (text.match(/\{\{\s*[\w.]+\s*\}\}/g) ?? []).map(token => token.replace(/\s+/g, '')).sort().join('|');

/** The strings of one namespace whose key starts with any of `prefixes`. */
const forgeStrings = (locale: string, namespace: string, prefixes: readonly string[]): Map<string, string> =>
  new Map(
    [...flatten(i18n.getResourceBundle(locale, namespace))]
      .filter(([key]) => prefixes.some(prefix => key.startsWith(prefix))),
  );

/** Where the two forges are offered: the project wizard and the token settings. */
const FORGE_SECTIONS = [
  { namespace: 'common', prefixes: ['projectWizard.step1.', 'projectWizard.step2.', 'projectWizard.step3.'] },
  { namespace: 'settings', prefixes: ['apiKeys.github.', 'apiKeys.forgejo.'] },
] as const;

describe('GitHub and Forgejo strings are translated alike', () => {
  // Without this floor the assertions below would pass vacuously if the
  // directory listing or the English bundles came back empty.
  test('the locales and the English baseline actually loaded', () => {
    expect(TRANSLATED_LOCALES.length).toBeGreaterThanOrEqual(14);
    expect(forgeStrings('en', 'common', FORGE_SECTIONS[0].prefixes).size).toBeGreaterThan(40);
    expect(forgeStrings('en', 'settings', ['apiKeys.forgejo.']).size).toBe(14);
  });

  test.each(TRANSLATED_LOCALES)('%s has every wizard and forge-token string', locale => {
    for (const { namespace, prefixes } of FORGE_SECTIONS) {
      const english = forgeStrings('en', namespace, prefixes);
      const localized = forgeStrings(locale, namespace, prefixes);

      const missing = [...english.keys()].filter(key => !localized.has(key));
      const blank = [...localized].filter(([, text]) => text.trim() === '').map(([key]) => key);
      const drifted = [...english]
        .filter(([key, text]) => localized.has(key) && placeholdersOf(text) !== placeholdersOf(localized.get(key) ?? ''))
        .map(([key]) => key);

      expect(missing, `missing ${locale} ${namespace} keys: ${missing.join(', ')}`).toEqual([]);
      expect(blank, `blank ${locale} ${namespace} keys: ${blank.join(', ')}`).toEqual([]);
      expect(drifted, `placeholder drift in ${locale} ${namespace}: ${drifted.join(', ')}`).toEqual([]);
    }
  });

  test.each(['en', ...TRANSLATED_LOCALES])('%s gives the Forgejo token section every string the GitHub one has', locale => {
    const tokenSection = (forge: string) =>
      [...forgeStrings(locale, 'settings', [`apiKeys.${forge}.`]).keys()]
        .map(key => key.slice(`apiKeys.${forge}.`.length));

    const githubKeys = tokenSection('github');
    const forgejoKeys = new Set(tokenSection('forgejo'));

    expect(githubKeys.length).toBeGreaterThan(0);
    expect(githubKeys.filter(key => !forgejoKeys.has(key))).toEqual([]);
    // What only a Forgejo token has: the instance it belongs to.
    expect(forgejoKeys.has('form.instanceUrlPlaceholder')).toBe(true);
  });

  // A key can exist and still render English when it sits at the wrong nesting
  // level, so ask i18next the question the components ask. These sentences are
  // long enough that no translation equals the English source.
  test.each(TRANSLATED_LOCALES)('%s renders the Forgejo sentences in its own language', locale => {
    const english = i18n.getFixedT('en');
    const localized = i18n.getFixedT(locale);

    for (const key of [
      'common:projectWizard.step1.new.description',
      'common:projectWizard.step2.repositoryHelp',
      'common:projectWizard.step2.forgeUnknownHelp',
      'settings:apiKeys.forgejo.descriptionAlt',
      'settings:apiKeys.forgejo.confirmDelete',
    ]) {
      expect(localized(key), `${locale} falls back to English for ${key}`).not.toBe(english(key));
      expect(localized(key)).toContain('Forgejo');
    }
    expect(localized('common:projectWizard.step2.forgeAutoDetected', { forge: 'Forgejo' })).toContain('Forgejo');
  });
});
