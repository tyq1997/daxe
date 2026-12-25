import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NativeStateRegistry,
  formatSessionAge,
  formatThinkingElapsed,
  nativeTurnSlot,
  touchSessionInList,
  visibleUserText,
  reconcileTurns,
} from './native-state.ts';

test('visibleUserText：普通消息原样返回', () => {
  assert.equal(visibleUserText('你好'), '你好');
  assert.equal(visibleUserText('第一行\n第二行'), '第一行\n第二行');
});

test('visibleUserText：剥掉末尾注入的派单指引', () => {
  const content = '在回复一个字：在\n\n<project-memory>\n用户要求让其他智能体执行事项时，可以通过 Daxe MCP 派单。\n</project-memory>';
  assert.equal(visibleUserText(content), '在回复一个字：在');
});

test('visibleUserText：剥掉末尾注入的项目交接资料', () => {
  const content = '做完了吗\n\n<project-memory>\n项目交接资料，仅供参考。\n</project-memory>';
  assert.equal(visibleUserText(content), '做完了吗');
});

test('visibleUserText：保留正文中非末尾的 project-memory 引用', () => {
  const content = '我们讨论 <project-memory> 这个标签\n然后继续';
  assert.equal(visibleUserText(content), content);
});

test('NativeStateRegistry：多窗格跨智能体并发流式写入与订阅隔离不串台', () => {
  const registry = new NativeStateRegistry();
  const dshScope = JSON.stringify([0, null, 'agent-dsh']);
  const agyScope = JSON.stringify([0, null, 'agent-agy']);

  let dshEvents = 0;
  let agyEvents = 0;
  const unsubDsh = registry.subscribeSlot(dshScope, 'sess-dsh', () => { dshEvents += 1; });
  const unsubAgy = registry.subscribeSlot(agyScope, 'sess-agy', () => { agyEvents += 1; });

  const dshCtrl = new AbortController();
  const agyCtrl = new AbortController();
  registry.startTurn(dshScope, 'sess-dsh', {
    controller: dshCtrl,
    startedAt: 1000,
    user: { id: 'u1', role: 'user', content: 'DSH 问题', status: 'done', createdAt: '2026-12-17T00:00:00Z' },
    answer: { id: 'a1', role: 'assistant', content: '', status: 'streaming', createdAt: '2026-12-17T00:00:00Z' },
  });
  assert.equal(dshEvents, 1);
  assert.equal(agyEvents, 0, 'DSH 发起对话不应触发 AGY 窗格订阅');

  registry.startTurn(agyScope, 'sess-agy', {
    controller: agyCtrl,
    startedAt: 2500,
    user: { id: 'u2', role: 'user', content: 'AGY 问题', status: 'done', createdAt: '2026-12-17T00:00:01Z' },
    answer: { id: 'a2', role: 'assistant', content: '', status: 'streaming', createdAt: '2026-12-17T00:00:01Z' },
  });
  assert.equal(dshEvents, 1);
  assert.equal(agyEvents, 1);

  registry.appendDelta(dshScope, 'sess-dsh', 'DSH 第一段 ');
  registry.appendDelta(agyScope, 'sess-agy', 'AGY 第一段 ');
  registry.appendDelta(dshScope, 'sess-dsh', 'DSH 第二段');

  assert.equal(registry.bucket(dshScope).runningTurns.get('sess-dsh')?.answer.content, 'DSH 第一段 DSH 第二段');
  assert.equal(registry.bucket(agyScope).runningTurns.get('sess-agy')?.answer.content, 'AGY 第一段 ');
  assert.equal(registry.bucket(dshScope).runningTurns.get('sess-dsh')?.startedAt, 1000);
  assert.equal(registry.bucket(agyScope).runningTurns.get('sess-agy')?.startedAt, 2500);
  assert.equal(dshEvents, 3);
  assert.equal(agyEvents, 2);

  // 结束 DSH 窗格，AGY 窗格仍独立处于流式思考态
  registry.finishTurn(dshScope, 'sess-dsh', 'done', { markUnreadForSessionId: 'sess-dsh' });
  assert.equal(registry.bucket(dshScope).runningTurns.has('sess-dsh'), false);
  assert.equal(registry.bucket(dshScope).unreadSessions.has('sess-dsh'), true);
  assert.equal(registry.bucket(agyScope).runningTurns.has('sess-agy'), true);
  assert.equal(registry.hasAnyRunning(), true);

  // AGY 异常中断仅写入 AGY 中断提示
  registry.finishTurn(agyScope, 'sess-agy', 'error', { interruptReason: '中断原因：网络超时' });
  assert.equal(registry.bucket(agyScope).interruptedTurns.get('sess-agy'), '中断原因：网络超时');
  assert.equal(registry.bucket(dshScope).interruptedTurns.size, 0);
  assert.equal(registry.hasAnyRunning(), false);

  unsubDsh();
  unsubAgy();
});

test('NativeStateRegistry：同智能体双草稿窗格槽位隔离与 session 迁移不互相覆盖', () => {
  const registry = new NativeStateRegistry();
  const scope = JSON.stringify([0, null, 'agent-1']);
  const slot1 = nativeTurnSlot(null, 'pane-1');
  const slot2 = nativeTurnSlot(null, 'pane-2');
  assert.notEqual(slot1, slot2);

  registry.startTurn(scope, slot1, {
    controller: new AbortController(),
    startedAt: 100,
    user: { id: 'u1', role: 'user', content: '窗格1', status: 'done', createdAt: '2026-12-17T00:00:00Z' },
    answer: { id: 'a1', role: 'assistant', content: '', status: 'streaming', createdAt: '2026-12-17T00:00:00Z' },
  });
  registry.startTurn(scope, slot2, {
    controller: new AbortController(),
    startedAt: 200,
    user: { id: 'u2', role: 'user', content: '窗格2', status: 'done', createdAt: '2026-12-17T00:00:00Z' },
    answer: { id: 'a2', role: 'assistant', content: '', status: 'streaming', createdAt: '2026-12-17T00:00:00Z' },
  });

  registry.migrateTurn(scope, slot1, 'thread-101');
  registry.appendDelta(scope, 'thread-101', '来自真实线程101');
  registry.appendDelta(scope, slot2, '来自草稿窗格2');

  assert.equal(registry.bucket(scope).runningTurns.get('thread-101')?.answer.content, '来自真实线程101');
  assert.equal(registry.bucket(scope).runningTurns.get(slot2)?.answer.content, '来自草稿窗格2');
  assert.equal(formatThinkingElapsed(65_000), '1分05秒');
});

test('NativeStateRegistry：applyTrace 支持流式思考追加与工具状态原地更新，finishTurn 自动收尾', () => {
  const registry = new NativeStateRegistry();
  const scope = JSON.stringify([0, null, 'agent-trace']);
  registry.startTurn(scope, 'sess-1', {
    controller: new AbortController(),
    startedAt: 1000,
    user: { id: 'u1', role: 'user', content: '查状态', status: 'done', createdAt: '2026-12-21T00:00:00Z' },
    answer: { id: 'a1', role: 'assistant', content: '', status: 'streaming', createdAt: '2026-12-21T00:00:00Z' },
  });

  registry.applyTrace(scope, 'sess-1', { id: 't0', kind: 'thinking', label: '思考', detail: '先查 ', status: 'running' }, true);
  registry.applyTrace(scope, 'sess-1', { id: 't0', kind: 'thinking', label: '思考', detail: '数据库', status: 'running' }, true);
  registry.applyTrace(scope, 'sess-1', { id: 'cmd-1', kind: 'tool', label: '运行命令 · check', toolName: 'run_command', status: 'running' });

  const running = registry.bucket(scope).runningTurns.get('sess-1')?.answer;
  assert.equal(running?.trace?.length, 2);
  assert.equal(running?.trace?.[0]?.detail, '先查 数据库');
  assert.equal(running?.trace?.[0]?.status, 'done');
  assert.equal(running?.trace?.[1]?.status, 'running');

  registry.applyTrace(scope, 'sess-1', { id: 'cmd-1', kind: 'tool', label: '运行命令 · check', toolName: 'run_command', status: 'done' });
  assert.equal(running?.trace?.[1]?.status, 'done');

  registry.applyTrace(scope, 'sess-1', { id: 'cmd-2', kind: 'tool', label: '读取文件', toolName: 'read_file', status: 'running' });
  registry.finishTurn(scope, 'sess-1', 'done');
  assert.equal(running?.trace?.[2]?.status, 'done');
});

test('多次插话保留各轮未同步内容，同文重复输入逐次核对，追平后不重复', () => {
  const row = (id: string, role: 'assistant' | 'user', content: string) =>
    ({ id, role, content, status: 'done' as const, createdAt: new Date().toISOString() });
  const turns = [1, 2, 3].map(i => ({ user: row('u'+i, 'user', '继续'), answer: row('a'+i, 'assistant', '回复'+i) }));
  const saved = [row('1','user','继续'), row('2','assistant','回复1'), row('3','user','继续')];
  const first = reconcileTurns(saved, turns);
  assert.deepEqual(first.messages.map(m => m.content), ['继续','回复1','继续','回复2','继续','回复3']);
  assert.equal(first.remaining.length, 2);
  const full = [...saved, row('4','assistant','回复2'), row('5','user','继续'), row('6','assistant','回复3')];
  const next = reconcileTurns(full, first.remaining);
  assert.deepEqual(next.messages, full);
  assert.equal(next.remaining.length, 0);
});

test('长任务额度中断后从结束时间起保留未同步内容，回读分段后不重复', () => {
  const createdAt = new Date(Date.now() - 20 * 60_000).toISOString();
  const user = { id: 'u', role: 'user' as const, content: '任务', status: 'done' as const, createdAt };
  const answer = { id: 'a', role: 'assistant' as const, content: '部分输出', status: 'error' as const,
    error: '达到上限', createdAt };
  const first = reconcileTurns([], [{ user, answer, finishedAt: new Date().toISOString() }]);
  assert.deepEqual(first.messages, [user, answer]);
  const saved = [user, { ...answer, content: '部分', id: 'a1', status: 'done' as const },
    { ...answer, content: '输出', id: 'a2' }];
  assert.deepEqual(reconcileTurns(saved, first.remaining), { messages: saved, remaining: [] });
});

test('发送消息立即刷新会话时间并置顶，且不被后端未落盘的旧时间戳回退覆盖', () => {
  const registry = new NativeStateRegistry();
  const oldTime = '2026-12-24T09:00:00.000Z';
  const newerOtherTime = '2026-12-24T20:00:00.000Z';
  const sentTime = '2026-12-24T21:48:00.000Z';

  const initial = [
    { id: 'pinned-1', updatedAt: oldTime, pinned: true, pinnedAt: '2026-12-24T10:00:00.000Z' },
    { id: 'other-1', updatedAt: newerOtherTime },
    { id: 'target-1', updatedAt: oldTime },
  ];

  // 1. 发送消息瞬间立即刷新时间并排到非置顶首位
  registry.touchSessionTimestamp('agent-codex', 'target-1', sentTime);
  const touchedList = touchSessionInList(initial, 'target-1', sentTime);
  assert.deepEqual(touchedList.map((s) => s.id), ['pinned-1', 'target-1', 'other-1']);
  assert.equal(touchedList[1]!.updatedAt, sentTime);
  assert.equal(formatSessionAge(touchedList[1]!.updatedAt, Date.parse(sentTime) + 5_000), '刚刚');

  // 2. 轮询返回旧时间戳（智能体尚未写盘/尚未回答）时，保持新时间不回退
  const polledStale = registry.reconcileSessionTimestamps('agent-codex', [
    { id: 'target-1', updatedAt: oldTime },
    { id: 'other-1', updatedAt: newerOtherTime },
  ]);
  assert.equal(polledStale[0]!.updatedAt, sentTime);

  // 3. 当服务端返回更新后的时间后，自然采用服务端时间并清理临时记录
  const serverFinishedTime = '2026-12-24T21:49:10.000Z';
  const polledFresh = registry.reconcileSessionTimestamps('agent-codex', [
    { id: 'target-1', updatedAt: serverFinishedTime },
  ]);
  assert.equal(polledFresh[0]!.updatedAt, serverFinishedTime);
});
