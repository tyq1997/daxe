import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import type { ProjectUpdateDto } from './api.ts';
import { projectActivityHref, projectActivitySummary } from './sidebar.ts';

function update(id: string, body: string, createdAt: string, authorName = '张三'): ProjectUpdateDto {
  return {
    id,
    projectId: 'p1',
    body,
    health: 'on_track',
    kind: 'update',
    authorId: 'u1',
    authorName,
    createdAt,
    updatedAt: createdAt,
    version: 1,
  };
}

const time = '2026-12-05T10:00:00.000Z';
const longBody = '长中文内容与 English long text 混排：' + '项目动态摘要需要正确换行 '.repeat(30);

test('TAN-11090：空项目明确显示从未更新', () => {
  const html = projectActivitySummary([], 'p1');
  assert.match(html, /这个项目从未更新过/);
  assert.doesNotMatch(html, /<a /);
});

test('TAN-11090：摘要按更新 ID 深链，同日同名两条指向不同记录', async () => {
  const html = projectActivitySummary(
    [update('u-2', '同名更新', time), update('u-1', '同名更新', time)],
    'project/1',
  );
  const { document } = new JSDOM(`<!doctype html><body>${html}</body>`, {
    url: 'http://localhost/#/project/p1',
  }).window;
  const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[data-activity-update]'));
  assert.equal(links.length, 2);
  assert.equal(links[0]?.getAttribute('href'), '#/project/project%2F1?tab=updates&update=u-2');
  assert.equal(links[1]?.getAttribute('href'), '#/project/project%2F1?tab=updates&update=u-1');
  assert.notEqual(links[0]?.getAttribute('href'), links[1]?.getAttribute('href'));
  // 原生 a[href] 可被 Tab 聚焦并用 Enter 激活，无需额外键盘处理。
  assert.equal(links[0]?.tagName, 'A');
  assert.ok(links[0]?.getAttribute('href'));
  assert.ok((links[0]?.tabIndex ?? -1) >= 0, '摘要链接应可键盘聚焦');
});

test('TAN-11090：长中英文摘要完整保留并显示作者与时间', () => {
  const html = projectActivitySummary([update('u-long', longBody, time, '作者 A')], 'p1');
  const { document } = new JSDOM(`<!doctype html><body>${html}</body>`, {
    url: 'http://localhost/#/project/p1',
  }).window;
  const link = document.querySelector<HTMLAnchorElement>('a[data-activity-update]');
  assert.ok(link);
  assert.equal(link?.textContent?.includes(longBody), true, '摘要不截断原始文本，换行交给样式');
  assert.match(link?.textContent ?? '', /作者 A/);
  assert.equal(document.querySelector('time')?.getAttribute('datetime'), time);
  assert.equal(projectActivityHref('p1', 'u-long'), '#/project/p1?tab=updates&update=u-long');
});

test('TAN-11090：摘要转义 HTML，避免正文注入标记', () => {
  const html = projectActivitySummary([update('u-x', '<img src=x onerror=alert(1)>', time)], 'p1');
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});
