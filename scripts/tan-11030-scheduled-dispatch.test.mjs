import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateEvidence } from './tan-11030-eval.mjs';
import { replayReceipt } from './tan-11030-scheduled-dispatch.mjs';

test('回传必须是同一事项与 run 的结构化重复回执', () => {
  const receipt = { duplicate: true, issueId: 'issue-a', runId: 'run-a' };
  const wrap = value => JSON.stringify([{ type: 'text', text: JSON.stringify(value) }]);
  assert.equal(replayReceipt(wrap(receipt), 'run-a', 'issue-a'), true);
  assert.equal(replayReceipt(wrap(receipt), 'run-b', 'issue-a'), false);
  assert.equal(replayReceipt(wrap(receipt), 'run-a', 'issue-b'), false);
  assert.equal(replayReceipt('assistant says duplicate: true', 'run-a', 'issue-a'), false);
});

test('父级重判实际派单证据，拒绝缺失回执及串用其它运行的摘要', () => {
  const calls = names => names.map((name, index) => ({ callId: String(index), name: 'mcp__daxe__' + name }));
  const proof = { parentRunId: 'acceptance', parentIssue: 'goal', issue: 'sub', label: 'label', timerConfig: 'config',
    timerRun: 'tick', timerPlannerRun: 'plan-run', plannerRun: 'plan-run', plannerSession: 'dsh', plan: 'plan',
    workerRun: 'external', workerSession: 'wb', comment: 'result', scheduledDeliveries: 1, createdIssues: 1,
    model: 'hy4flash', auditIds: ['1','2','3','4'], replayCallIds: ['2', '3'],
    plannerCalls: calls(['get_issue','plan_issue_dispatch','apply_dispatch_plan','apply_dispatch_plan']),
    workerCalls: calls(['claim_issue','renew_issue_lease','report_issue_result','report_issue_result']) };
  const result = scheduledDispatch => evaluateEvidence({ scheduledDispatchVersion: 1, runId: 'acceptance',
    raw: { ids: { dshIssue: 'goal' }, scheduledDispatch },
    dispatch: { checks: { modelAutonomous: { status: 'pass' } } } }).dispatch.checks.modelAutonomous.status;
  assert.equal(result(proof), 'pass');
  assert.equal(result({ ...proof, plannerCalls: [...proof.plannerCalls, { callId:'preview', name:'mcp__daxe__plan_issue_dispatch' }] }), 'pass');
  assert.equal(result({ ...proof, replayCallIds: ['2', '2'] }), 'fail');
  assert.equal(result(null), 'unverified');
  assert.equal(result({ ...proof, timerPlannerRun: 'stale-run' }), 'fail');
  assert.equal(result({ ...proof, parentRunId: 'other-parent' }), 'fail');
  assert.equal(result({ ...proof, workerCalls: proof.workerCalls.slice(1) }), 'fail');
});
