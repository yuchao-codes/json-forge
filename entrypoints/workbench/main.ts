import { createApp, watch } from 'vue';
import { browser } from 'wxt/browser';
import { resolveLocale } from '@/lib/i18n/locale';
import type { Locale } from '@/lib/i18n/locale';
import { createWorkbenchI18n } from '@/lib/i18n/workbench';
import { MENU_LOCALE_MESSAGE } from '@/lib/workbench/context-menu';
import App from './App.vue';
import './style.css';

const localeKey = 'json-forge.locale';
const browserLocale = browser?.i18n?.getUILanguage() || navigator.language;

function readLocale() {
  let savedLocale: string | null = null;
  try {
    savedLocale = localStorage.getItem(localeKey);
  } catch {
    // Storage can be disabled by browser policy.
  }
  return resolveLocale(savedLocale, browserLocale);
}

function updateMenuLocale(locale: Locale) {
  if (!browser?.runtime?.id) return;
  void browser.runtime.sendMessage({ type: MENU_LOCALE_MESSAGE, locale })
    .catch((error: unknown) => console.error('Unable to send JSON Forge menu language', error));
}

const locale = readLocale();
const i18n = createWorkbenchI18n(locale);
let applyingStoredLocale = false;
document.documentElement.lang = locale;
updateMenuLocale(locale);
watch(i18n.global.locale, (value) => {
  document.documentElement.lang = value;
  if (!applyingStoredLocale) {
    try {
      localStorage.setItem(localeKey, value);
    } catch {
      // Language changes still work for the current page.
    }
  }
  updateMenuLocale(value);
}, { flush: 'sync' });

window.addEventListener('storage', (event) => {
  if (event.key === localeKey && event.storageArea === localStorage) {
    // Another tab can change the language again before this event arrives.
    applyingStoredLocale = true;
    i18n.global.locale.value = readLocale();
    applyingStoredLocale = false;
  }
});

createApp(App).use(i18n).mount('#app');
