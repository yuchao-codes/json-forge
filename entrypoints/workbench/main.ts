import { createApp, watch } from 'vue';
import { browser } from 'wxt/browser';
import { resolveLocale } from '@/lib/i18n/locale';
import { createWorkbenchI18n } from '@/lib/i18n/workbench';
import App from './App.vue';
import './style.css';

const localeKey = 'json-forge.locale';
let savedLocale: string | null = null;
try {
  savedLocale = localStorage.getItem(localeKey);
} catch {
  // Storage can be disabled by browser policy.
}

const locale = resolveLocale(savedLocale, browser?.i18n?.getUILanguage() || navigator.language);
const i18n = createWorkbenchI18n(locale);
document.documentElement.lang = locale;
watch(i18n.global.locale, (value) => {
  document.documentElement.lang = value;
  try {
    localStorage.setItem(localeKey, value);
  } catch {
    // Language changes still work for the current page.
  }
}, { flush: 'sync' });

createApp(App).use(i18n).mount('#app');
