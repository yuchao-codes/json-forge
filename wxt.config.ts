import VueI18nPlugin from '@intlify/unplugin-vue-i18n/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-vue'],
  vite: () => ({
    plugins: [VueI18nPlugin({
      include: fileURLToPath(new URL('./lib/i18n/messages/**', import.meta.url)).replaceAll('\\', '/'),
      compositionOnly: true,
      dropMessageCompiler: true,
    })],
  }),
  manifest: ({ browser }) => ({
    name: 'JSON Forge',
    default_locale: 'en',
    description: '__MSG_extensionDescription__',
    action: { default_title: '__MSG_actionTitle__' },
    permissions: browser === 'firefox' ? ['contextMenus', 'clipboardWrite'] : ['contextMenus'],
  }),
});
