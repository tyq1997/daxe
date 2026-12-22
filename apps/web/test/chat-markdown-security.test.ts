import assert from 'node:assert/strict';
import test from 'node:test';
import { Fragment, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderMarkdown } from '../src/features/chat/markdown.ts';

/** 渲染对话坞实际使用的 Markdown 组件（React 节点 → HTML 字符串）。 */
function render(source: string): string {
  return renderToStaticMarkup(createElement(Fragment, null, ...renderMarkdown(source)));
}

test('真实渲染器：<script> 不会成为可执行标签', () => {
  const html = render('前文 <script>alert("xss")</script> 后文');
  assert.ok(!/<script/i.test(html), html);
  assert.ok(html.includes('前文') && html.includes('后文'), '正文保留');
});

test('真实渲染器：<iframe onload> 与 <img onerror> 被清除/转义', () => {
  const html = render('<iframe src="https://evil.test" onload="steal()"></iframe>');
  assert.ok(!/<iframe/i.test(html));
  assert.ok(!/onload\s*=/i.test(html));

  const img = render('<img src=x onerror="alert(1)">');
  assert.ok(!/onerror\s*=/i.test(img));
  assert.ok(!/<img[^>]*onerror/i.test(img));
});

test('真实渲染器：危险链接协议不生成 href，普通 Markdown 仍渲染', () => {
  const js = render('[点我](javascript:alert(1))');
  assert.ok(!/href\s*=\s*["']?javascript:/i.test(js), js);

  const heading = render('# 标题\n\n**粗体** 与 `code`');
  assert.ok(heading.includes('<h1'));
  assert.ok(heading.includes('<strong>粗体</strong>'));
  assert.ok(heading.includes('code'), '行内代码按文本保留');
});

test('真实渲染器：表格对齐与滚动容器、可点击链接、有序列表与引用块', () => {
  const md = [
    '说明文本紧接表格：',
    '| 列A | 列B | 列C |',
    '| :--- | :---: | ---: |',
    '| `a\\|b` | [官网](https://www.daxe.online) | 100 |',
    '| 缺列自动补齐 |',
    '',
    '直接链接 https://www.daxe.online/download/，以及引用：',
    '> 引用内容 ~~旧方案~~',
    '',
    '1. 第一步',
    '2. 第二步',
  ].join('\n');
  const html = render(md);
  assert.ok(html.includes('class="md-table-wrap"'), '表格包裹横向滚动容器');
  assert.ok(html.includes('text-align:center'), '支持居中对齐');
  assert.ok(html.includes('text-align:right'), '支持右对齐');
  assert.ok(html.includes('href="https://www.daxe.online"'), 'Markdown 链接可点击');
  assert.ok(html.includes('href="https://www.daxe.online/download/"'), '裸 URL 自动可点击且不吞中文标点');
  assert.ok(html.includes('target="_blank"'), '外链新窗口打开');
  assert.ok(html.includes('<blockquote class="md-blockquote">'), '支持引用块');
  assert.ok(html.includes('<del>旧方案</del>'), '支持删除线');
  assert.ok(html.includes('<ol class="md-list md-list--ordered">'), '有序列表渲染为 ol');
});

test('explicit Markdown media renders safe remote image and video with controls', () => {
  const html = render('![Image](https://example.com/image.png)\n![Video](https://example.com/clip.mp4)');
  assert.match(html, /<img[^>]+src="https:\/\/example.com\/image.png"/);
  assert.match(html, /<video[^>]+src="https:\/\/example.com\/clip.mp4"/);
  assert.doesNotMatch(render('![bad](javascript:alert(1))'), /<img|<video/);
});
