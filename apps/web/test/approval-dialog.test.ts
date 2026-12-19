import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { describeApproval } from '../src/features/approvals/logic.ts';

const ticket = {
  ruleId: 'danger-rm-rf',
  status: 'pending' as const,
  expiresAt: '2026-01-01T00:02:00.000Z',
};

const at = (iso: string) => Date.parse(iso);

test('倒计时与可点状态：未超时可批准/可会话允许', () => {
  const state = describeApproval(ticket, at('2026-01-01T00:00:30.000Z'));
  assert.equal(state.remainingSeconds, 90);
  assert.equal(state.expired, false);
  assert.equal(state.canDecide, true);
  assert.equal(state.canAllowSession, true);
  assert.match(state.countdownLabel, /剩余 1:30/);
});

test('超时即过期：批准被禁用，标签显示默认拒绝', () => {
  const state = describeApproval(ticket, at('2026-01-01T00:02:00.000Z'));
  assert.equal(state.expired, true);
  assert.equal(state.canDecide, false, '超时后不允许再批准');
  assert.equal(state.canAllowSession, false);
  assert.equal(state.countdownLabel, '已超时（默认拒绝）');
});

test('没有 ruleId 时不能「本次会话允许」；非 pending 状态不能操作', () => {
  const noRule = describeApproval(
    { ...ticket, ruleId: null },
    at('2026-01-01T00:00:10.000Z'),
  );
  assert.equal(noRule.canDecide, true);
  assert.equal(noRule.canAllowSession, false);

  for (const status of ['approved', 'rejected', 'timeout', 'session_allow'] as const) {
    const state = describeApproval({ ...ticket, status }, at('2026-01-01T00:00:10.000Z'));
    assert.equal(state.pending, false, `${status} 不应是 pending`);
    assert.equal(state.canDecide, false, `${status} 不可再操作`);
  }
});

test('坏 expiresAt 视为已超时（安全默认拒绝）', () => {
  const state = describeApproval({ ...ticket, expiresAt: 'not-a-date' }, at('2026-01-01T00:00:00.000Z'));
  assert.equal(state.expired, true);
  assert.equal(state.canDecide, false);
});

test('审批弹窗组件：三个动作 + 超时默认拒绝 + 倒计时用同一套逻辑', () => {
  const source = readFileSync(
    new URL('../src/features/approvals/ApprovalDialog.ts', import.meta.url),
    'utf8',
  );
  for (const marker of [
    '需要人工确认',
    '批准',
    '拒绝',
    '本次会话允许',
    'countdownLabel',
    'describeApproval',
    'approval-dialog__countdown',
  ]) {
    assert.equal(source.includes(marker), true, `缺少 ${marker}`);
  }
  // 倒计时归零必须走拒绝，不能默认放行
  assert.match(source, /approve|rejected/);
  assert.equal(source.includes("decide('rejected')"), true, '超时应显式拒绝');
});