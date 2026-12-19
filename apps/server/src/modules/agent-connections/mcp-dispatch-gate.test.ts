import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emptyMcpSnapshot,
  type McpPatrolSnapshot,
} from './mcp-patrol.ts';
import {
  McpDispatchGate,
  requiredMcpToolsForTask,
} from './mcp-dispatch-gate.ts';
import type { McpRecoveryService, McpRecoveryState } from './mcp-recovery.ts';

const NOW = new Date('2026-12-18T12:00:00.000Z');

function recoveryState(overrides: Partial<McpRecoveryState> = {}): McpRecoveryState {
  return {
    agentId: 'agent-1',
    status: 'repairing',
    reason: 'config_missing',
    message: '自动修复中，等待下一次复查',
    nextStep: '恢复期间普通会话不受影响；依赖 MCP 的新派单会暂缓。',
    attempts: 1,
    maxAttempts: 3,
    startedAt: NOW.toISOString(),
    finishedAt: null,
    nextRetryAt: new Date(NOW.getTime() + 30_000).toISOString(),
    evidenceAt: null,
    evidenceSource: null,
    backupPath: null,
    credentialRenewed: false,
    ...overrides,
  };
}

function healthy(overrides: Partial<McpPatrolSnapshot> = {}): McpPatrolSnapshot {
  return {
    ...emptyMcpSnapshot('agent-1'),
    state: 'healthy',
    reason: 'ok',
    summary: '客户端回报 3 个工具可用',
    checkedAt: NOW.toISOString(),
    evidenceAt: NOW.toISOString(),
    evidenceSource: 'client_report',
    toolCount: 3,
    clientTools: [
      'mcp__daxe__get_workspace_info',
      'mcp__daxe__search_issues',
      'mcp__daxe__list_agents',
      'mcp__daxe__create_patrol_task',
    ],
    ...overrides,
  };
}

function configured(overrides: Partial<McpPatrolSnapshot> = {}): McpPatrolSnapshot {
  return {
    ...emptyMcpSnapshot('agent-1'),
    state: 'failed',
    reason: 'config_missing',
    summary: '未找到客户端的 Daxe MCP 配置',
    checkedAt: NOW.toISOString(),
    ...overrides,
  };
}

function fakeRecovery(state: McpRecoveryState, calls: string[] = []): McpRecoveryService {
  return {
    state: () => state,
    canRetry: () => state.status !== 'blocked' && state.attempts < state.maxAttempts,
    request: () => {
      calls.push(`request:${state.agentId}`);
      return state;
    },
  } as unknown as McpRecoveryService;
}

const issue = {
  id: 'issue-1',
  title: '跑 MCP 巡检',
  description: '<!-- daxe:mcp-tools=search_issues,create_patrol_task -->',
};

test('TAN-11173：只从显式标记提取本任务必需工具，普通任务不触发 MCP 闸门', () => {
  assert.deepEqual(requiredMcpToolsForTask({ title: '普通前端任务', description: '改一个按钮样式' }), []);
  assert.deepEqual(
    requiredMcpToolsForTask({ title: '巡检', description: 'MCP 工具：search_issues、mcp__daxe__list_agents' }),
    ['search_issues', 'list_agents'],
  );
  assert.deepEqual(
    requiredMcpToolsForTask({ title: 'x', description: 'required_mcp_tools: create_patrol_task' }),
    ['create_patrol_task'],
  );
});

test('TAN-11173：未声明 MCP 工具的任务直接放行，不调用恢复', () => {
  const calls: string[] = [];
  const gate = new McpDispatchGate({
    now: () => NOW,
    loadIssue: () => ({ id: 'issue-1', title: '普通任务', description: '只改样式' }),
    patrol: () => ({ snapshot: () => configured() }),
    recovery: () => fakeRecovery(recoveryState(), calls),
  });
  const decision = gate.check('issue-1', 'agent-1');
  assert.equal(decision.allowed, true);
  assert.equal(decision.status, 'not_required');
  assert.deepEqual(calls, []);
});

test('TAN-11173：健康证据包含任务必需工具才放行；缺少工具清单或工具时阻塞', () => {
  const gate = (snapshot: McpPatrolSnapshot) => new McpDispatchGate({
    now: () => NOW,
    loadIssue: () => issue,
    patrol: () => ({ snapshot: () => snapshot }),
    recovery: () => fakeRecovery(recoveryState({ status: 'recovered' })),
  }).check('issue-1', 'agent-1');

  const allowed = gate(healthy());
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.status, 'allowed');
  assert.deepEqual(allowed.requiredTools, ['search_issues', 'create_patrol_task']);

  const noList = gate(healthy({ clientTools: [] }));
  assert.equal(noList.allowed, false);
  assert.equal(noList.reason, 'tools_not_verified');

  const missing = gate(healthy({ clientTools: ['mcp__daxe__search_issues'] }));
  assert.equal(missing.allowed, false);
  assert.equal(missing.reason, 'tool_missing');
  assert.deepEqual(missing.missingTools, ['create_patrol_task']);
});

test('TAN-11173：可恢复故障先登记修复并暂缓，重复触发不重复派单', () => {
  const calls: string[] = [];
  const gate = new McpDispatchGate({
    now: () => NOW,
    loadIssue: () => issue,
    patrol: () => ({ snapshot: () => configured() }),
    recovery: () => fakeRecovery(recoveryState(), calls),
  });
  const first = gate.check('issue-1', 'agent-1');
  const second = gate.check('issue-1', 'agent-1');
  assert.equal(first.allowed, false);
  assert.equal(first.status, 'repairing');
  assert.equal(second.status, 'repairing');
  // 闸门本身不建 run/job；恢复服务负责合并重复触发。
  assert.deepEqual(calls, [], '退避窗口内重复派单不应再次触发修复');
});

test('TAN-11173：撤销/停用/重试耗尽进入阻塞，并写明原因与下一步', () => {
  const blocked = new McpDispatchGate({
    now: () => NOW,
    loadIssue: () => issue,
    patrol: () => ({ snapshot: () => configured({ state: 'failed', reason: 'credential_revoked' }) }),
    recovery: () => fakeRecovery(recoveryState({
      status: 'blocked',
      reason: 'credential_revoked',
      attempts: 3,
      message: 'MCP 凭据已撤销，停止自动恢复',
      nextStep: '请重新授权该智能体的 MCP 连接',
    })),
  }).check('issue-1', 'agent-1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.nextStep, /重新授权/);

  const exhausted = new McpDispatchGate({
    now: () => NOW,
    loadIssue: () => issue,
    patrol: () => ({ snapshot: () => configured() }),
    recovery: () => fakeRecovery(recoveryState({
      status: 'blocked',
      reason: 'retry_exhausted',
      attempts: 3,
      maxAttempts: 3,
      message: '自动恢复已达重试上限',
      nextStep: '请重新加载客户端并回报工具清单',
    })),
  }).check('issue-1', 'agent-1');
  assert.equal(exhausted.status, 'blocked');
  assert.equal(exhausted.reason, 'retry_exhausted');
  assert.equal(exhausted.attempts, 3);
  assert.match(exhausted.nextStep, /重新加载客户端/);
});

test('TAN-11173：远程设备断线不进入本机修复，只提示恢复设备连接', () => {
  const calls: string[] = [];
  const decision = new McpDispatchGate({
    now: () => NOW,
    loadIssue: () => issue,
    patrol: () => ({ snapshot: () => configured({ state: 'failed', reason: 'device_offline' }) }),
    recovery: () => fakeRecovery(recoveryState(), calls),
  }).check('issue-1', 'agent-1');
  assert.equal(decision.allowed, false);
  assert.equal(decision.status, 'blocked');
  assert.equal(decision.reason, 'device_offline');
  assert.match(decision.nextStep, /远程设备/);
  assert.deepEqual(calls, []);
});

test('TAN-11173：等待客户端证据超时后按剩余预算继续复查，预算用尽才阻塞', () => {
  const state = recoveryState({
    status: 'awaiting_evidence',
    reason: 'no_client_evidence',
    attempts: 1,
    nextRetryAt: new Date(NOW.getTime() - 1_000).toISOString(),
  });
  const calls: string[] = [];
  const gate = new McpDispatchGate({
    now: () => NOW,
    loadIssue: () => issue,
    patrol: () => ({ snapshot: () => configured({ reason: 'no_client_evidence', state: 'unverified' }) }),
    recovery: () => fakeRecovery(state, calls),
  });
  const decision = gate.check('issue-1', 'agent-1');
  assert.equal(decision.allowed, false);
  assert.equal(decision.status, 'repairing');
  assert.deepEqual(calls, ['request:agent-1']);
});
