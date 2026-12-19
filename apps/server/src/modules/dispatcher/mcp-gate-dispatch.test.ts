import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents, teams } from '../../db/schema.ts';
import { RunService } from '../runs/service.ts';
import type { McpDispatchGateDecision } from '../agent-connections/mcp-dispatch-gate.ts';
import { DispatcherService } from './service.ts';

function gate(allowed: boolean, status: McpDispatchGateDecision['status']): McpDispatchGateDecision {
  return {
    allowed,
    status,
    reason: allowed ? 'ok' : status === 'repairing' ? 'config_missing' : 'retry_exhausted',
    message: allowed ? '客户端已确认工具可用' : status === 'repairing' ? '自动修复中，等待下一次复查' : '自动恢复已达重试上限',
    nextStep: allowed ? '' : '请重新加载客户端并回报工具清单',
    requiredTools: ['search_issues'],
    missingTools: [],
    nextRetryAt: null,
    attempts: status === 'blocked' ? 3 : 1,
    maxAttempts: 3,
    snapshot: null,
  };
}

function setup(t: TestContext): {
  handle: DbHandle;
  dispatcher: DispatcherService;
  issueId: string;
  setGate: (decision: McpDispatchGateDecision) => void;
  executions: string[];
} {
  const dir = mkdtempSync(join(tmpdir(), 'daex-mcp-gate-dispatch-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  handle.db.insert(teams).values({ id: 'team-1', name: 'Team', key: 'DCL' }).run();
  handle.db.insert(agents).values({
    id: 'agent-1',
    name: 'Agent 1',
    adapterType: 'custom',
    command: 'dsh',
    maxConcurrentRuns: 2,
  }).run();
  handle.sqlite.prepare('UPDATE agents SET auto_process_mode = ? WHERE id = ?').run('assigned', 'agent-1');
  const executions: string[] = [];
  const runService = new RunService(handle, {
    executor: async (input) => {
      executions.push(input.runId);
      return { exitCode: 0, stdout: 'ok' };
    },
    runsDir: join(dir, 'runs'),
    defaultTimeoutMs: 5_000,
  });
  let current = gate(false, 'repairing');
  const dispatcher = new DispatcherService(handle, {
    runService,
    config: { backoffBaseMs: 0, leaseMs: 1_000, leaseExpireMs: 5_000 },
    capabilityGate: () => current,
  });
  const issueId = 'issue-mcp';
  handle.sqlite.prepare(
    `INSERT INTO issues (id, identifier, title, state, priority, assignee_type, assignee_id,
                         creator_type, creator_id, team_id, created_at, updated_at, version)
     VALUES (?, 'DCL-1', 'MCP 任务', 'todo', 'medium', 'agent', 'agent-1', 'user', 'u1', 'team-1',
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
  ).run(issueId);
  return {
    handle,
    dispatcher,
    issueId,
    setGate: (decision) => { current = decision; },
    executions,
  };
}

function counts(handle: DbHandle, issueId: string) {
  return {
    runs: (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM runs WHERE issue_id = ?').get(issueId) as { n: number }).n,
    job: handle.sqlite.prepare('SELECT state FROM dispatch_jobs WHERE issue_id = ?').get(issueId) as { state: string } | undefined,
    audit: handle.sqlite.prepare('SELECT action, detail FROM dispatch_audit WHERE issue_id = ? ORDER BY created_at').all(issueId) as Array<{ action: string; detail: string }>,
  };
}

test('TAN-11173：可恢复故障暂缓派单且不建 run/job，恢复后同一事项只执行一次', async (t) => {
  const { handle, dispatcher, issueId, setGate } = setup(t);

  const deferred = dispatcher.deliverToAgent(issueId, 'agent-1', 'assignee');
  assert.equal(deferred, null);
  assert.equal(counts(handle, issueId).runs, 0);
  assert.equal(counts(handle, issueId).job, undefined);

  const tick = dispatcher.tick();
  assert.equal(tick.claimed, 0);
  assert.equal(tick.blocked, 1);
  assert.equal(tick.skipped[0]?.reasons[0]?.code, 'mcp-repairing');
  assert.match(tick.skipped[0]?.reasons[0]?.message ?? '', /自动修复中/);
  assert.equal(counts(handle, issueId).runs, 0);

  const audit = counts(handle, issueId).audit;
  assert.ok(audit.some((row) => row.action === 'delivery-deferred' && row.detail.includes('mcp_config_missing')));

  // 客户端回报后同一事项继续；只启动一条 run，随后重复派单不再重复开会话。
  setGate(gate(true, 'allowed'));
  const receipt = dispatcher.deliverToAgent(issueId, 'agent-1', 'assignee');
  assert.ok(receipt?.runId, '恢复后应继续同一事项');
  assert.equal(counts(handle, issueId).runs, 1);
  const duplicate = dispatcher.deliverToAgent(issueId, 'agent-1', 'assignee');
  assert.equal(duplicate, null, '同一事项运行中不得重复派单');
  assert.equal(counts(handle, issueId).runs, 1);
});

test('TAN-11173：超出重试预算后阻塞并记录原因，不无限重试', (t) => {
  const { handle, dispatcher, issueId, setGate } = setup(t);
  setGate(gate(false, 'blocked'));
  const tick = dispatcher.tick();
  assert.equal(tick.claimed, 0);
  assert.equal(tick.blocked, 1);
  assert.equal(tick.skipped[0]?.reasons[0]?.code, 'mcp-blocked');
  assert.match(tick.skipped[0]?.reasons[0]?.message ?? '', /重试上限/);
  const audit = counts(handle, issueId).audit;
  assert.ok(audit.some((row) => row.action === 'delivery-rejected' && row.detail.includes('attempts=3/3')));
  assert.equal(counts(handle, issueId).runs, 0);
});
