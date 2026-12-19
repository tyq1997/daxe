import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PRIORITY_META,
  PRIORITY_ORDER,
  isTypingTarget,
  priorityFromEvent,
  priorityFromKey,
} from '../issues/priority-model.ts';
import {
  EMPTY_SELECTION,
  archivedLabelIdsOf,
  filterLabels,
  mergeIssueLabels,
  toLabelIds,
  toggleLabel,
  type LabelGroupRecord,
  type LabelRecord,
} from './types.ts';

test('优先级规范：5 档齐全、1-4 快捷键、urgent→low 顺序与颜色', () => {
  assert.deepEqual(PRIORITY_ORDER, ['urgent', 'high', 'medium', 'low', 'none']);
  assert.equal(PRIORITY_META.urgent.shortcut, '1');
  assert.equal(PRIORITY_META.high.shortcut, '2');
  assert.equal(PRIORITY_META.medium.shortcut, '3');
  assert.equal(PRIORITY_META.low.shortcut, '4');
  assert.equal(PRIORITY_META.none.shortcut, null);
  for (const priority of PRIORITY_ORDER) {
    assert.match(PRIORITY_META[priority].color, /^#[0-9A-F]{6}$/i);
    assert.ok(PRIORITY_META[priority].icon.length >= 1);
  }
});

test('priorityFromKey：1-4 映射，0 清空，其它不处理', () => {
  assert.equal(priorityFromKey('1'), 'urgent');
  assert.equal(priorityFromKey('2'), 'high');
  assert.equal(priorityFromKey('3'), 'medium');
  assert.equal(priorityFromKey('4'), 'low');
  assert.equal(priorityFromKey('0'), 'none');
  assert.equal(priorityFromKey('5'), null);
  assert.equal(priorityFromKey('a'), null);
});

test('priorityFromEvent：列表与详情共用同一事件解析（含输入框/组合键/IME）', () => {
  assert.equal(priorityFromEvent({ key: '1' }), 'urgent');
  assert.equal(priorityFromEvent({ key: '4' }), 'low');
  // 输入框里按 1 不应改优先级
  assert.equal(
    priorityFromEvent({ key: '1', target: { tagName: 'INPUT' } as unknown as EventTarget }),
    null,
  );
  assert.equal(
    priorityFromEvent({ key: '2', target: { tagName: 'TEXTAREA' } as unknown as EventTarget }),
    null,
  );
  assert.equal(
    priorityFromEvent({
      key: '3',
      target: { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget,
    }),
    null,
  );
  // 组合键留给浏览器/系统
  assert.equal(priorityFromEvent({ key: '1', ctrlKey: true }), null);
  assert.equal(priorityFromEvent({ key: '1', metaKey: true }), null);
  assert.equal(priorityFromEvent({ key: '1', altKey: true }), null);
  // 中文输入法组合期间
  assert.equal(priorityFromEvent({ key: '1', isComposing: true }), null);
});

test('isTypingTarget：只有输入类元素算输入中', () => {
  assert.equal(isTypingTarget({ tagName: 'input' } as unknown as EventTarget), true);
  assert.equal(isTypingTarget({ tagName: 'DIV' } as unknown as EventTarget), false);
  assert.equal(
    isTypingTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget),
    true,
  );
  assert.equal(isTypingTarget(null), false);
});

test('标签多选：toggle 保持顺序、去重、过滤已删除标签', () => {
  const labels: LabelRecord[] = [
    {
      id: 'label-a',
      name: 'bug',
      color: '#EB5757',
      description: '缺陷',
      teamId: 'team-dcl',
      issueCount: 1,
      createdAt: '',
      updatedAt: '',
      version: 1,
    },
    {
      id: 'label-b',
      name: 'frontend',
      color: '#5E6AD2',
      description: null,
      teamId: 'team-dcl',
      issueCount: 0,
      createdAt: '',
      updatedAt: '',
      version: 1,
    },
  ];

  let state = toggleLabel(EMPTY_SELECTION, 'label-b');
  state = toggleLabel(state, 'label-a');
  assert.deepEqual(state.selected, ['label-b', 'label-a']);
  state = toggleLabel(state, 'label-b');
  assert.deepEqual(state.selected, ['label-a']);

  assert.deepEqual(
    toLabelIds({ selected: ['label-a', 'label-a', 'label-gone'], query: '' }, labels),
    ['label-a'],
  );

  assert.deepEqual(
    filterLabels(labels, 'bug').map((label) => label.id),
    ['label-a'],
  );
  assert.deepEqual(
    filterLabels(labels, '后端').map((label) => label.id),
    [],
  );
  assert.deepEqual(filterLabels(labels, '  ').length, 2);
});

test('TAN-11088：事项当前标签即使不在团队有效列表，也按名称合并进选择器', () => {
  const effective: LabelRecord[] = [
    {
      id: 'label-current',
      name: '前端',
      color: '#5E6AD2',
      description: null,
      teamId: 'team-a',
      issueCount: 0,
      createdAt: '',
      updatedAt: '',
      version: 1,
      source: 'team',
    },
  ];
  const attached: LabelRecord[] = [
    {
      id: 'label-history',
      name: '历史标签',
      color: '#6B6B72',
      description: null,
      teamId: 'team-old',
      issueCount: 0,
      createdAt: '',
      updatedAt: '',
      version: 1,
      groupId: 'group-retired',
    },
  ];
  const groups: LabelGroupRecord[] = [
    {
      id: 'group-retired',
      name: '已停用组',
      teamId: 'team-old',
      position: 0,
      isExclusive: false,
      isActive: false,
      replacesGroupId: null,
      labelCount: 1,
      source: 'team',
      createdAt: '',
      updatedAt: '',
      version: 1,
    },
  ];
  const merged = mergeIssueLabels(effective, attached);
  assert.deepEqual(merged.map((label) => [label.id, label.name]), [
    ['label-current', '前端'],
    ['label-history', '历史标签'],
  ]);
  assert.deepEqual(archivedLabelIdsOf(merged, groups), ['label-history']);
});
