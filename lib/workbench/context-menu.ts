export const COPY_NODE_MESSAGE = 'json-forge.copy-node';
export const MENU_LOCALE_MESSAGE = 'json-forge.menu-locale';

export const copyNodeMenu = [
  {
    id: 'copy-json-path',
    kind: 'path',
    titles: { en: 'Copy path', 'zh-CN': '复制路径', 'zh-TW': '複製路徑' },
  },
  {
    id: 'copy-json-value',
    kind: 'value',
    titles: { en: 'Copy node value', 'zh-CN': '复制节点值', 'zh-TW': '複製節點值' },
  },
] as const;

export type CopyNodeKind = typeof copyNodeMenu[number]['kind'];
