import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { translatePage, t, counted, describe } from '../../desktop/renderer/i18n/index.mjs';

test('The workbench translates its markup, accessible labels and messages when the language changes', async () => {
  const html = await readFile(new URL('../../desktop/index.html', import.meta.url), 'utf8');
  const sourceAttributes = [...html.matchAll(/\b(data-i18n(?:-[\w-]+)?)="([^"]+)"/g)];
  const nodes = sourceAttributes.map(([, attribute, key]) => ({
    attributes: new Map([[attribute, key]]),
    textContent: '',
    getAttribute(name) { return this.attributes.get(name); },
    setAttribute(name, value) { this.attributes.set(name, value); },
  }));
  const draft = { textContent: '原始内容 / Original content' };
  const document = {
    documentElement: {},
    querySelectorAll(selector) {
      const attribute = selector.slice(1, -1);
      return [...nodes, draft].filter(node => node.attributes?.has(attribute));
    },
  };
  const deviceName = '设备 / Fixture {device}';

  for (const [language, scan, prompt, target, steps, error] of [
    ['en', 'Rescan devices', 'Search by name, skill ID or version', 'Run on', ['1 step', '2 steps'], /paused/],
    ['zh-CN', '重新扫描设备', '搜索名称、技能 ID 或版本', '运行设备', ['1 步', '2 步'], /已暂停/],
  ]) {
    translatePage(language, document);
    assert.equal(document.documentElement.lang, language);
    sourceAttributes.forEach(([, attribute, key], index) => {
      const node = nodes[index];
      const translation = attribute === 'data-i18n' ? node.textContent : node.getAttribute(attribute.slice(10));
      assert.ok(translation && translation !== key, `${language}: ${attribute}="${key}"`);
    });
    assert.equal(nodes.find(node => node.getAttribute('data-i18n-aria-label') === 'rescan').getAttribute('aria-label'), scan);
    assert.equal(nodes.find(node => node.getAttribute('data-i18n-placeholder') === 'searchScripts').getAttribute('placeholder'), prompt);
    assert.equal(t('runTarget', { device: deviceName }), `${target} · ${deviceName}`);
    assert.deepEqual([counted('stepCount', 1), counted('stepCount', 2)], steps);
    assert.match(describe('NO_PROGRESS'), error);
    assert.match(describe('NO_PROGRESS'), /\(NO_PROGRESS\)$/);
    for (const code of ['UNKNOWN_SKILL', 'INVALID_SKILL', 'SKILL_PLATFORM_MISMATCH'])
      assert.match(describe(code), language === 'en' ? /skill/i : /技能/);
    assert.equal(draft.textContent, '原始内容 / Original content');
  }
});
