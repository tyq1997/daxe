import assert from 'node:assert/strict';
import test from 'node:test';
import { createApprovalsSource, toAssessment, type ConfirmationItem } from './approvals-source.ts';

const item: ConfirmationItem = {
  id: 'confirm-1',
  tool: 'create_issue',
  risk: 'write',
  reason: '写操作需要确认',
  affectedCount: 1,
  diff: [{ field: 'title', value: '新 issue' }],
  needsSecondConfirm: false,
};

test('toAssessment：把确认单映射为 ApprovalCard 的 assessment', () => {
  const assessment = toAssessment(item);
  assert.equal(assessment.tool, 'create_issue');
  assert.equal(assessment.risk, 'write');
  assert.equal(assessment.needsConfirmation, true);
  assert.equal(assessment.needsSecondConfirm, false);
  assert.deepEqual(assessment.diff, [{ field: 'title', value: '新 issue' }]);
});

test('createApprovalsSource：拉 pending 列表并提交决策', async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const client = {
    async get<T>(url: string) {
      calls.push({ method: 'GET', url });
      return { items: [item] } as T;
    },
    async post<T>(url: string, body?: unknown) {
      calls.push({ method: 'POST', url, body });
      return {} as T;
    },
  } as never;

  const source = createApprovalsSource(client);
  const items = await source.list();
  assert.equal(items.length, 1);
  assert.equal(calls[0]?.url, '/api/mcp-policy/confirmations');

  await source.decide('confirm 1', 'approved');
  assert.equal(calls[1]?.url, '/api/mcp-policy/confirmations/confirm%201/decision');
  assert.deepEqual(calls[1]?.body, { decision: 'approved', actor: 'user' });
});

test('batch 确认单：needsSecondConfirm 透传给卡片（>10 条二次确认）', () => {
  const batch: ConfirmationItem = {
    ...item,
    id: 'confirm-batch',
    tool: 'add_labels',
    affectedCount: 12,
    needsSecondConfirm: true,
  };
  assert.equal(toAssessment(batch).needsSecondConfirm, true);
  assert.equal(toAssessment(batch).affectedCount, 12);
});