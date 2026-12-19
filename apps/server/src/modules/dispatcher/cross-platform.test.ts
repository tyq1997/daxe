import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents, teams } from '../../db/schema.ts';
import { RunService, type RunExecutor } from '../runs/service.ts';
import { ScheduleService } from '../schedule/service.ts';
import { DispatcherService } from './service.ts';

/**
 * TAN-11029 验收：不同平台之间完成派发、认领、执行与回写；
 * 重复派单不重跑；超时可恢复；无可用执行者时能给出原因。
 *
 * 全部用真实 SQLite + 真实 RunService / DispatcherService，
 * 只有「执行器」是可控 fake —— 断言的是服务端行为，不伪造平台能力。
 */

interface Harness {
  handle: DbHandle;
  dispatcher: DispatcherService;
  runService: RunService;
  /** 真实启动过的本机 run（顺序即派发顺序）。 */
  started: Array<{ runId: string; agentId: string; prompt: string }>;
  clock: { now: number };
  dir: string;
}

const TEAM = 'team-1';

function setup(
  t: TestContext,
  options: { executor?: RunExecutor; maxAttempts?: number } = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'daex-xplat-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  handle.db.insert(teams).values({ id: TEAM, name: 'Team', key: 'XPT' }).run();

  const started: Harness['started'] = [];
  const executor: RunExecutor =
    options.executor ??
    (async (input) => {
      started.push({ runId: input.runId, agentId: input.agentId, prompt: input.prompt });
      return { exitCode: 0, stdout: 'ok' };
    });

  const runService = new RunService(handle, {
    executor,
    runsDir: join(dir, 'runs'),
    defaultTimeoutMs: 5_000,
  });

  // 固定时钟：租约过期/退避都靠推进 clock 触发，不依赖真实等待。
  const clock = { now: Date.parse('2026-03-01T00:00:00.000Z') };
  const dispatcher = new DispatcherService(handle, {
    runService,
    config: {
      backoffBaseMs: 0,
      leaseMs: 2_000,
      leaseExpireMs: 60_000,
      maxAttempts: options.maxAttempts ?? 2,
    },
    now: () => new Date(clock.now),
  });

  // 记录真实执行顺序（executor 由测试覆盖时由用例自己记录）。
  return { handle, dispatcher, runService, started, clock, dir };
}

interface AgentOptions {
  id: string;
  platformId?: string;
  adapterType?: string;
  scope?: string;
  command?: string | null;
  teamId?: string | null;
  health?: string;
  autoProcessMode?: 'off' | 'assigned' | 'labeled' | 'all';
  autoProcessLabels?: string[];
  maxConcurrentRuns?: number;
  createdAt?: string;
}

function addAgent(handle: DbHandle, options: AgentOptions): void {
  handle.db
    .insert(agents)
    .values({
      id: options.id,
      name: options.id,
      adapterType: options.adapterType ?? 'custom',
      ...(options.platformId ? { platformId: options.platformId } : {}),
      scope: options.scope ?? 'local',
      command: options.command ?? 'dsh',
      teamId: options.teamId === undefined ? TEAM : options.teamId,
      health: options.health ?? 'connected',
      autoProcessMode: options.autoProcessMode ?? 'assigned',
      autoProcessLabels: JSON.stringify(options.autoProcessLabels ?? []),
      maxConcurrentRuns: options.maxConcurrentRuns ?? 1,
      ...(options.createdAt ? { createdAt: options.createdAt, updatedAt: options.createdAt } : {}),
    })
    .run();
}

function addIssue(
  handle: DbHandle,
  id: string,
  options: {
    assigneeId?: string | null;
    assigneeType?: string | null;
    state?: string;
    description?: string | null;
    priority?: string;
  } = {},
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, description, state, priority, assignee_type, assignee_id,
                           creator_type, creator_id, team_id, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'user', 'u1', ?, ?, ?, 1)`,
    )
    .run(
      id,
      `XPT-${id}`,
      `issue ${id}`,
      options.description ?? `描述 ${id}`,
      options.state ?? 'todo',
      options.priority ?? 'medium',
      options.assigneeType === undefined ? 'agent' : options.assigneeType,
      options.assigneeId === undefined ? null : options.assigneeId,
      TEAM,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
}

async function pump(dispatcher: DispatcherService, rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    dispatcher.tick();
    if (dispatcher.queue().length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function countRuns(handle: DbHandle, issueId: string): number {
  return (
    handle.sqlite.prepare('SELECT COUNT(*) AS n FROM runs WHERE issue_id = ?').get(issueId) as {
      n: number;
    }
  ).n;
}

test('跨平台：桥接平台（豆包）Worker 认领 → 载荷含目标/上下文/验收声明 → 回写结果', (t) => {
  const { handle, dispatcher } = setup(t);
  addAgent(handle, {
    id: 'agent-doubao',
    platformId: 'doubao',
    adapterType: 'external',
    scope: 'remote',
    command: null,
    autoProcessMode: 'all',
  });
  addIssue(handle, 'bridge-1', {
    assigneeType: null,
    assigneeId: null,
    description: '把导出任务跑通',
  });

  // 服务端不为桥接平台凭空起 run：只能由 Worker 真实认领。
  const tick = dispatcher.tick();
  assert.equal(tick.claimed, 0, '桥接平台不在服务端起 run');
  assert.equal(countRuns(handle, 'bridge-1'), 0, '没有 Worker 认领就不应有 run');

  const claim = dispatcher.claimExternal('agent-doubao', TEAM);
  assert.ok(claim, 'Worker 应能认领到未指派的全部可处理事项');
  assert.equal(claim.executor.platformId, 'doubao', '回执应带真实平台');
  assert.equal(claim.executor.connection, 'bridge');
  assert.equal(claim.lease.leaseSeconds, 2, '租约时长应与 dispatcher 配置一致');

  // 下发的必须是「目标 + 上下文 + 验收条件」，而不是只有标题。
  assert.equal(claim.issue.goal.identifier, 'XPT-bridge-1');
  assert.ok(claim.issue.context.description?.includes('导出任务'));
  assert.equal(claim.issue.acceptance.supported, false, '没有结构化验收条件字段时必须如实标注');
  assert.equal(claim.issue.acceptance.criteria.length, 0, '不得编造验收条目');
  assert.ok(claim.issue.acceptance.reason.includes('验收条件字段'));
  assert.match(claim.issue.promptText, /## 目标/);
  assert.match(claim.issue.promptText, /## 上下文/);
  assert.match(claim.issue.promptText, /## 验收条件/);
  assert.match(claim.issue.promptText, /暂不支持/);

  const beat = dispatcher.heartbeatExternal('agent-doubao', TEAM, claim.runId);
  assert.ok(beat.leaseUntil, '续租应返回新的租约时间');

  const report = dispatcher.reportExternal(
    'agent-doubao',
    TEAM,
    claim.runId,
    'succeeded',
    '已完成导出并附测试结果',
  );
  assert.equal(report.outcome, 'succeeded');

  const state = handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('bridge-1') as {
    state: string;
  };
  assert.equal(state.state, 'in_review', '成功后进入待审核');

  const comment = handle.sqlite
    .prepare("SELECT body FROM comments WHERE issue_id = 'bridge-1' ORDER BY rowid DESC LIMIT 1")
    .get() as { body: string };
  assert.match(comment.body, /已完成导出/);

  const job = dispatcher.recent(5).find((item) => item.issueId === 'bridge-1');
  assert.equal(job?.state, 'succeeded');
  assert.equal(job?.assignmentSource, 'all', '记录指派来源，供后续失败重派判断');

  const audit = dispatcher.auditLog(20);
  assert.ok(audit.some((item) => item.action === 'dispatch' && item.detail?.includes('external')));
});

test('跨平台：本机 CLI 平台执行时收到同一份简报', async (t) => {
  const { handle, dispatcher, started } = setup(t);
  addAgent(handle, {
    id: 'agent-codex',
    platformId: 'codex',
    adapterType: 'codex',
    command: 'codex',
    health: 'connected',
  });
  addIssue(handle, 'local-1', { assigneeId: 'agent-codex' });

  await pump(dispatcher);

  assert.equal(started.length, 1);
  assert.equal(started[0]!.agentId, 'agent-codex');
  assert.match(started[0]!.prompt, /XPT-local-1/);
  assert.match(started[0]!.prompt, /## 目标/);
  assert.match(started[0]!.prompt, /## 验收条件/);
  assert.match(started[0]!.prompt, /暂不支持/);

  const job = dispatcher.recent(5).find((item) => item.issueId === 'local-1');
  assert.equal(job?.state, 'succeeded');
  assert.equal(job?.assignmentSource, 'assignee', '显式指派的来源要留痕');
});

test('周期同步把当前配置的目标交给本机 CLI 和外部 Worker', async (t) => {
  const { handle, dispatcher, started } = setup(t);
  const schedule = new ScheduleService(handle);
  const base = { scope: 'team' as const, refId: TEAM, frequencySeconds: 30 };
  addAgent(handle, { id: 'local', platformId: 'codex', adapterType: 'codex', command: 'codex' });
  addAgent(handle, { id: 'worker', platformId: 'workbuddy', adapterType: 'external' });
  addIssue(handle, 'first', { assigneeId: 'local' });
  const config = schedule.upsert({ ...base, agentId: 'local', goal: '先核对里程碑交付记录' });
  assert.ok(dispatcher.deliverToAgent('first', 'local', 'schedule', config.id)?.runId);
  assert.equal(dispatcher.eligibleForSchedule('first'), false, '已经启动的事项应跳过下一轮投递');
  await pump(dispatcher);
  assert.match(started[0]!.prompt, /先核对里程碑交付记录/);

  schedule.upsert({ ...base, agentId: 'worker', goal: '根据标签拆分下一轮事项' });
  addIssue(handle, 'second', { assigneeId: 'worker' });
  assert.ok(dispatcher.deliverToAgent('second', 'worker', 'schedule', config.id)?.pending);
  const task = dispatcher.claimExternal('worker', TEAM);
  assert.ok(task);
  assert.equal(task.issue.context.scheduleGoal, '根据标签拆分下一轮事项');
  assert.match(task.issue.promptText, /根据标签拆分下一轮事项/);
  assert.doesNotMatch(task.issue.promptText, /先核对里程碑交付记录/);
  assert.ok(dispatcher.reportExternal('worker', TEAM, task.runId, 'succeeded', '完成'));

  addIssue(handle, 'ordinary', { assigneeId: 'worker' });
  const ordinary = dispatcher.claimExternal('worker', TEAM);
  assert.ok(ordinary);
  assert.equal(ordinary.issue.context.scheduleGoal, undefined);
  assert.doesNotMatch(ordinary.issue.promptText, /根据标签拆分下一轮事项/);
  dispatcher.reportExternal('worker', TEAM, ordinary.runId, 'succeeded', '完成');

  addIssue(handle, 'pending', { assigneeId: 'worker' });
  assert.ok(dispatcher.deliverToAgent('pending', 'worker', 'schedule', config.id)?.pending);
  schedule.upsert({ ...base, agentId: 'local', goal: '仅给新的调度 Agent' });
  const oldOffer = dispatcher.claimExternal('worker', TEAM);
  assert.ok(oldOffer);
  assert.equal(oldOffer.issue.context.scheduleGoal, undefined);
  assert.doesNotMatch(oldOffer.issue.promptText, /仅给新的调度 Agent/);
});

test('重复派单不重跑：多轮 tick 只产生一条 run', async (t) => {
  const { handle, dispatcher } = setup(t, {
    executor: async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { exitCode: 0, stdout: 'ok' };
    },
  });
  addAgent(handle, { id: 'agent-1', autoProcessMode: 'all', maxConcurrentRuns: 2 });
  addIssue(handle, 'dupe-1', { assigneeType: null, assigneeId: null });

  const first = dispatcher.tick();
  const second = dispatcher.tick();
  const third = dispatcher.tick();

  assert.equal(first.claimed, 1, '第一轮派发一次');
  assert.equal(second.claimed + third.claimed, 0, '已有活跃 run 时不再派发');
  assert.equal(countRuns(handle, 'dupe-1'), 1, '重复派单不重跑');
  await pump(dispatcher); // 等真实 run 收尾，避免测试结束后异步写已关闭的数据库。
  assert.equal(dispatcher.recent(5).find((item) => item.issueId === 'dupe-1')?.state, 'succeeded');
});

test('外部 Worker 租约超时后任务可恢复并被重新认领', (t) => {
  const { handle, dispatcher, clock } = setup(t);
  addAgent(handle, {
    id: 'agent-worker',
    platformId: 'doubao',
    adapterType: 'external',
    scope: 'remote',
    command: null,
    autoProcessMode: 'all',
  });
  addIssue(handle, 'lease-1', { assigneeType: null, assigneeId: null });

  const first = dispatcher.claimExternal('agent-worker', TEAM);
  assert.ok(first);
  // Worker 掉线：不续租，超过租约时长。
  clock.now += 10_000;
  dispatcher.tick();

  const jobAfterExpiry = handle.sqlite
    .prepare('SELECT state, attempts FROM dispatch_jobs WHERE issue_id = ?')
    .get('lease-1') as { state: string; attempts: number };
  assert.notEqual(jobAfterExpiry.state, 'running', '租约过期后不应继续占用');
  assert.equal(jobAfterExpiry.state, 'queued', '未超最大次数时回到队列等待重派');

  const second = dispatcher.claimExternal('agent-worker', TEAM);
  assert.ok(second, '恢复后应能重新认领');
  assert.notEqual(second.runId, first.runId, '重新认领是新租约，不复用旧 run');

  dispatcher.reportExternal('agent-worker', TEAM, second.runId, 'succeeded', '恢复后完成');
  const job = dispatcher.recent(5).find((item) => item.issueId === 'lease-1');
  assert.equal(job?.state, 'succeeded');
});

test('无可用执行者时说明原因：没有匹配的 Agent', (t) => {
  const { handle, dispatcher } = setup(t);
  // 只有「仅指派」模式的 Agent：不会领取未指派事项。
  addAgent(handle, { id: 'agent-assigned-only', autoProcessMode: 'assigned' });
  addIssue(handle, 'no-agent-1', { assigneeType: null, assigneeId: null });

  const explained = dispatcher.explain('no-agent-1');
  assert.equal(explained.dispatchable, false);
  assert.ok(explained.reasons.length > 0, '必须给出原因，而不是静默跳过');
  assert.ok(
    explained.reasons.some(
      (reason) => reason.code === 'no-agent-matched' || reason.code === 'agent-mode-off',
    ),
    `原因应指向「没有 Agent 参与匹配」，实际：${JSON.stringify(explained.reasons)}`,
  );

  const blockers = dispatcher.blockers(10);
  assert.equal(blockers.total, 1);
  assert.equal(blockers.items[0]?.identifier, 'XPT-no-agent-1');
  assert.equal(dispatcher.tick().claimed, 0);
});

test('无可用执行者时说明原因：平台暂不支持执行（扣子）', (t) => {
  const { handle, dispatcher } = setup(t);
  addAgent(handle, {
    id: 'agent-coze',
    platformId: 'coze',
    adapterType: 'coze',
    scope: 'local',
    command: null,
  });
  addIssue(handle, 'coze-1', { assigneeId: 'agent-coze' });

  const explained = dispatcher.explain('coze-1');
  assert.equal(explained.dispatchable, false);
  const reason = explained.reasons.find((item) => item.code === 'agent-platform-unsupported');
  assert.ok(reason, `应明确标注平台暂不支持，实际：${JSON.stringify(explained.reasons)}`);
  assert.match(reason!.message, /暂不支持/);
  assert.equal(dispatcher.tick().claimed, 0);
});

test('能力不足时展示原因：并发已满', async (t) => {
  const { handle, dispatcher } = setup(t, {
    executor: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { exitCode: 0, stdout: 'ok' };
    },
  });
  addAgent(handle, { id: 'agent-1', maxConcurrentRuns: 1 });
  addIssue(handle, 'cap-1', { assigneeId: 'agent-1' });
  addIssue(handle, 'cap-2', { assigneeId: 'agent-1' });

  dispatcher.tick();
  const explained = dispatcher.explain('cap-2');
  assert.equal(explained.dispatchable, false);
  assert.ok(
    explained.reasons.some(
      (reason) => reason.code === 'capacity-full' || reason.code === 'issue-already-running',
    ),
    `应说明并发/运行占用，实际：${JSON.stringify(explained.reasons)}`,
  );
  await pump(dispatcher);
});

test('失败重派：自动匹配的指派失败后换到另一平台的执行者', async (t) => {
  const started: string[] = [];
  const { handle, dispatcher } = setup(t, {
    executor: async (input) => {
      started.push(input.agentId);
      if (input.agentId === 'agent-a') return { exitCode: 1, stderr: 'boom' };
      return { exitCode: 0, stdout: 'ok' };
    },
  });
  addAgent(handle, {
    id: 'agent-a',
    platformId: 'codex',
    adapterType: 'codex',
    command: 'codex',
    autoProcessMode: 'all',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  addAgent(handle, {
    id: 'agent-b',
    platformId: 'deepseek-harness',
    adapterType: 'dsh',
    command: 'dsh',
    autoProcessMode: 'all',
    createdAt: '2026-01-02T00:00:00.000Z',
  });
  addIssue(handle, 'failover-1', { assigneeType: null, assigneeId: null });

  await pump(dispatcher);

  assert.deepEqual(started.slice(0, 2), ['agent-a', 'agent-b'], '第一次在 A 失败，重派应换到 B');
  const job = dispatcher.recent(5).find((item) => item.issueId === 'failover-1');
  assert.equal(job?.state, 'succeeded');
  assert.equal(job?.agentId, 'agent-b');

  const issue = handle.sqlite
    .prepare('SELECT assignee_id AS assigneeId FROM issues WHERE id = ?')
    .get('failover-1') as { assigneeId: string };
  assert.equal(issue.assigneeId, 'agent-b', '换人后指派同步更新');

  assert.ok(
    dispatcher
      .auditLog(50)
      .some((item) => item.action === 'failover' && item.detail?.includes('agent-a')),
    '换执行者要留审计',
  );
});

test('人手动指派的执行者失败后不会被自动换人', async (t) => {
  const started: string[] = [];
  const { handle, dispatcher } = setup(t, {
    maxAttempts: 2,
    executor: async (input) => {
      started.push(input.agentId);
      return { exitCode: 1, stderr: 'boom' };
    },
  });
  addAgent(handle, {
    id: 'agent-a',
    autoProcessMode: 'all',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  addAgent(handle, {
    id: 'agent-b',
    autoProcessMode: 'all',
    createdAt: '2026-01-02T00:00:00.000Z',
  });
  addIssue(handle, 'manual-1', { assigneeId: 'agent-a' });

  await pump(dispatcher);

  assert.deepEqual(started, ['agent-a', 'agent-a'], '显式指派只重试原执行者，不擅自换人');
  const job = dispatcher.recent(5).find((item) => item.issueId === 'manual-1');
  assert.equal(job?.state, 'failed');
  assert.equal(job?.attempts, 2);
});

test('人工接管：终止租约、转人工、自动派单不再抢回', (t) => {
  const { handle, dispatcher } = setup(t);
  addAgent(handle, {
    id: 'agent-worker',
    platformId: 'doubao',
    adapterType: 'external',
    scope: 'remote',
    command: null,
    autoProcessMode: 'all',
  });
  addIssue(handle, 'takeover-1', { assigneeType: null, assigneeId: null });

  const claim = dispatcher.claimExternal('agent-worker', TEAM);
  assert.ok(claim);

  const result = dispatcher.takeover('takeover-1', { actorId: 'user-9', note: '人工处理' });
  assert.equal(result.canceledRun, true);
  assert.equal(result.assignee?.id, 'user-9');
  assert.equal(result.previousAgentId, 'agent-worker');

  const run = handle.sqlite.prepare('SELECT status FROM runs WHERE id = ?').get(claim.runId) as {
    status: string;
  };
  assert.equal(run.status, 'failed', '接管后原租约终止');

  const issue = handle.sqlite
    .prepare('SELECT assignee_type AS type, assignee_id AS id FROM issues WHERE id = ?')
    .get('takeover-1') as { type: string; id: string };
  assert.equal(issue.type, 'user');
  assert.equal(issue.id, 'user-9');

  // 接管后：既不自动派发，也不能再被 Worker 领回。
  assert.equal(dispatcher.tick().claimed, 0);
  assert.equal(dispatcher.claimExternal('agent-worker', TEAM), null);

  const explained = dispatcher.explain('takeover-1');
  assert.ok(
    explained.reasons.some(
      (reason) => reason.code === 'assigned-to-human' || reason.code === 'issue-already-running',
    ),
    `应说明已被人工接管，实际：${JSON.stringify(explained.reasons)}`,
  );

  assert.ok(
    dispatcher
      .auditLog(50)
      .some((item) => item.action === 'takeover' && item.detail?.includes('user-9')),
  );
});
