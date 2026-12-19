import assert from 'node:assert/strict';
import test from 'node:test';
import { orderScanIssues } from './priority.ts';

test('合并优先：待审核/待合并的事项排在前面，其余保持依赖计划顺序', () => {
  const issues = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const rank = new Map([['a', 0], ['b', 1], ['c', 2], ['d', 3]]);
  const phases: Record<string, string | undefined> = { a: 'ready', b: 'approved', c: 'awaiting_review', d: 'working' };
  const order = orderScanIssues(issues, rank, (id) => phases[id]).map((issue) => issue.id);
  assert.deepEqual(order, ['b', 'c', 'a', 'd']);
});

test('没有待合并事项时保持原有计划顺序', () => {
  const issues = [{ id: 'a' }, { id: 'b' }];
  const rank = new Map([['b', 0], ['a', 1]]);
  const order = orderScanIssues(issues, rank, () => 'ready').map((issue) => issue.id);
  assert.deepEqual(order, ['b', 'a']);
});
