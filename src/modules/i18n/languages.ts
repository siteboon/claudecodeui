/**
 * Supported Languages Configuration
 *
 * This file contains the list of supported languages for the application.
 * Each language includes:
 * - value: Language code (e.g., 'en', 'zh-CN')
 * - label: Display name in English
 * - nativeName: Native language name for display
 */

export type Language = {
  value: string;
  label: string;
  nativeName: string;
};

export const languages: Language[] = [
  {
    value: 'en',
    label: 'English',
    nativeName: 'English',
  },
  {
    value: 'fr',
    label: 'French',
    nativeName: 'Français',
  },
  {
    value: 'es',
    label: 'Spanish',
    nativeName: 'Español',
  },
  {
    value: 'ko',
    label: 'Korean',
    nativeName: '한국어',
  },
  {
    value: 'zh-CN',
    label: 'Simplified Chinese',
    nativeName: '简体中文',
  },
  {
    value: 'zh-TW',
    label: 'Traditional Chinese',
    nativeName: '繁體中文',
  },
  {
    value: 'ja',
    label: 'Japanese',
    nativeName: '日本語',
  },
  {
    value: 'ru',
    label: 'Russian',
    nativeName: 'Русский',
  },
  {
    value: 'de',
    label: 'German',
    nativeName: 'Deutsch',
  },
  {
    value: 'tr',
    label: 'Turkish',
    nativeName: 'Türkçe',
  },
  {
    value: 'it',
    label: 'Italian',
    nativeName: 'Italiano',
  },
  {
    value: 'id',
    label: 'Indonesian',
    nativeName: 'Bahasa Indonesia',
  },
  {
    value: 'cs',
    label: 'Czech',
    nativeName: 'Čeština',
  },
  {
    value: 'he',
    label: 'Hebrew',
    nativeName: 'עברית',
  },
  {
    value: 'pt-BR',
    label: 'Portuguese (Brazil)',
    nativeName: 'Português (Brasil)',
  },
  {
    value: 'ar',
    label: 'Arabic',
    nativeName: 'العربية',
  },
];

/** Get language object by value, or undefined when it is not supported. */
export const getLanguage = (value: string): Language | undefined => {
  return languages.find(lang => lang.value === value);
};

/** Get all supported language codes. */
export const getLanguageValues = (): string[] => {
  return languages.map(lang => lang.value);
};

/** Check whether a language code is supported. */
export const isLanguageSupported = (value: string): boolean => {
  return languages.some(lang => lang.value === value);
};
