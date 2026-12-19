import assert from 'node:assert/strict';
import test from 'node:test';
import { createTriageApi, groupByTriageState, TRIAGE_STATE_LABEL } from '../src/features/issues/triage-api.ts';
import { mapApiIssue } from '../src/features/issues/data.ts';

test('分诊 API：act 走 /api/issues/:id/triage 并透传版本与动作', async () => {
  let seen: { path: string; body: unknown } | null = null;
  const api = createTriageApi({
    post: async (path, body) => {
      seen = { path, body };
      return { id: 'i1', triageState: 'pending', triageReason: null, version: 2 };
    },
  });
  const result = await api.act('i1', 1, { action: 'enqueue', source: 'inbox', reason: '测试' });
  assert.equal(result.triageState, 'pending');
  assert.deepEqual(seen, {
    path: '/api/issues/i1/triage',
    body: { version: 1, action: 'enqueue', source: 'inbox', reason: '测试' },
  });
});

test('分诊字段映射：API 行的 triage 字段进入 IssueRow', () => {
  const issue = mapApiIssue({
    id: 'i1',
    identifier: 'ONE-1',
    title: 'T',
    state: 'todo',
    priority: 'none',
    teamId: 'team-1',
    triageState: 'pending',
    triageSource: 'inbox',
    triageReason: '来自收件箱',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  });
  assert.equal(issue.triageState, 'pending');
  assert.equal(issue.triageSource, 'inbox');
  assert.equal(issue.triageReason, '来自收件箱');
});

test('分诊分组：按状态分组且忽略非分诊项与空组', () => {
  const rows = [
    { id: '1', triageState: 'pending' },
    { id: '2', triageState: 'accepted' },
    { id: '3', triageState: 'pending' },
    { id: '4', triageState: null },
    { id: '5' },
  ];
  const groups = groupByTriageState(rows);
  assert.deepEqual(groups.map((g) => g.state), ['pending', 'accepted']);
  assert.deepEqual(groups[0]?.items.map((i) => i.id), ['1', '3']);
  assert.ok(TRIAGE_STATE_LABEL['pending']);
});
