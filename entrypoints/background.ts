import { isLocale, resolveLocale } from '@/lib/i18n/locale';
import type { Locale } from '@/lib/i18n/locale';
import { COPY_NODE_MESSAGE, MENU_LOCALE_MESSAGE, copyNodeMenu } from '@/lib/workbench/context-menu';

export default defineBackground(() => {
  const workbenchUrl = browser.runtime.getURL('/workbench.html');
  let menuLocale = resolveLocale(null, browser.i18n.getUILanguage());
  let menuUpdate = Promise.resolve();

  browser.action.onClicked.addListener(() => {
    void browser.tabs.create({ url: workbenchUrl })
      .catch((error: unknown) => console.error('Unable to open JSON Forge', error));
  });

  browser.runtime.onInstalled.addListener(() => {
    queueMenuUpdate(() => registerMenus(menuLocale));
  });

  browser.runtime.onMessage.addListener((message: unknown, sender) => {
    if (sender.url !== workbenchUrl || !message || typeof message !== 'object' ||
      !('type' in message) || message.type !== MENU_LOCALE_MESSAGE ||
      !('locale' in message) || !isLocale(message.locale)) return;
    const locale = message.locale;
    menuLocale = locale;
    queueMenuUpdate(async () => {
      for (const { id, titles } of copyNodeMenu) {
        await browser.contextMenus.update(id, { title: titles[locale] });
      }
    });
  });

  // Menu creation and title changes both use the same browser-global entries.
  function queueMenuUpdate(update: () => Promise<void>) {
    menuUpdate = menuUpdate.then(update)
      .catch((error: unknown) => console.error('Unable to update JSON Forge menus', error));
  }

  async function registerMenus(locale: Locale) {
    await browser.contextMenus.removeAll();
    const parentId = 'json-forge';
    await createMenu(parentId, 'JSON Forge');
    for (const { id, titles } of copyNodeMenu) {
      await createMenu(id, titles[locale], parentId);
    }
  }

  function createMenu(id: string, title: string, parentId?: string) {
    return new Promise<void>((resolve, reject) => {
      browser.contextMenus.create({
        id, title, parentId, contexts: ['editable'], documentUrlPatterns: [workbenchUrl],
      }, () => {
        const error = browser.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve();
      });
    });
  }

  browser.contextMenus.onClicked.addListener((info, tab) => {
    const command = copyNodeMenu.find(({ id }) => id === info.menuItemId);
    if (!command || info.pageUrl !== workbenchUrl || tab?.id === undefined) return;
    void browser.runtime.sendMessage({ type: COPY_NODE_MESSAGE, tabId: tab.id, kind: command.kind })
      .catch((error: unknown) => console.error('Unable to send JSON Forge menu command', error));
  });
});
