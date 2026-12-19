import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPrivacy,
  collectChatContext,
  contextChips,
  contextToPromptText,
  estimateTokens,
  loadPrivacy,
  parseRouteTarget,
  removeContextItem,
  savePrivacy,
  trimContext,
} from '../src/features/chat/context.ts';

test('collect：从 hash 提取视图/筛选/当前 issue', () => {
  const context = collectChatContext({
    hash: '#/issues?issue=DCL-12&state=todo&priority=high&groupBy=status',
    selection: { type: 'issue', id: 'issue-12', title: '拆分任务', body: '正文描述' },
  });
  assert.equal(context.route, 'issues');
  assert.equal(context.selection?.identifier, 'DCL-12', '选择由 hash 的 issue 参数补全');
  assert.equal(context.selection?.title, '拆分任务');
  assert.equal(context.filters?.['state'], 'todo');
  assert.equal(context.filters?.['priority'], 'high');
  assert.equal(context.view?.groupBy, 'status');
});

test('隐私：includeBodies=false 时不发送描述/评论正文', () => {
  const base = collectChatContext({
    selection: { type: 'issue', id: 'i1', identifier: 'DCL-1', title: 'T', body: '敏感评论正文' },
    privacy: { includeBodies: false },
  });
  assert.equal(base.selection?.body, undefined);
  const text = contextToPromptText(base);
  assert.ok(!text.includes('敏感评论正文'));
  assert.ok(text.includes('DCL-1'));

  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  assert.deepEqual(loadPrivacy(storage), { includeBodies: true });
  savePrivacy(storage, false);
  assert.deepEqual(loadPrivacy(storage), { includeBodies: false });
});

test('预算裁剪：超预算按 recent → filters → view 顺序丢弃并标记', () => {
  const context = collectChatContext({
    selection: { type: 'issue', id: 'i1', identifier: 'DCL-1', title: '标题'.repeat(20), body: '长正文'.repeat(200) },
    filters: { state: 'todo', priority: 'high' },
    view: { name: '我的待办', groupBy: 'status' },
    recent: Array.from({ length: 8 }, (_, i) => ({ kind: 'issue' as const, id: `i${i}`, title: `最近 ${i}` })),
  });
  assert.ok(estimateTokens(contextToPromptText(context)) > 100);
  const trimmed = trimContext(context, 120);
  assert.equal(trimmed.budget?.truncated, true);
  assert.ok(trimmed.budget!.dropped.includes('recent'));
  assert.ok(trimmed.selection, 'selection 不应被整体丢弃');
  const chips = contextChips(trimmed);
  assert.ok(chips.some((chip) => chip.id === 'budget' && /已裁剪/.test(chip.label)));
});

test('chips：选中/视图/筛选可移除，移除后上下文对应字段消失', () => {
  const context = collectChatContext({
    selection: { type: 'issue', id: 'i1', identifier: 'DCL-1', title: '第一个' },
    filters: { state: 'todo' },
    view: { name: '视图 A' },
    recent: [{ kind: 'issue', id: 'i2', title: '刚才的' }],
  });
  const chips = contextChips(context);
  assert.ok(chips.find((chip) => chip.id === 'selection')?.label.includes('DCL-1'));
  const withoutSelection = removeContextItem(context, 'selection');
  assert.equal(withoutSelection.selection, undefined);
  const withoutFilters = removeContextItem(context, 'filters');
  assert.equal(withoutFilters.filters, undefined);
  assert.equal(removeContextItem(context, 'recent').recent.length, 0);
});

test('applyPrivacy：显式关闭时清正文但保留其它字段', () => {
  const context = collectChatContext({
    selection: { type: 'project', id: 'p1', title: '项目 A', body: '项目描述' },
    recent: [{ kind: 'project', id: 'p1', title: '项目 A' }],
  });
  const hidden = applyPrivacy(context, false);
  assert.equal(hidden.selection?.body, undefined);
  assert.equal(hidden.selection?.title, '项目 A');
  assert.equal(hidden.recent.length, 1);
});

test('parseRouteTarget：支持真实深链 #/issues?issue=DCL-1 与项目 #/project/:id', () => {
  assert.deepEqual(parseRouteTarget('#/issues?issue=DCL-1'), { kind: 'issue', identifier: 'DCL-1' });
  assert.deepEqual(parseRouteTarget('#/issues?issue=DCL-2&state=todo'), { kind: 'issue', identifier: 'DCL-2' });
  assert.deepEqual(parseRouteTarget('#/issue/DCL-3'), { kind: 'issue', identifier: 'DCL-3' });
  assert.deepEqual(parseRouteTarget('#/project/p-1'), { kind: 'project', id: 'p-1' });
  assert.equal(parseRouteTarget('#/issues'), null);
});
