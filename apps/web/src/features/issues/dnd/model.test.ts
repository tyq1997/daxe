import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBoard, moveIssue, nextStateFor, countByColumn, planReorder, resolveDrop } from './model.ts';
import type { IssueRow } from '../types.ts';

function issue(patch: Partial<IssueRow> & { id: string }): IssueRow {
  return {
    identifier: patch.id.toUpperCase(),
    title: `T-${patch.id}`,
    state: 'todo',
    priority: 'medium',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

test('buildBoard：6 列、计数、隐藏列、泳道分组', () => {
  const issues = [
    issue({ id: 'a', state: 'todo', priority: 'high', sortOrder: 1 }),
    issue({ id: 'b', state: 'todo', priority: 'high', sortOrder: 0 }),
    issue({ id: 'c', state: 'done', priority: 'low', sortOrder: 0 }),
  ];
  const board = buildBoard(issues);
  assert.equal(board.length, 1);
  assert.equal(board[0]?.columns.length, 6);
  const firstLane = board[0];
  assert.ok(firstLane);
  const todo = firstLane.columns.find((column) => column.state === 'todo');
  assert.ok(todo);
  assert.deepEqual(todo.cards.map((card) => card.id), ['b', 'a'], '按 sortOrder 排序');
  assert.equal(countByColumn(board[0]!)['todo'], 2);

  const hidden = buildBoard(issues, { hidden: ['done', 'canceled'] });
  assert.equal(hidden[0]?.columns.length, 4);

  const lanes = buildBoard(issues, { swimlane: 'priority' });
  assert.equal(lanes.length, 2, 'high/low 两条泳道');
  assert.ok(lanes.every((lane) => lane.columns.length === 6));
});

test('运行中的卡片临时置顶，保留组内顺序并允许在置顶边界拖放', () => {
  const rows = ['a', 'b', 'c', 'd'].map((id, sortOrder) => issue({ id, sortOrder }));
  const pinnedIds = new Set(['d', 'b']);
  const ids = (pins: Set<string>) => buildBoard(rows, { pinnedIds: pins })[0]!.columns
    .find((column) => column.state === 'todo')!.cards.map((card) => card.id);
  assert.deepEqual(ids(pinnedIds), ['b', 'd', 'a', 'c']);
  assert.equal(resolveDrop(rows, 'c', 'd', pinnedIds)?.index, 0);
  assert.equal(resolveDrop(rows, 'b', 'a', pinnedIds)?.index, 3);
  pinnedIds.clear();
  assert.deepEqual(ids(pinnedIds), ['a', 'b', 'c', 'd']);
});

test('moveIssue：跨列移动并重排目标列 sortOrder，源列不受影响', () => {
  const issues = [
    issue({ id: 'a', state: 'todo', sortOrder: 0 }),
    issue({ id: 'b', state: 'todo', sortOrder: 1 }),
    issue({ id: 'c', state: 'done', sortOrder: 0 }),
  ];
  const moved = moveIssue(issues, 'a', 'done', 0);
  const a = moved.find((item) => item.id === 'a')!;
  const c = moved.find((item) => item.id === 'c')!;
  assert.equal(a.state, 'done');
  assert.equal(a.sortOrder, 0);
  assert.equal(c.sortOrder, 1);
  assert.equal(moved.find((item) => item.id === 'b')?.sortOrder, 0, '源列去掉空档后重新编号');

  const clamped = moveIssue(issues, 'b', 'done', 99);
  assert.equal(clamped.find((item) => item.id === 'b')?.sortOrder, 1, '越界索引收敛到列尾');
});

test('nextStateFor：左右移动，边界返回 null', () => {
  assert.equal(nextStateFor('backlog', 1), 'todo');
  assert.equal(nextStateFor('todo', -1), 'backlog');
  assert.equal(nextStateFor('canceled', 1), null);
  assert.equal(nextStateFor('backlog', -1), null);
  assert.equal(nextStateFor('in_review', 1), 'done');
});

test('resolveDrop：列落点追加到列尾；卡片落点按目标位置；无效 id 返回 null', () => {
  const issues = [
    issue({ id: 'a', state: 'todo', sortOrder: 0 }),
    issue({ id: 'b', state: 'done', sortOrder: 0 }),
    issue({ id: 'c', state: 'done', sortOrder: 1 }),
  ];
  const toColumn = resolveDrop(issues, 'a', 'col:done');
  assert.equal(toColumn?.toState, 'done');
  assert.equal(toColumn?.index, 2);
  assert.equal(resolveDrop(issues, 'a', 'tail:done')?.index, 2, '列尾落点追加到列尾');

  const ontoCard = resolveDrop(issues, 'a', 'c');
  assert.equal(ontoCard?.toState, 'done');
  assert.equal(ontoCard?.index, 1);

  assert.equal(resolveDrop(issues, 'missing', 'col:todo'), null);
  assert.equal(resolveDrop(issues, 'a', 'missing'), null);
});

test('moveIssue：重复/稀疏旧值下末张移到首位，整列归一为 0..n-1', () => {
  const issues = [
    issue({ id: 'a', state: 'todo', sortOrder: 0, updatedAt: '2026-01-01T00:00:00.000Z' }),
    issue({ id: 'b', state: 'todo', sortOrder: 0, updatedAt: '2026-01-02T00:00:00.000Z' }),
    issue({ id: 'c', state: 'todo', sortOrder: 7, updatedAt: '2026-01-03T00:00:00.000Z' }),
  ];
  const before = buildBoard(issues)[0]!.columns.find((column) => column.state === 'todo')!;
  assert.deepEqual(before.cards.map((card) => card.id), ['a', 'b', 'c']);
  const moved = moveIssue(issues, 'c', 'todo', 0);
  assert.deepEqual(moved.map((item) => [item.id, item.sortOrder]), [
    ['a', 1],
    ['b', 2],
    ['c', 0],
  ]);
  const after = buildBoard(moved)[0]!.columns.find((column) => column.state === 'todo')!;
  assert.deepEqual(after.cards.map((card) => card.id), ['c', 'a', 'b']);
});

test('planReorder：跨列时把未显示在看板上的卡片也纳入整列顺序', () => {
  const all = [
    issue({ id: 'a', state: 'todo', sortOrder: 0 }),
    issue({ id: 'b', state: 'todo', sortOrder: 1 }),
    issue({ id: 'c', state: 'done', sortOrder: 0, version: 3 }),
    issue({ id: 'hidden', state: 'done', sortOrder: 0, version: 4 }),
  ];
  const visible = all.filter((item) => item.id !== 'hidden');
  const optimistic = moveIssue(visible, 'a', 'done', 0);
  const planned = planReorder(all, optimistic, ['todo', 'done']);
  assert.deepEqual(
    planned.filter((item) => item.state === 'done').map((item) => [item.id, item.sortOrder]),
    [
      ['a', 0],
      ['c', 1],
      ['hidden', 2],
    ],
  );
  assert.deepEqual(
    planned.filter((item) => item.state === 'todo').map((item) => [item.id, item.sortOrder]),
    [['b', 0]],
  );
  assert.equal(planned.find((item) => item.id === 'c')?.version, 3, '版本保持不变，交给服务端校验');
});

test('planReorder：乐观数组按优先级排列时仍按 sortOrder 还原整列顺序', () => {
  const all = [
    issue({ id: 'a', state: 'todo', sortOrder: 0 }),
    issue({ id: 'b', state: 'todo', sortOrder: 1 }),
    issue({ id: 'c', state: 'todo', sortOrder: 2 }),
  ];
  // 列表默认按优先级排序，数组顺序 [c,a,b] 与看板顺序 [a,b,c] 不一致。
  const optimistic = [
    { ...all[2]!, sortOrder: 2 },
    { ...all[0]!, sortOrder: 0 },
    { ...all[1]!, sortOrder: 1 },
  ];
  const planned = planReorder(all, optimistic, ['todo']);
  assert.deepEqual(
    planned.filter((item) => item.state === 'todo').map((item) => [item.id, item.sortOrder]),
    [
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ],
  );
});
