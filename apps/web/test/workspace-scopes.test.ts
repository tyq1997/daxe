import assert from 'node:assert/strict';
import test from 'node:test';
import { mapApiIssue } from '../src/features/issues/data.ts';
import { myIssues, teamIssues } from '../src/features/workspace/issue-scopes.ts';

const row = (id: string, teamId: string, creatorId = 'me') => mapApiIssue({
  id,
  identifier: `T-${id}`,
  title: id,
  state: 'todo',
  priority: 'none',
  teamId,
  creatorType: 'user',
  creatorId,
  createdAt: '2026-12-01',
  updatedAt: '2026-12-01',
});

test('真实 API 字段映射后，团队不混入其他团队，无项目事项仍计入团队', () => {
  const rows = [row('1', 'a'), row('2', 'b'), row('3', 'a', 'someone')];
  assert.deepEqual(teamIssues(rows, 'a').map((issue) => issue.id), ['1', '3']);
  assert.deepEqual(teamIssues(rows, null), []);
});

test('我的事项：已分配/已创建/已订阅各自隔离，Agent 指派不算分配给我', () => {
  const rows = [row('1', 'a'), row('2', 'b'), row('3', 'a', 'someone')];
  assert.deepEqual(myIssues(rows, 'me', 'created').map((issue) => issue.id), ['1', '2']);
  assert.deepEqual(myIssues(rows, 'me', 'subscribed', ['3']).map((issue) => issue.id), ['3']);
  assert.deepEqual(myIssues(rows, 'me', 'activity', ['3']).map((issue) => issue.id), ['1', '2', '3']);
  assert.deepEqual(myIssues(rows, null, 'created'), []);
  rows[2]!.assignee = { type: 'agent', id: 'me' };
  assert.deepEqual(myIssues(rows, 'me', 'assigned'), []);
  rows[2]!.assignee = { type: 'user', id: 'me' };
  assert.deepEqual(myIssues(rows, 'me', 'assigned').map((issue) => issue.id), ['3']);
});
