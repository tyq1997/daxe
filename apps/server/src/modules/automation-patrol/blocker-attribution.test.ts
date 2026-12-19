import assert from 'node:assert/strict';
import test from 'node:test';
import type { Blocker, Task } from './contracts.ts';
import {
  attributeBlocker, attributeBlockerWithSummary, blockerEvidence, blockerView, chooseFallbackModel,
  classifyBlockerCategory, type BlockerCategory,
} from './blocker-attribution.ts';
import { taskSummary } from './task-view.ts';

const samples: Array<{
  category: BlockerCategory;
  reason: string;
  evidence: RegExp;
  summary: RegExp;
  primary: string;
}> = [
  {
    category: 'quota_exceeded',
    reason: '2026-12-17 11:24:03 [workbuddy] stderr: Error 429 Too Many Requests: quota exceeded for tier=free (model=hy4-flash-free)\nat WorkBuddyRunner.turn (runner.ts:218)',
    evidence: /429 Too Many Requests/,
    summary: /额度不足或限流/,
    primary: 'switch-model',
  },
  {
    category: 'dependency_missing',
    reason: '> pnpm -w run build\nError: Cannot find module \'tsx\'\nRequire stack:\n- /home/runner/work/node_modules/.pnpm/tsx/dist/cli.js\nexit code 1',
    evidence: /Cannot find module 'tsx'/,
    summary: /缺少所需依赖或命令/,
    primary: 'show-dependency',
  },
  {
    category: 'auth_expired',
    reason: '401 Unauthorized: invalid api key for agent codex (token expired)\nrequest failed after 2 retries',
    evidence: /401 Unauthorized/,
    summary: /登录或访问凭据已过期/,
    primary: 'open-agent-settings',
  },
  {
    category: 'baseline_failure',
    reason: '合并验证失败：dev 基线 4a1b2c3 自身验证未通过\nFAIL apps/server/src/modules/sync/legacy.ts\napps/server/src/modules/sync/legacy.ts:14:9 error TS6133: \'unusedMap\' is declared but its value is never read.',
    evidence: /baseline|基线|error TS6133/,
    summary: /仓库基线验证失败/,
    primary: 'repair-baseline',
  },
  {
    category: 'merge_conflict',
    reason: 'CONFLICT (content): Merge conflict in apps/web/src/features/automation/PatrolBlockers.tsx\nAutomatic merge failed; fix conflicts and then commit the result.',
    evidence: /Merge conflict in/,
    summary: /Git 合并冲突/,
    primary: 'repair-merge',
  },
  {
    category: 'turn_timeout',
    reason: '疑似卡死：执行超过 29 分钟且未确认有效交付\n原会话仅有心跳，无首个响应',
    evidence: /疑似卡死/,
    summary: /单轮超时/,
    primary: 'retry',
  },
  {
    category: 'mcp_disconnected',
    reason: 'MCP tool list_patrol_blockers unavailable: connection closed\nmcp server disconnected after 3 attempts',
    evidence: /MCP tool|mcp server disconnected/i,
    summary: /MCP 工具连接中断/,
    primary: 'reconnect-mcp',
  },
  {
    category: 'archive_verify',
    reason: '暂未提供可验证的会话归档：原会话 codex://threads/abc 未确认归档\nmanualArchive required',
    evidence: /未确认归档/,
    summary: /归档状态尚未确认/,
    primary: 'open-session',
  },
];

test('TAN-11199：8 类真实阻塞日志都能归因、生成白话摘要与首选推荐动作', () => {
  for (const sample of samples) {
    const attribution = attributeBlocker({ reason: sample.reason, suggestion: '', at: '2026-12-17T11:24:03.000Z' });
    assert.equal(attribution.category, sample.category, sample.reason);
    assert.match(attribution.categoryLabel, /\S/);
    assert.match(attribution.summary, sample.summary);
    assert.ok(attribution.rootCauseEvidence.length > 0, '至少一行关键证据');
    assert.ok(attribution.rootCauseEvidence.length <= 3, '最多三行关键证据');
    assert.ok(attribution.rootCauseEvidence.some((line) => sample.evidence.test(line)), sample.reason);
    assert.equal(attribution.suggestedActions[0]?.id, sample.primary, sample.reason);
    assert.equal(attribution.suggestedActions[0]?.primary, true);
    assert.ok(attribution.suggestedActions.every((action) => action.label.length > 0));
    assert.equal(attribution.rawLogRef.kind, 'patrol-log');
    assert.equal(attribution.rawLogRef.action, '遇到阻塞');
  }
});

test('TAN-11199：BLOCKED 前缀被去掉，未知错误提取末段堆栈并保留兜底动作', () => {
  assert.equal(classifyBlockerCategory({ reason: 'BLOCKED: 429 Too Many Requests' }), 'quota_exceeded');
  assert.doesNotMatch(attributeBlocker({ reason: 'BLOCKED: 429 Too Many Requests', suggestion: '', at: '' }).summary, /BLOCKED/);

  const reason = '第一次尝试\n第二次尝试\n末尾未知错误 A\n末尾未知错误 B\n末尾未知错误 C';
  const evidence = blockerEvidence(reason);
  assert.deepEqual(evidence, ['末尾未知错误 A', '末尾未知错误 B', '末尾未知错误 C']);
  const unknown = attributeBlocker({ reason, suggestion: '人工检查', at: '2026-12-17T00:00:00.000Z' });
  assert.equal(unknown.category, 'unknown');
  assert.equal(unknown.suggestedActions[0]?.id, 'retry');
  assert.match(unknown.summary, /未归类/);
});

test('TAN-11199：失败原因码作为兜底分类，不覆盖更具体的日志特征', () => {
  assert.equal(classifyBlockerCategory({ reason: '执行线路暂不可用', code: 'quota-exhausted' }), 'quota_exceeded');
  assert.equal(classifyBlockerCategory({ reason: '409 conflict: 合并冲突', code: 'unknown' }), 'merge_conflict');
  assert.equal(classifyBlockerCategory({ reason: '完全未知', code: 'user-cancelled' }), 'unknown');
});

test('TAN-11199：备用模型选择跳过当前模型与重复项', () => {
  assert.equal(chooseFallbackModel(['a', 'b', 'a', 'b'], 'a'), 'b');
  assert.equal(chooseFallbackModel([undefined, '', 'a'], 'a'), undefined);
  assert.equal(chooseFallbackModel(['m1', 'm2'], undefined), 'm1');
});

test('TAN-11199：未知错误可选异步摘要，失败/超时回退规则摘要', async () => {
  const blocker = { reason: '长尾未知错误\nstack line', suggestion: '', at: '2026-12-17T00:00:00.000Z' };
  const enriched = await attributeBlockerWithSummary(blocker, {}, async () => '模型补充的白话说明。');
  assert.match(enriched.summary, /模型补充的白话说明/);
  const failed = await attributeBlockerWithSummary(blocker, {}, async () => { throw new Error('offline'); });
  assert.match(failed.summary, /未归类/);
  const timedOut = await attributeBlockerWithSummary(blocker, {}, async () => new Promise<string>(() => undefined), 300);
  assert.match(timedOut.summary, /未归类/);
});

test('TAN-11199：任务视图与 MCP 共用投影，旧字段保留且新字段完整', () => {
  const blocker: Blocker = {
    reason: '429 Too Many Requests: quota exceeded',
    suggestion: '切换付费模型或补充额度后恢复。',
    resume: 'ready',
    at: '2026-12-17T11:24:03.000Z',
    code: 'quota-exhausted',
    mode: 'manual',
    attempts: 2,
  };
  const view = blockerView(blocker, { patrolId: 'patrol-1', issueId: 'issue-1' });
  assert.equal(view.reason, blocker.reason);
  assert.equal(view.suggestion, blocker.suggestion);
  assert.equal(view.code, 'quota-exhausted');
  assert.equal(view.category, 'quota_exceeded');
  assert.equal(view.rawLogRef.issueId, 'issue-1');
  assert.equal(view.rawLogRef.patrolId, 'patrol-1');
  assert.ok(view.suggestedActions.some((action) => action.id === 'switch-model'));

  const task = {
    issueId: 'issue-1', patrolId: 'patrol-1', projectId: 'project-1', identifier: 'TAN-1', title: '阻塞事项',
    projectName: '项目', phase: 'blocked', repairs: 0, blocker,
  } as Task;
  const summary = taskSummary(task);
  assert.equal(summary.blocker?.category, 'quota_exceeded');
  assert.equal(summary.blocker?.reason, blocker.reason);
  assert.deepEqual(summary.blocker?.rootCauseEvidence, [`${blocker.reason}`]);
  assert.equal(summary.blocker?.rawLogRef.patrolId, 'patrol-1');
});
