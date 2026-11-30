import { createI18n, useI18n } from 'vue-i18n';
import en from './messages/en.json';
import zhCN from './messages/zh-CN.json';
import zhTW from './messages/zh-TW.json';
import type { Locale } from './locale.ts';

export type MessageSchema = typeof en;

const messages: Record<Locale, MessageSchema> = { en, 'zh-CN': zhCN, 'zh-TW': zhTW };

export function createWorkbenchI18n(locale: Locale) {
  return createI18n({ legacy: false, locale, fallbackLocale: 'en', messages });
}

export function useWorkbenchI18n() {
  return useI18n<{ message: MessageSchema }, Locale>({ useScope: 'global' });
}
