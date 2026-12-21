import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBoard, moveIssue, nextStateFor, countByColumn, resolveDrop } from "./model.js";
function issue(patch) {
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
    assert.equal(countByColumn(board[0])['todo'], 2);
    const hidden = buildBoard(issues, { hidden: ['done', 'canceled'] });
    assert.equal(hidden[0]?.columns.length, 4);
    const lanes = buildBoard(issues, { swimlane: 'priority' });
    assert.equal(lanes.length, 2, 'high/low 两条泳道');
    assert.ok(lanes.every((lane) => lane.columns.length === 6));
});
test('moveIssue：跨列移动并重排目标列 sortOrder，源列不受影响', () => {
    const issues = [
        issue({ id: 'a', state: 'todo', sortOrder: 0 }),
        issue({ id: 'b', state: 'todo', sortOrder: 1 }),
        issue({ id: 'c', state: 'done', sortOrder: 0 }),
    ];
    const moved = moveIssue(issues, 'a', 'done', 0);
    const a = moved.find((item) => item.id === 'a');
    const c = moved.find((item) => item.id === 'c');
    assert.equal(a.state, 'done');
    assert.equal(a.sortOrder, 0);
    assert.equal(c.sortOrder, 1);
    assert.equal(moved.find((item) => item.id === 'b')?.sortOrder, 1, '源列保持');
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
    const ontoCard = resolveDrop(issues, 'a', 'c');
    assert.equal(ontoCard?.toState, 'done');
    assert.equal(ontoCard?.index, 1);
    assert.equal(resolveDrop(issues, 'missing', 'col:todo'), null);
    assert.equal(resolveDrop(issues, 'a', 'missing'), null);
});
//# sourceMappingURL=model.test.js.map