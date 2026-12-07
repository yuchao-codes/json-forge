export const localeNames = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
} as const;

export type Locale = keyof typeof localeNames;

export function isLocale(value: unknown): value is Locale {
  return value === 'en' || value === 'zh-CN' || value === 'zh-TW';
}

export function resolveLocale(saved: string | null, browserLanguage: string): Locale {
  if (isLocale(saved)) return saved;

  const [language, ...subtags] = browserLanguage.toLowerCase().replaceAll('_', '-').split('-');
  if (language !== 'zh') return 'en';
  if (subtags.includes('hant')) return 'zh-TW';
  if (subtags.includes('hans')) return 'zh-CN';
  return subtags.some((tag) => tag === 'tw' || tag === 'hk' || tag === 'mo') ? 'zh-TW' : 'zh-CN';
}
