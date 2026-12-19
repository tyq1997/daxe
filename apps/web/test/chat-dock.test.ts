import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  appendDelta,
  appendDeltaInSession,
  beginExchange,
  beginExchangeInSession,
  closeSplitPane,
  defaultSplitLayout,
  deleteSession,
  emptyChatState,
  finishMessage,
  finishMessageInSession,
  loadChatState,
  loadSplitLayout,
  newSession,
  openInSplitPane,
  renameSession,
  replaceSplitPane,
  retryMessage,
  saveChatState,
  saveSplitLayout,
  searchSessions,
  selectSession,
  setSplitMode,
  setSplitRatios,
  stopStreaming,
  type ChatStorage,
} from '../src/features/chat/chatStore.ts';
import { renderMarkdown } from '../src/features/chat/markdown.ts';

function memoryStorage(): ChatStorage & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    dump: () => Object.fromEntries(map),
  };
}

test('会话：新建/重命名/删除/搜索，刷新后完整恢复', () => {
  let state = newSession(emptyChatState(), '第一会话');
  const firstId = state.activeId!;
  state = newSession(state, '部署排查');
  const secondId = state.activeId!;
  assert.equal(state.sessions.length, 2);

  state = renameSession(state, firstId, '重命名后的会话');
  assert.equal(state.sessions.find((s) => s.id === firstId)?.title, '重命名后的会话');

  state = selectSession(state, firstId);
  state = beginExchange(state, '数据库迁移怎么写').state;
  state = beginExchange(state, '如何回滚').state;

  assert.equal(searchSessions(state, '部署').length, 1);
  assert.equal(searchSessions(state, '回滚').length, 1, '按消息内容也能搜到');
  assert.equal(searchSessions(state, '不存在的关键字').length, 0);

  const storage = memoryStorage();
  saveChatState(storage, state);
  const restored = loadChatState(storage);
  assert.equal(restored.sessions.length, 2);
  assert.deepEqual(
    restored.sessions.map((s) => s.messages.length),
    [0, 4],
  );

  state = deleteSession(state, secondId);
  assert.equal(state.sessions.length, 1);
  assert.equal(state.activeId, firstId);
});

test('流式：增量追加 → 停止为 canceled → 重试回到 streaming', () => {
  const state0 = newSession(emptyChatState(), '流式');
  let state = state0;
  const started = beginExchange(state, '你好');
  state = started.state;
  const messageId = started.messageId;

  state = appendDelta(state, messageId, '你');
  state = appendDelta(state, messageId, '好');
  let message = state.sessions[0]!.messages.find((m) => m.id === messageId)!;
  assert.equal(message.content, '你好');
  assert.equal(message.status, 'streaming');

  state = stopStreaming(state);
  message = state.sessions[0]!.messages.find((m) => m.id === messageId)!;
  assert.equal(message.status, 'canceled');
  assert.equal(message.content, '你好', '停止保留已生成内容');

  state = retryMessage(state, messageId);
  message = state.sessions[0]!.messages.find((m) => m.id === messageId)!;
  assert.equal(message.status, 'streaming');
  assert.equal(message.content, '');

  state = finishMessage(state, messageId, 'done');
  message = state.sessions[0]!.messages.find((m) => m.id === messageId)!;
  assert.equal(message.status, 'done');
});

test('loadChatState：坏数据回退空状态', () => {
  const storage = memoryStorage();
  storage.setItem('daex.chat.dock.v1', '{not json');
  assert.deepEqual(loadChatState(storage), emptyChatState());
});

test('Markdown：标题/粗体/行内代码/表格/围栏代码可渲染，且转义 HTML', () => {
  const html = renderToStaticMarkup(
    createElement(
      'div',
      null,
      ...renderMarkdown(
        [
          '## 标题',
          '',
          '**粗体** 与 `code`',
          '',
          '| a | b |',
          '| --- | --- |',
          '| 1 | 2 |',
          '',
          '```ts',
          'const x = 1 < 2;',
          '```',
          '',
          '<script>alert(1)</script>',
        ].join('\n'),
      ),
    ),
  );

  assert.match(html, /<h2[^>]*>标题<\/h2>/);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /md-inline-code/);
  assert.match(html, /<table/);
  assert.ok(!/<script/i.test(html), 'script 标签不可执行');
});

test('对话坞组件：会话栏/搜索/新建/输入框/折叠快捷键/拖拽把手', () => {
  const source = readFileSync(new URL('../src/features/chat/ChatDock.tsx', import.meta.url), 'utf8');
  for (const marker of [
    '对话坞',
    '搜索会话',
    '新建',
    '输入消息',
    '未接入模型传输层',
    'chat-dock__resizer',
    "'j'",
  ]) {
    assert.equal(source.includes(marker), true, `缺少 ${marker}`);
  }
});

test('消息列表/工具卡片组件：流式光标、停止提示、重试、工具卡片', () => {
  const list = readFileSync(new URL('../src/features/chat/MessageList.tsx', import.meta.url), 'utf8');
  const tool = readFileSync(new URL('../src/features/chat/ToolCard.tsx', import.meta.url), 'utf8');

  assert.equal(list.includes('streaming-cursor'), true);
  assert.equal(list.includes('已停止生成'), true);
  assert.equal(list.includes('重试'), true);
  assert.equal(list.includes('回到底部'), true);
  assert.equal(tool.includes('tool-card'), true);
  assert.equal(tool.includes('tool-card__name'), true);
});

test('chatStore 多分屏布局：双分屏/四分屏打开、关闭、替换、拖拽比例与持久化恢复', () => {
  const storage = memoryStorage();
  let layout = defaultSplitLayout('agent-dsh');
  layout = replaceSplitPane(layout, 0, { sessionId: 's-1' });
  assert.equal(layout.mode, '1');

  // 单屏下「在分屏中打开」自动升级为双分屏并在右侧打开
  layout = openInSplitPane(layout, { agentId: 'agent-agy', sessionId: 's-2' });
  assert.equal(layout.mode, '2');
  assert.equal(layout.focusedIndex, 1);
  assert.equal(layout.panes[0]?.agentId, 'agent-dsh');
  assert.equal(layout.panes[0]?.sessionId, 's-1');
  assert.equal(layout.panes[1]?.agentId, 'agent-agy');
  assert.equal(layout.panes[1]?.sessionId, 's-2');

  // 切四宫格并填充第 3、4 窗格，再通过指定 targetIndex 替换第 2 窗格
  layout = setSplitMode(layout, '4', 'agent-dsh');
  assert.equal(layout.panes.length, 4);
  layout = openInSplitPane(layout, { agentId: 'agent-dsh', sessionId: 's-3' });
  layout = openInSplitPane(layout, { agentId: 'agent-codex', sessionId: 's-4' });
  assert.deepEqual(
    layout.panes.slice(0, 4).map((p) => p.sessionId),
    ['s-1', 's-2', 's-3', 's-4'],
  );

  layout = openInSplitPane(layout, { agentId: 'agent-agy', sessionId: 's-2b', worktreeCwd: '/wt/b' }, 1);
  assert.equal(layout.panes[1]?.sessionId, 's-2b');
  assert.equal(layout.panes[1]?.worktreeCwd, '/wt/b');
  assert.equal(layout.focusedIndex, 1);

  // 比例夹紧在 [20, 80] 并持久化恢复
  layout = setSplitRatios(layout, { colRatio: 62.4, rowRatio: 10 });
  assert.equal(layout.colRatio, 62.4);
  assert.equal(layout.rowRatio, 20);
  saveSplitLayout(storage, layout);

  const restored = loadSplitLayout(storage, 'agent-dsh');
  assert.equal(restored.mode, '4');
  assert.equal(restored.colRatio, 62.4);
  assert.equal(restored.rowRatio, 20);
  assert.deepEqual(
    restored.panes.slice(0, 4).map((p) => p.sessionId),
    ['s-1', 's-2b', 's-3', 's-4'],
  );

  // 关闭四宫格中的第 2 个窗格，保留其余 3 个窗格
  const afterClose4 = closeSplitPane(restored, 1);
  assert.equal(afterClose4.mode, '4');
  assert.deepEqual(
    afterClose4.panes.slice(0, 3).map((p) => p.sessionId),
    ['s-1', 's-3', 's-4'],
  );

  // 双分屏关闭左侧窗格，自动回退单屏并保留右侧窗格
  let twoPane = setSplitMode(defaultSplitLayout('agent-dsh'), '2', 'agent-dsh');
  twoPane = replaceSplitPane(twoPane, 0, { agentId: 'agent-dsh', sessionId: 'left' });
  twoPane = replaceSplitPane(twoPane, 1, { agentId: 'agent-agy', sessionId: 'right' });
  const collapsed = closeSplitPane(twoPane, 0);
  assert.equal(collapsed.mode, '1');
  assert.equal(collapsed.panes[0]?.sessionId, 'right');
  assert.equal(collapsed.panes[0]?.agentId, 'agent-agy');
});

test('chatStore 跨会话并发流式写入不串台', () => {
  let state = newSession(emptyChatState(), '会话A');
  const sessionA = state.activeId!;
  state = newSession(state, '会话B');
  const sessionB = state.activeId!;

  const exA = beginExchangeInSession(state, sessionA, '来自A');
  state = exA.state;
  const exB = beginExchangeInSession(state, sessionB, '来自B');
  state = exB.state;

  state = appendDeltaInSession(state, sessionA, exA.messageId, 'A1-');
  state = appendDeltaInSession(state, sessionB, exB.messageId, 'B1-');
  state = appendDeltaInSession(state, sessionA, exA.messageId, 'A2');
  state = finishMessageInSession(state, sessionA, exA.messageId, 'done');

  const msgA = state.sessions.find((s) => s.id === sessionA)!.messages.find((m) => m.id === exA.messageId)!;
  const msgB = state.sessions.find((s) => s.id === sessionB)!.messages.find((m) => m.id === exB.messageId)!;
  assert.equal(msgA.content, 'A1-A2');
  assert.equal(msgA.status, 'done');
  assert.equal(msgB.content, 'B1-');
  assert.equal(msgB.status, 'streaming');
});


