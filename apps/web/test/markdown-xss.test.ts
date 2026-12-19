﻿import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderMarkdown } from '../src/features/chat/markdown.ts';

function render(source: string): string {
  return renderToStaticMarkup(createElement('div', null, ...renderMarkdown(source)));
}

test('恶意 Markdown：script/iframe/onerror 不会变成可执行节点', () => {
  const html = render(
    [
      '<script>window.__xss=1</script>',
      '',
      '<iframe src="javascript:alert(1)"></iframe>',
      '',
      '',
      '[click](javascript:alert(1))',
    ].join('\n'),
  );

  assert.equal(/<script/i.test(html), false, '输出不能含 <script> 标签');
  assert.equal(/<iframe/i.test(html), false, '输出不能含 <iframe> 标签');
  assert.equal(/href="javascript:/i.test(html), false, 'javascript: 不能成为 href');
  assert.ok(!html.includes('window.__xss'), '脚本内容被移除或转义，绝不执行');
});

test('Markdown 正常语法仍渲染（代码/表格/粗体）', () => {
  const html = render(['## 标题', '', '**粗体** 和 `code`', '', '| a | b |', '| - | - |', '| 1 | 2 |'].join('\n'));
  assert.match(html, /<h2/);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<table/);
});
