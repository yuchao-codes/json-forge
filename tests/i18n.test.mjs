import assert from 'node:assert/strict';
import test from 'node:test';
import en from '../lib/i18n/messages/en.json' with { type: 'json' };
import zhCN from '../lib/i18n/messages/zh-CN.json' with { type: 'json' };
import zhTW from '../lib/i18n/messages/zh-TW.json' with { type: 'json' };
import { resolveLocale } from '../lib/i18n/locale.ts';

test('the workbench prefers a supported saved locale, then the browser locale, then English', () => {
  assert.equal(resolveLocale('zh-TW', 'en-US'), 'zh-TW');
  assert.equal(resolveLocale('invalid', 'zh_HK'), 'zh-TW');
  assert.equal(resolveLocale(null, 'zh-MO'), 'zh-TW');
  assert.equal(resolveLocale(null, 'zh-Hant-CN'), 'zh-TW');
  assert.equal(resolveLocale(null, 'zh-Hans-TW'), 'zh-CN');
  assert.equal(resolveLocale(null, 'zh'), 'zh-CN');
  assert.equal(resolveLocale(null, 'zh-SG'), 'zh-CN');
  assert.equal(resolveLocale(null, 'fr-FR'), 'en');
});

function placeholders(message) {
  return [...new Set([...message.matchAll(/\{([\w]+)\}/g)].map((match) => match[1]))].sort();
}

test('both Chinese dictionaries have the same keys and interpolation fields as English', () => {
  for (const dictionary of [zhCN, zhTW]) {
    assert.deepEqual(Object.keys(dictionary).sort(), Object.keys(en).sort());
    for (const [group, messages] of Object.entries(en)) {
      assert.deepEqual(Object.keys(dictionary[group]).sort(), Object.keys(messages).sort(), group);
      for (const [key, message] of Object.entries(messages)) {
        const translation = dictionary[group][key];
        assert.ok(translation.trim(), group + '.' + key);
        assert.deepEqual(placeholders(translation), placeholders(message), group + '.' + key);
      }
    }
  }
});
