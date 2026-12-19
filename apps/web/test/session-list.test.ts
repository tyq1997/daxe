import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionListPanel } from '../src/features/chat/SessionListPanel.ts';

const sessions = [
  { id: 's1', title: '排障会话', pinned: true, archived: false, messageCount: 3, updatedAt: '2026-01-01T00:00:00Z' },
  { id: 's2', title: '周报', pinned: false, archived: true, messageCount: 0, updatedAt: '2026-01-02T00:00:00Z' },
];

test('会话侧栏：置顶标记/消息数/活动态/归档恢复与导出/分屏按钮', () => {
  const html = renderToStaticMarkup(
    createElement(SessionListPanel, {
      sessions,
      activeId: 's1',
      showArchived: true,
      onExport: () => {},
      onOpenSplit: () => {},
    }),
  );
  assert.match(html, /会话/);
  assert.match(html, /📌 排障会话/);
  assert.match(html, /\(3\)/);
  assert.match(html, /is-active/);
  assert.match(html, /is-archived/);
  assert.match(html, /恢复/);
  assert.match(html, />MD</);
  assert.match(html, />JSON</);
  assert.match(html, />分屏打开</);
  assert.match(html, /draggable="true"/);
});

test('会话侧栏：空列表提示', () => {
  const html = renderToStaticMarkup(createElement(SessionListPanel, { sessions: [] }));
  assert.match(html, /还没有会话/);
});