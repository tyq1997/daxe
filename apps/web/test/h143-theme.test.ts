import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const css = readFileSync('apps/web/src/styles/input.css', 'utf8');

test('H143：浅色优先，无残留深色大底（dark theme token 白名单外）', () => {
  const darkBackgrounds = [...css.matchAll(/background(?:-color)?:\s*(#[0-9a-fA-F]{3,6})/g)]
    .map((match) => match[1]!)
    .filter((value) => /^#(0|1|2)[0-9a-fA-F]{2}/i.test(value) || /^#(0|1|2)[0-9a-fA-F]{5}$/i.test(value));
  assert.deepEqual(darkBackgrounds, [], `发现深色大底：${darkBackgrounds.join(', ')}`);
});

test('H143：表单控件使用统一 tokens（不再硬编码深色）', () => {
  assert.match(css, /input:not\(\[type\]\)[\s\S]*?background: var\(--panel\)/);
  assert.match(css, /textarea:focus[\s\S]*?border-color: var\(--accent\)/);
  assert.doesNotMatch(css, /var\(--ink\)/);
});

test('H143：正文/侧栏/对话页均使用 tokens', () => {
  for (const selector of ['body', '.sidebar', '.chat-page', '.chat-page__agent-picker']) {
    const index = css.indexOf(selector + ' {');
    assert.ok(index >= 0, `缺少 ${selector} 样式`);
    const block = css.slice(index, css.indexOf('}', index));
    assert.match(block, /var\(--/, `${selector} 应使用 H143 tokens`);
  }
});
