import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeStates,
  boardColumns,
  isCanceledState,
  isCompletedState,
  nextStateKey,
  stateCategory,
  stateLabel,
} from './model.ts';
import type { WorkflowState } from './types.ts';
import { buildBoard, nextStateFor } from '../issues/dnd/model.ts';
import { groupIssues } from '../issues/filters/grouping.ts';
import type { IssueRow } from '../issues/types.ts';

function makeState(patch: Partial<WorkflowState> & { key: string }): WorkflowState {
  return {
    id: `ws-${patch.key}`,
    teamId: 'team-a',
    name: patch.key,
    category: 'unstarted',
    position: 0,
    color: '#6B6B72',
    isActive: true,
    isDefault: false,
    replacesKey: null,
    version: 1,
    ...patch,
  };
}

function issue(id: string, state: string): IssueRow {
  return {
    id,
    identifier: id.toUpperCase(),
    title: id,
    state: state as IssueRow['state'],
    priority: 'medium',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

const ALPHA = [
  makeState({ key: 'todo', name: '待办', position: 1 }),
  makeState({ key: 'done', name: '交付', category: 'completed', position: 0 }),
  makeState({ key: 'in_progress', name: '编码', category: 'started', position: 2, isActive: false }),
];

test('团队配置决定列名、顺序与启用集合', () => {
  assert.deepEqual(
    boardColumns(ALPHA).map((column) => column.state),
    ['done', 'todo'],
  );
  assert.equal(stateLabel('done', ALPHA), '交付');
  assert.equal(stateLabel('in_progress', ALPHA), '进行中', '停用状态回退到内置标签');
  assert.equal(stateCategory('done', ALPHA), 'completed');
  assert.equal(isCompletedState('done', ALPHA), true);
  assert.equal(isCanceledState('done', ALPHA), false);
  assert.equal(activeStates(ALPHA).length, 2);
});

test('看板按团队列顺序输出；停用状态不作为键盘移动目标', () => {
  const lanes = buildBoard([issue('a', 'todo'), issue('b', 'done')], { states: ALPHA });
  assert.deepEqual(
    lanes[0]?.columns.map((column) => column.state),
    ['done', 'todo'],
  );
  assert.equal(nextStateFor('done', -1, ALPHA), null);
  assert.equal(nextStateFor('done', 1, ALPHA), 'todo');
  assert.equal(nextStateKey('todo', 1, ALPHA), null);
});

test('列表分组按团队顺序排列并用团队名称做组标题', () => {
  const groups = groupIssues([issue('a', 'todo'), issue('b', 'done')], 'status', ALPHA);
  assert.deepEqual(
    groups.map((group) => group.key),
    ['done', 'todo'],
  );
  assert.equal(groups[0]?.label, '交付');
  assert.equal(groups[1]?.label, '待办');
});

test('第七个自定义状态进入看板、分组与类别判断', () => {
  const beta = [
    ...ALPHA,
    makeState({ key: 'triage', name: '分流', category: 'unstarted', position: 3 }),
  ];
  assert.deepEqual(
    boardColumns(beta).map((column) => column.state),
    ['done', 'todo', 'triage'],
  );
  assert.equal(stateLabel('triage', beta), '分流');
  assert.equal(stateCategory('triage', beta), 'unstarted');
  const groups = groupIssues([issue('a', 'triage'), issue('b', 'done')], 'status', beta);
  assert.deepEqual(
    groups.map((group) => group.key),
    ['done', 'triage'],
  );
  assert.equal(nextStateFor('triage', 1, beta), null);
});

test('无团队配置时保持内置六态，旧页面不回归', () => {
  assert.equal(activeStates().length, 6);
  assert.deepEqual(
    boardColumns().map((column) => column.state),
    ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'],
  );
  assert.equal(nextStateFor('backlog', -1), null);
});
