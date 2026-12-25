import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents, teams } from '../../db/schema.ts';
import { RunService, type RunExecutor } from '../runs/service.ts';
import { canClaimTriageState } from '../issues/schemas.ts';
import { AgentService } from '../agents/service.ts';
import { DispatcherService } from './service.ts';

interface Harness {
  handle: DbHandle;
  dispatcher: DispatcherService;
  runService: RunService;
  executions: string[];
  dir: string;
}

/**
 * 真实 SQLite + 真实 RunService，执行器用可控 fake：
 * 每条 issue 记录执行次数，用来断言「恰好执行一次」。
 */
function setup(t: TestContext, options: { concurrency?: number; executor?: RunExecutor; autoMode?: string } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'daex-dispatch-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  handle.db.insert(teams).values({ id: 'team-1', name: 'Team', key: 'DCL' }).run();
  handle.db
    .insert(agents)
    .values({
      id: 'agent-1',
      name: 'Agent 1',
      adapterType: 'custom',
      command: 'dsh',
      maxConcurrentRuns: options.concurrency ?? 2,
    })
    .run();
  handle.sqlite
    .prepare('UPDATE agents SET auto_process_mode = ? WHERE id = ?')
    .run(options.autoMode ?? 'assigned', 'agent-1');

  const executions: string[] = [];
  const executor: RunExecutor =
    options.executor ??
    (async (input) => {
      executions.push(input.runId);
      return { exitCode: 0, stdout: 'ok' };
    });

  const runService = new RunService(handle, {
    executor,
    runsDir: join(dir, 'runs'),
    defaultTimeoutMs: 5_000,
  });

  const dispatcher = new DispatcherService(handle, {
    runService,
    config: { backoffBaseMs: 0, leaseMs: 1_000, leaseExpireMs: 5_000 },
  });

  return { handle, dispatcher, runService, executions, dir };
}


/**
 * 反复 tick 直到队列没有 running job（或达到轮数上限），
 * 返回观察到的「同时运行」峰值，用于并发上限断言。
 */
async function pump(
  dispatcher: DispatcherService,
  rounds = 200,
): Promise<number> {
  let peak = 0;
  for (let i = 0; i < rounds; i += 1) {
    dispatcher.tick();
    const running = dispatcher.queue().filter((job) => job.state === 'running').length;
    peak = Math.max(peak, running);
    // 队列里既没有 running 也没有 queued → 全部进入终态（succeeded/failed）
    if (dispatcher.queue().length === 0) return peak;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return peak;
}

function addIssue(
  handle: DbHandle,
  id: string,
  options: {
    assigneeId?: string | null;
    assigneeType?: string | null;
    projectId?: string | null;
    priority?: string;
    state?: string;
    triageState?: string | null;
    createdAt?: string;
  } = {},
): void {
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, state, priority, assignee_type, assignee_id,
                           creator_type, creator_id, team_id, project_id, triage_state, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'user', 'u1', 'team-1', ?, ?, ?, ?, 1)`,
    )
    .run(
      id,
      `DCL-${id}`,
      `issue ${id}`,
      options.state ?? 'todo',
      options.priority ?? 'medium',
      options.assigneeType === undefined ? 'agent' : options.assigneeType,
      options.assigneeId === undefined ? 'agent-1' : options.assigneeId,
      options.projectId ?? null,
      options.triageState ?? null,
      options.createdAt ?? '2026-01-01T00:00:00.000Z',
      options.createdAt ?? '2026-01-01T00:00:00.000Z',
    );
}

/** 无资格时用于确认指派、run、队列与调度登记均未被写入。 */
function dispatchSnapshot(handle: DbHandle, issueId: string) {
  return {
    issue: handle.sqlite.prepare('SELECT assignee_id AS assigneeId, version FROM issues WHERE id = ?')
      .get(issueId) as { assigneeId: string | null; version: number },
    runs: (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM runs WHERE issue_id = ?').get(issueId) as { n: number }).n,
    job: handle.sqlite.prepare('SELECT state, run_id AS runId FROM dispatch_jobs WHERE issue_id = ?')
      .get(issueId) as { state: string; runId: string | null } | undefined,
    offer: handle.sqlite.prepare('SELECT status, run_id AS runId FROM schedule_dispatches WHERE issue_id = ?')
      .get(issueId) as { status: string; runId: string | null } | undefined,
  };
}

test('验收1：10 条 Todo + 并发上限 2 → 同时最多 2 个，每条恰好执行一次', async (t) => {
  const { handle, dispatcher, runService, executions } = setup(t, { concurrency: 2 });

  const startedIssues = new Set<string>();
  const originalStart = runService.start.bind(runService);
  runService.start = ((issueId: string, input: Parameters<typeof originalStart>[1]) => {
    startedIssues.add(issueId);
    return originalStart(issueId, input);
  }) as typeof runService.start;

  for (let i = 0; i < 10; i += 1) {
    addIssue(handle, `i${i}`, { assigneeId: 'agent-1', createdAt: `2026-01-01T00:00:0${i}.000Z` });
  }

  const peak = await pump(dispatcher);
  assert.ok(peak <= 2, `同时运行数不应超过并发上限，峰值 ${peak}`);

  const jobs = dispatcher.recent(50);
  assert.equal(jobs.length, 10, '10 条 issue 都应有 job');
  assert.equal(startedIssues.size, 10, '每条 issue 恰好被 start 一次');
  assert.ok(jobs.every((job) => job.attempts === 1), '每条只应尝试一次');
  assert.equal(executions.length, 10, '执行器应被调用 10 次（每条一次）');
});

test('新智能体默认可并行派发四条事项', async (t) => {
  const { handle, dispatcher } = setup(t);
  const agent = new AgentService(handle).create({
    name: '无单智能体并发上限',
    adapterType: 'custom',
    command: 'fixture',
  });
  assert.equal(agent.maxConcurrentRuns, null);
  for (let i = 0; i < 4; i++) addIssue(handle, `task-${i}`, { assigneeId: agent.id });
  assert.equal(await pump(dispatcher), 4);
});

test('验收2：项目默认智能体 + 5 条未指派 → 自动继承并各执行一次', async (t) => {
  const { handle, dispatcher, executions } = setup(t, { autoMode: 'all', concurrency: 5 });

  handle.sqlite
    .prepare("INSERT INTO projects (id, name, slug, default_agent_id, auto_assign_new_issues) VALUES ('p1', 'P', 'p1', 'agent-1', 1)")
    .run();
  for (let i = 0; i < 5; i += 1) {
    addIssue(handle, `u${i}`, { assigneeType: null, assigneeId: null, projectId: 'p1' });
  }

  await pump(dispatcher);

  const assigned = handle.sqlite
    .prepare("SELECT assignee_id AS assigneeId FROM issues WHERE id LIKE 'u%'")
    .all() as Array<{ assigneeId: string }>;
  assert.ok(assigned.every((row) => row.assigneeId === 'agent-1'), '应继承项目默认智能体并写回 issue');

  const activities = handle.sqlite
    .prepare("SELECT COUNT(*) AS n FROM activities WHERE kind = 'issue.updated'")
    .get() as { n: number };
  assert.ok(activities.n >= 5, '继承指派应记活动');

  assert.equal(executions.length, 5, '5 条各执行一次');
  const jobs = dispatcher.recent(20);
  assert.equal(jobs.length, 5, '不应重复派单');
});

test('验收3：暂停后不再领新单，恢复后继续；运行中的任务不受影响', async (t) => {
  const { handle, dispatcher, executions } = setup(t, { concurrency: 1 });

  addIssue(handle, 'a', { assigneeId: 'agent-1' });
  addIssue(handle, 'b', { assigneeId: 'agent-1' });

  dispatcher.tick();
  const running = dispatcher.queue().filter((job) => job.state === 'running');
  assert.equal(running.length, 1);

  dispatcher.setPaused('global', '', true);
  dispatcher.tick();
  assert.equal(dispatcher.queue().filter((job) => job.state === 'running').length, 1, '暂停后不应再起新 run');
  // 暂停期间 tick 仍会对账（但不再领新单），直到运行中的 run 落状态
  for (let i = 0; i < 100 && dispatcher.queue().some((job) => job.state === 'running'); i += 1) {
    dispatcher.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(dispatcher.queue().filter((job) => job.state === 'running').length, 0);
  assert.equal(dispatcher.recent(5).filter((job) => job.state === 'succeeded').length, 1, '暂停不打断运行中的任务');

  dispatcher.setPaused('global', '', false);
  await pump(dispatcher);

  assert.equal(executions.length, 2, '恢复后第二条被消费');
  const states = dispatcher.recent(5).map((job) => job.state).sort();
  assert.deepEqual(states, ['succeeded', 'succeeded']);
});

test('验收4：blocked_by 未完成的 issue 不会被领取', async (t) => {
  const { handle, dispatcher, executions } = setup(t, { concurrency: 2 });

  addIssue(handle, 'blocker', { assigneeId: 'agent-2' });
  addIssue(handle, 'free', { assigneeId: 'agent-1' });
  addIssue(handle, 'blocked', { assigneeId: 'agent-1' });
  handle.sqlite
    .prepare(
      `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id)
       VALUES ('rel-1', 'blocked_by', 'blocked', 'blocker', 'user', 'u1')`,
    )
    .run();

  await pump(dispatcher);

  const jobs = dispatcher.recent(10);
  assert.equal(jobs.some((job) => job.issueId === 'blocked'), false, 'blocked 的 issue 不应进队列');
  assert.equal(jobs.some((job) => job.issueId === 'free'), true, '非 blocked 的 issue 正常派单');
  assert.ok(executions.length >= 1);
});

test('验收5：连续失败 2 次后打 needs-human 并停止，不再重试', async (t) => {
  let calls = 0;
  const { handle, dispatcher } = setup(t, {
    concurrency: 1,
    executor: async () => {
      calls += 1;
      return { exitCode: 1, stdout: '', stderr: 'boom' };
    },
  });

  addIssue(handle, 'fail-1', { assigneeId: 'agent-1' });

  await pump(dispatcher);

  const [job] = dispatcher.recent(5);
  assert.equal(job?.state, 'failed');
  assert.equal(job?.attempts, 2, 'maxAttempts=2：第 2 次失败后即停止');

  const label = handle.sqlite
    .prepare("SELECT l.name AS name FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = 'fail-1'")
    .get() as { name: string } | undefined;
  assert.equal(label?.name, 'needs-human');

  const comments = handle.sqlite
    .prepare("SELECT body FROM comments WHERE issue_id = 'fail-1' AND author_id = 'dispatcher' ORDER BY rowid ASC")
    .all() as Array<{ body: string }>;
  assert.ok(comments.length >= 2, '每次失败都应在 issue 下留评论');
  assert.match(comments[0]!.body, /第 1 次失败/);
  assert.match(comments.at(-1)!.body, /needs-human/);
  assert.match(comments.at(-1)!.body, /attempts：2/);
  assert.match(comments.at(-1)!.body, /run：run-/);

  const before = calls;
  dispatcher.tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls, before, 'needs-human 后不再自动重试');
});

test('assigned 模式不领取未指派 issue；off 模式完全不领取', (t) => {
  const { handle, dispatcher } = setup(t, { autoMode: 'assigned' });
  addIssue(handle, 'unassigned', { assigneeType: null, assigneeId: null });

  dispatcher.tick();
  assert.equal(dispatcher.recent(5).length, 0, 'assigned 模式下未指派 issue 不领取');

  dispatcher.setAgentMode('agent-1', 'off');
  addIssue(handle, 'assigned-one', { assigneeId: 'agent-1' });
  dispatcher.tick();
  assert.equal(dispatcher.recent(5).length, 0, 'off 模式不领取');
});

test('租约 60s 续租：running job 的 leaseUntil 会被更新', (t) => {
  const { handle, dispatcher } = setup(t, { concurrency: 1 });
  addIssue(handle, 'lease', { assigneeId: 'agent-1' });
  dispatcher.tick();

  const [job] = dispatcher.queue();
  assert.ok(job?.leaseUntil, '认领时应写入租约');
  const before = job!.leaseUntil;
  dispatcher.renewLease('lease');
  const after = dispatcher.queue()[0]?.leaseUntil;
  assert.ok(after && after >= before!, '续租后 leaseUntil 不应回退');
});

test('运行超过 leaseExpire 也不会重复派单（tick 续租）', async (t) => {
  // 租约过期阈值设成 30ms：若不续租，第二轮 tick 必然误回收
  let executions = 0;
  const { handle, dispatcher } = setup(t, {
    concurrency: 1,
    executor: async () => {
      executions += 1;
      // 跑 300ms，远超 leaseExpireMs(30ms)
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { exitCode: 0, stdout: 'slow ok' };
    },
  });
  // 覆盖配置：租约 20ms、过期 30ms
  const slow = dispatcher as unknown as { config: { leaseMs: number; leaseExpireMs: number } };
  slow.config.leaseMs = 20;
  slow.config.leaseExpireMs = 30;

  addIssue(handle, 'slow-1', { assigneeId: 'agent-1' });

  dispatcher.tick();
  // 期间持续 tick（模拟 5s 周期），跨过多次「租约过期」
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    dispatcher.tick();
  }
  await pump(dispatcher, 80);

  assert.equal(executions, 1, '慢 run 只能执行一次');
  const jobs = dispatcher.recent(5).filter((job) => job.issueId === 'slow-1');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.state, 'succeeded');
  assert.equal(jobs[0]?.attempts, 1, '不应因误回收产生二次尝试');
});

/** 落一条已终态 run + 过期租约的 running job（模拟停机期间 run 已结束）。 */
function seedTerminalJob(
  handle: DbHandle,
  issueId: string,
  runId: string,
  runStatus: 'succeeded' | 'failed',
  attempts: number,
): void {
  const now = new Date().toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  handle.sqlite
    .prepare(
      'INSERT INTO runs (id, agent_id, issue_id, status, exit_code, error_message, created_at, updated_at, started_at, finished_at) ' +
        "VALUES (?, 'agent-1', ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(runId, issueId, runStatus, runStatus === 'succeeded' ? 0 : 1, runStatus === 'failed' ? 'boom' : null, now, now, past, now);
  handle.sqlite
    .prepare(
      'INSERT INTO dispatch_jobs (issue_id, agent_id, state, attempts, lease_until, run_id, created_at, updated_at) ' +
        "VALUES (?, 'agent-1', 'running', ?, ?, ?, ?, ?)",
    )
    .run(issueId, attempts, past, runId, now, now);
}

test('终态 succeeded + 过期租约：先对账，不 requeue、不重复执行', async (t) => {
  const { handle, dispatcher, executions } = setup(t);
  addIssue(handle, 'done-1', { assigneeId: 'agent-1' });
  seedTerminalJob(handle, 'done-1', 'run-done', 'succeeded', 1);

  dispatcher.tick();

  assert.equal(executions.length, 0, '终态 run 不得被重新执行');
  const [job] = dispatcher.recent(5);
  assert.equal(job?.state, 'succeeded', 'job 应对账为 succeeded，而不是 queued');
  assert.equal(dispatcher.queue().length, 0, '队列不应残留可再次派单的 job');
});

test('终态 failed + 过期租约：仍走失败处理（评论 + needs-human），不 requeue', async (t) => {
  const { handle, dispatcher, executions } = setup(t);
  addIssue(handle, 'fail-terminal', { assigneeId: 'agent-1' });
  seedTerminalJob(handle, 'fail-terminal', 'run-failed', 'failed', 2);

  dispatcher.tick();

  assert.equal(executions.length, 0, '终态 failed run 不得被重新执行');
  const [job] = dispatcher.recent(5);
  assert.equal(job?.state, 'failed', 'attempts=2 应直接 failed');
  const label = handle.sqlite
    .prepare("SELECT l.name AS name FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = 'fail-terminal'")
    .get() as { name: string } | undefined;
  assert.equal(label?.name, 'needs-human');
  const comment = handle.sqlite
    .prepare("SELECT body FROM comments WHERE issue_id = 'fail-terminal' ORDER BY created_at DESC LIMIT 1")
    .get() as { body: string } | undefined;
  assert.ok(comment, '终态 failed 也必须写失败评论');
  assert.match(comment!.body, /run/);
});

/** 团队自定义状态：unstarted 可领取、started 作为成功目标，旧 key 不再参与派单。 */
function seedTeamStates(handle: DbHandle, options: { reviewActive?: boolean } = {}): void {
  handle.sqlite
    .prepare(
      `INSERT INTO workflow_states (id, team_id, key, name, category, position, is_active, is_default)
       VALUES ('ws-triage', 'team-1', 'triage', '分流', 'unstarted', 0, 1, 1),
              ('ws-verify', 'team-1', 'verify', '验证', 'started', 1, ?, 0),
              ('ws-shipped', 'team-1', 'shipped', '已交付', 'completed', 2, 1, 0)`,
    )
    .run(options.reviewActive === false ? 0 : 1);
}

test('团队自定义状态：本机派单只领取 unstarted，成功后回写 started', async (t) => {
  const { handle, dispatcher, executions } = setup(t);
  seedTeamStates(handle);
  addIssue(handle, 'custom', { state: 'triage' });
  addIssue(handle, 'legacy', { state: 'todo' });

  await pump(dispatcher);

  assert.equal(executions.length, 1, '只有自定义未开始状态被领取');
  const states = handle.sqlite
    .prepare("SELECT id, state FROM issues WHERE id IN ('custom', 'legacy') ORDER BY id")
    .all() as Array<{ id: string; state: string }>;
  assert.deepEqual(states, [
    { id: 'custom', state: 'verify' },
    { id: 'legacy', state: 'todo' },
  ]);
});

test('外部 Worker 按团队状态领取和上报；无可用目标状态时保留当前状态', async (t) => {
  const { handle, dispatcher } = setup(t);
  seedTeamStates(handle);
  handle.sqlite
    .prepare("UPDATE agents SET adapter_type = 'external', team_id = 'team-1' WHERE id = 'agent-1'")
    .run();
  addIssue(handle, 'external-custom', { state: 'triage' });

  const claim = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(claim, '外部 Worker 应领到自定义状态事项');
  const report = dispatcher.reportExternal('agent-1', 'team-1', claim.runId, 'succeeded', '完成');
  assert.equal(report.outcome, 'succeeded');
  assert.equal(
    (handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('external-custom') as { state: string }).state,
    'verify',
  );

  handle.sqlite.prepare("UPDATE workflow_states SET is_active = 0 WHERE key = 'verify'").run();
  addIssue(handle, 'no-target', { state: 'triage' });
  const secondClaim = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(secondClaim, '没有审核目标时仍可领取');
  dispatcher.reportExternal('agent-1', 'team-1', secondClaim.runId, 'succeeded', '完成');
  assert.equal(
    (handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('no-target') as { state: string }).state,
    'triage',
    '没有启用中的 started 状态时保留当前状态，不做不可预测跳转',
  );
});

test('TAN-11027 返修：调度恢复复用领取资格，归档/阻塞/保留事项不可认领', async (t) => {
  const { handle, dispatcher } = setup(t);
  handle.sqlite
    .prepare("UPDATE agents SET adapter_type = 'external', team_id = 'team-1' WHERE id = 'agent-1'")
    .run();
  addIssue(handle, 'good', { state: 'todo' });
  addIssue(handle, 'archived', { state: 'todo' });
  handle.sqlite.prepare("UPDATE issues SET archived_at = ? WHERE id = 'archived'").run('2026-12-02T00:00:00.000Z');
  addIssue(handle, 'reserved', { state: 'todo' });
  handle.sqlite.prepare("UPDATE issues SET identifier = 'TAN-10100' WHERE id = 'reserved'").run();
  addIssue(handle, 'blocked', { state: 'todo' });
  addIssue(handle, 'blocker', { state: 'in_progress' });
  handle.sqlite.prepare(
    `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id)
     VALUES ('rel-block', 'blocked_by', 'blocked', 'blocker', 'user', 'u1')`,
  ).run();
  addIssue(handle, 'review', { state: 'in_review' });
  addIssue(handle, 'review-unscheduled', { state: 'in_review' });

  // 模拟调度登记过的待领事项：五条都已登记，其中三条不满足领取资格。
  const registered = ['good', 'archived', 'reserved', 'blocked', 'review'];
  for (const issueId of registered) {
    handle.sqlite.prepare(
      `INSERT INTO schedule_dispatches (id, config_id, issue_id, agent_id, status, created_at)
       VALUES (?, 'config-1', ?, 'agent-1', 'pending', ?)`,
    ).run(`offer-${issueId}`, issueId, '2026-12-02T00:00:00.000Z');
  }

  const claimed: string[] = [];
  for (let i = 0; i < registered.length + 1; i += 1) {
    const task = dispatcher.claimExternal('agent-1', 'team-1');
    if (!task) break;
    claimed.push(task.issue.id);
    const report = dispatcher.reportExternal('agent-1', 'team-1', task.runId, 'succeeded', '完成');
    assert.equal(report.outcome, 'succeeded');
  }
  assert.deepEqual(claimed.sort(), ['good', 'review'],
    '只有合格事项与显式登记的审核中事项可重投；归档/阻塞/保留事项必须排除');
  assert.equal(claimed.includes('review-unscheduled'), false, '未登记的审核中事项不进入普通派单');

  const statuses = handle.sqlite.prepare(
    `SELECT issue_id AS issueId, status FROM schedule_dispatches WHERE issue_id IN
       ('archived', 'reserved', 'blocked') ORDER BY issue_id`,
  ).all() as Array<{ issueId: string; status: string }>;
  assert.deepEqual(statuses, [
    { issueId: 'archived', status: 'pending' },
    { issueId: 'blocked', status: 'pending' },
    { issueId: 'reserved', status: 'pending' },
  ], '被排除事项不能留下 Worker run 或改变登记状态');
  const runs = handle.sqlite.prepare(
    "SELECT issue_id AS issueId FROM runs WHERE issue_id IN ('archived', 'reserved', 'blocked', 'review-unscheduled')",
  ).all() as Array<{ issueId: string }>;
  assert.deepEqual(runs, [], '被排除事项不得创建真实 run');
});

test('TAN-11027 返修：只有团队启用的审核状态可重投', (t) => {
  const { handle, dispatcher } = setup(t);
  seedTeamStates(handle);
  handle.sqlite
    .prepare("UPDATE agents SET adapter_type = 'external', team_id = 'team-1' WHERE id = 'agent-1'")
    .run();
  addIssue(handle, 'custom-review', { state: 'verify' });
  addIssue(handle, 'stale-review', { state: 'in_review' });
  for (const issueId of ['custom-review', 'stale-review']) {
    handle.sqlite.prepare(
      `INSERT INTO schedule_dispatches (id, config_id, issue_id, agent_id, status, created_at)
       VALUES (?, 'config-1', ?, 'agent-1', 'pending', ?)`,
    ).run(`offer-${issueId}`, issueId, '2026-12-02T00:00:00.000Z');
  }
  const task = dispatcher.claimExternal('agent-1', 'team-1');
  assert.equal(task?.issue.id, 'custom-review', '团队配置中的审核状态可重投');
  dispatcher.reportExternal('agent-1', 'team-1', task!.runId, 'succeeded', '完成');
  assert.equal(dispatcher.claimExternal('agent-1', 'team-1'), null,
    '旧审核状态未启用时不再具备重投资格');
});

test('TAN-11000：外部 Agent 重复上报幂等、主动释放后任务回队列可被重新认领', (t) => {
  const { handle, dispatcher } = setup(t);
  seedTeamStates(handle);
  handle.sqlite
    .prepare("UPDATE agents SET adapter_type = 'external', team_id = 'team-1', auto_process_mode = 'assigned' WHERE id = 'agent-1'")
    .run();
  addIssue(handle, 'idem', { assigneeId: 'agent-1', state: 'triage' });

  const claim = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(claim, '应领到事项');
  const before = (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM comments WHERE issue_id = ?').get('idem') as { n: number }).n;
  const first = dispatcher.reportExternal('agent-1', 'team-1', claim.runId, 'succeeded', '完成一次');
  const second = dispatcher.reportExternal('agent-1', 'team-1', claim.runId, 'succeeded', '重复上报');
  assert.deepEqual(second, { runId: claim.runId, outcome: 'succeeded', issueId: first.issueId });
  const after = (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM comments WHERE issue_id = ?').get('idem') as { n: number }).n;
  assert.equal(after - before, 1, '重复上报不重复写评论');
  const doneEvents = (handle.sqlite.prepare("SELECT COUNT(*) AS n FROM run_events WHERE run_id = ? AND seq = 2 AND type = 'done'").get(claim.runId) as { n: number }).n;
  assert.equal(doneEvents, 1, '重复上报不重复写终态事件');

  // 另领一条后主动释放 → 任务回到 queued，可被同团队其他 Agent 再认领。
  addIssue(handle, 'release', { assigneeId: 'agent-1', state: 'triage' });
  const toRelease = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(toRelease, '应领到待释放事项');
  const released = dispatcher.releaseExternal('agent-1', 'team-1', toRelease.runId);
  assert.equal(released.released, true);
  const job = dispatcher.queue().find((entry) => entry.issueId === 'release');
  assert.equal(job?.state, 'queued', '释放后任务回到队列');
  assert.throws(
    () => dispatcher.releaseExternal('agent-1', 'team-1', toRelease.runId),
    /没有此任务的有效租约/,
    '重复释放被拒绝',
  );
});

test('TAN-11000 返修：A 自动认领并释放后，满足标签规则的 B 能实际领取新租约', (t) => {
  const { handle, dispatcher } = setup(t);
  seedTeamStates(handle);
  // 两个同团队 external Agent：A 用 all 模式先领，B 用 labeled 规则按标签领取。
  handle.sqlite
    .prepare("UPDATE agents SET adapter_type = 'external', team_id = 'team-1', auto_process_mode = 'all' WHERE id = 'agent-1'")
    .run();
  handle.db.insert(agents).values({
    id: 'agent-2', name: 'Agent 2', adapterType: 'external', command: 'dsh',
    maxConcurrentRuns: 2, teamId: 'team-1', autoProcessMode: 'labeled',
    autoProcessLabels: JSON.stringify(['shared']),
  }).run();
  handle.sqlite.prepare("UPDATE agents SET team_id = 'team-1' WHERE id IN ('agent-1', 'agent-2')").run();

  // 未指派事项，带一个 B 能命中的标签。
  addIssue(handle, 'shareable', { assigneeId: null, assigneeType: null, state: 'triage' });
  handle.sqlite.prepare("INSERT OR IGNORE INTO labels (id, name, team_id) VALUES ('label-shared', 'shared', 'team-1')").run();
  handle.sqlite.prepare("INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES ('shareable', 'label-shared')").run();

  // A 自动认领：未指派 + all 模式 → 产生自动指派（assignClaim 写入）。
  const claimA = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(claimA, 'A 应自动认领未指派事项');
  assert.equal(
    (handle.sqlite.prepare('SELECT assignee_id AS id FROM issues WHERE id = ?').get('shareable') as { id: string }).id,
    'agent-1',
    '自动认领写入指派给 A',
  );

  // A 释放 → 只撤销本次认领产生的指派。
  const released = dispatcher.releaseExternal('agent-1', 'team-1', claimA.runId);
  assert.equal(released.autoAssignedCleared, true, '释放识别为自动指派并清除');
  assert.equal(
    (handle.sqlite.prepare('SELECT assignee_id AS id FROM issues WHERE id = ?').get('shareable') as { id: string | null }).id,
    null,
    '释放后指派被清除，事项回到可共享认领状态',
  );

  // 让 A 不再领取，B 成为唯一满足标签规则的 Agent。
  handle.sqlite.prepare("UPDATE agents SET auto_process_mode = 'off' WHERE id = 'agent-1'").run();
  const claimB = dispatcher.claimExternal('agent-2', 'team-1');
  assert.ok(claimB, 'B 应按标签规则实际领取到 A 释放的事项');
  assert.equal(claimB.issue.id, 'shareable', 'B 领到的正是被释放的事项');
  assert.equal(
    (handle.sqlite.prepare('SELECT assignee_id AS id FROM issues WHERE id = ?').get('shareable') as { id: string }).id,
    'agent-2',
    'B 获得新指派',
  );
  const job = handle.sqlite.prepare('SELECT agent_id AS agentId, run_id AS runId FROM dispatch_jobs WHERE issue_id = ?').get('shareable') as { agentId: string; runId: string };
  assert.equal(job.agentId, 'agent-2', '队列记录归 B');
  assert.equal(job.runId, claimB.runId, 'B 获得新租约 runId');

  // 对照：手动指派的事项被释放后仍保留指派。
  handle.sqlite.prepare("UPDATE agents SET auto_process_mode = 'all' WHERE id = 'agent-1'").run();
  addIssue(handle, 'manual', { assigneeId: 'agent-1', assigneeType: 'agent', state: 'triage' });
  const claimManual = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(claimManual && claimManual.issue.id === 'manual', 'A 领到手动指派事项');
  const releasedManual = dispatcher.releaseExternal('agent-1', 'team-1', claimManual.runId);
  assert.equal(releasedManual.autoAssignedCleared, false, '手动指派不被识别为自动指派');
  assert.equal(
    (handle.sqlite.prepare('SELECT assignee_id AS id FROM issues WHERE id = ?').get('manual') as { id: string }).id,
    'agent-1',
    '释放后手动指派保留',
  );
});
test('TAN-11008 返修②：blocks 与 blocked_by 两方向都按 blocker 状态决定候选', async (t) => {
  const { handle, dispatcher } = setup(t, { concurrency: 2 });
  addIssue(handle, 'a', { assigneeId: 'agent-1' });
  addIssue(handle, 'b', { assigneeId: 'agent-1' });
  addIssue(handle, 'c', { assigneeId: 'agent-1' });
  addIssue(handle, 'd', { assigneeId: 'agent-1' });

  // UI 默认写入的方向：A blocks B。
  handle.sqlite
    .prepare(
      `INSERT INTO issue_relations (id,type,issue_id,related_issue_id,created_by_type,created_by_id)
       VALUES ('rel-blocks','blocks','a','b','user','u1')`,
    )
    .run();
  // 兼容既有记录的方向：D blocked_by C。
  handle.sqlite
    .prepare(
      `INSERT INTO issue_relations (id,type,issue_id,related_issue_id,created_by_type,created_by_id)
       VALUES ('rel-blocked-by','blocked_by','d','c','user','u1')`,
    )
    .run();

  const candidateIds = (): string[] => dispatcher.candidates().map((issue) => issue.id);
  assert.equal(candidateIds().includes('b'), false, 'A blocks B 且 A 未完成时，B 不应成为候选');
  assert.equal(candidateIds().includes('d'), false, 'D blocked_by C 且 C 未完成时，D 不应成为候选');
  assert.ok(candidateIds().includes('a') && candidateIds().includes('d') === false);

  handle.sqlite.prepare("UPDATE issues SET state = 'done', version = version + 1 WHERE id IN ('a','c')").run();

  const after = candidateIds();
  assert.ok(after.includes('b'), 'A 完成后，blocks 方向的 B 恢复可认领');
  assert.ok(after.includes('d'), 'C 完成后，blocked_by 方向的 D 恢复可认领');
});

test('TAN-11008 返修②：A blocks B 时 B 不被认领，A 完成后 B 恢复认领', async (t) => {
  const { handle, dispatcher } = setup(t, { concurrency: 2 });
  addIssue(handle, 'a', { assigneeId: 'agent-1' });
  addIssue(handle, 'b', { assigneeId: 'agent-1' });
  handle.sqlite
    .prepare(
      `INSERT INTO issue_relations (id,type,issue_id,related_issue_id,created_by_type,created_by_id)
       VALUES ('rel-blocks','blocks','a','b','user','u1')`,
    )
    .run();

  await pump(dispatcher);
  let jobs = dispatcher.recent(10);
  assert.ok(jobs.some((job) => job.issueId === 'a'), '阻塞方 A 正常派单');
  assert.equal(jobs.some((job) => job.issueId === 'b'), false, 'A 未完成时 B 不应被认领');

  handle.sqlite.prepare("UPDATE issues SET state = 'done', version = version + 1 WHERE id = 'a'").run();
  await pump(dispatcher);
  jobs = dispatcher.recent(10);
  assert.ok(jobs.some((job) => job.issueId === 'b'), 'A 完成后 B 恢复可认领');
});

// ---------------------------------------------------------------- TAN-11021 返修：分诊资格

test('分诊资格逐状态：仅 accepted 与非分诊项可认领，其余状态即使 state=todo 也拒绝', (t) => {
  const { handle, dispatcher } = setup(t, { concurrency: 10 });
  addIssue(handle, 'plain');
  for (const state of ['pending', 'accepted', 'deferred', 'rejected', 'duplicate']) {
    addIssue(handle, state, { triageState: state });
  }

  const candidateIds = dispatcher.candidates().map((issue) => issue.id).sort();
  assert.deepEqual(candidateIds, ['accepted', 'plain']);

  // 本机调度入口（tick）同样只认领这两条。
  handle.sqlite.prepare("UPDATE agents SET auto_process_mode = 'all' WHERE id = 'agent-1'").run();
  const result = dispatcher.tick();
  assert.equal(result.claimed, 2, '仅 accepted 与非分诊项被认领');
  const claimedIds = dispatcher.recent(50).map((job) => job.issueId).sort();
  assert.deepEqual(claimedIds, ['accepted', 'plain']);

  // 明确各状态的调度行为（供契约测试与后续状态扩展使用）。
  assert.equal(canClaimTriageState(null), true);
  assert.equal(canClaimTriageState('accepted'), true);
  assert.equal(canClaimTriageState('pending'), false);
  assert.equal(canClaimTriageState('deferred'), false);
  assert.equal(canClaimTriageState('rejected'), false);
  assert.equal(canClaimTriageState('duplicate'), false);
  assert.equal(canClaimTriageState('unknown-future-state'), false);
});

test('accepted 只是分诊资格，仍需满足操作状态/阻塞/暂停等其他条件', (t) => {
  const { handle, dispatcher } = setup(t);
  addIssue(handle, 'wrong-state', { triageState: 'accepted', state: 'done' });
  addIssue(handle, 'no-agent', { triageState: 'accepted', assigneeType: null, assigneeId: null });
  addIssue(handle, 'blocked', { triageState: 'accepted' });
  addIssue(handle, 'blocker', { state: 'todo' });
  handle.sqlite
    .prepare(
      `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id)
       VALUES ('rel-1', 'blocked_by', 'blocked', 'blocker', 'user', 'u1')`,
    )
    .run();
  dispatcher.setPaused('agent', 'agent-1', true);
  addIssue(handle, 'agent-paused', { triageState: 'accepted' });

  // candidates() 只负责「状态类别 + 分诊资格 + 阻塞」；指派/暂停/并发在 tick 内继续判定。
  assert.deepEqual(
    dispatcher.candidates().map((issue) => issue.id).sort(),
    ['agent-paused', 'blocker', 'no-agent'],
    'wrong-state 与 blocked 在候选阶段被排除',
  );
  assert.equal(dispatcher.tick().claimed, 0, 'accepted 但其他条件不满足时仍不可认领');
});

test('两个调度入口共用资格：claimExternal 也不会领走未接受的分诊项', (t) => {
  const { handle, dispatcher } = setup(t);
  handle.sqlite
    .prepare("UPDATE agents SET adapter_type = 'external', team_id = 'team-1' WHERE id = 'agent-1'")
    .run();
  addIssue(handle, 'ext-pending', { triageState: 'pending' });
  addIssue(handle, 'ext-accepted', { triageState: 'accepted' });

  const first = dispatcher.claimExternal('agent-1', 'team-1');
  assert.equal(first?.issue.id, 'ext-accepted', '外部 Worker 应领取已接受项');
  const second = dispatcher.claimExternal('agent-1', 'team-1');
  assert.equal(second, null, '待分诊项不应被外部 Worker 领走');
});

test('分诊流转：pending 被拒绝，accept 后恢复可认领', async (t) => {
  const { handle, dispatcher } = setup(t, { concurrency: 5 });
  addIssue(handle, 'flow', { triageState: 'pending' });

  await pump(dispatcher);
  assert.equal(dispatcher.recent(50).length, 0, '待分诊时不应被认领');

  handle.sqlite.prepare("UPDATE issues SET triage_state = 'accepted' WHERE id = 'flow'").run();
  await pump(dispatcher);
  assert.deepEqual(dispatcher.recent(50).map((job) => job.issueId), ['flow'], '接受后可认领');
});


test('TAN-11027 返修：筛选后归档/双向阻塞/退分诊，登记与本机启动不写状态', (t) => {
  const { handle, dispatcher } = setup(t);
  const ids = ['archive-after-filter', 'blocked-by-after-filter', 'blocks-after-filter', 'triage-after-filter'];
  for (const id of ids) addIssue(handle, id);
  addIssue(handle, 'local-blocker', { assigneeId: null, assigneeType: null, state: 'in_progress' });
  addIssue(handle, 'target-blocker', { assigneeId: null, assigneeType: null, state: 'in_progress' });

  assert.deepEqual(
    dispatcher.candidates().map((issue) => issue.id).filter((id) => ids.includes(id)).sort(),
    [...ids].sort(),
    '筛选时四条都具备资格',
  );

  handle.sqlite.prepare("UPDATE issues SET archived_at = ? WHERE id = 'archive-after-filter'")
    .run('2026-12-03T00:00:00.000Z');
  handle.sqlite.prepare(
    `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id)
     VALUES ('rel-blocked-by', 'blocked_by', 'blocked-by-after-filter', 'local-blocker', 'user', 'u1')`,
  ).run();
  handle.sqlite.prepare(
    `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id)
     VALUES ('rel-blocks', 'blocks', 'target-blocker', 'blocks-after-filter', 'user', 'u1')`,
  ).run();
  handle.sqlite.prepare("UPDATE issues SET triage_state = 'deferred' WHERE id = 'triage-after-filter'").run();

  for (const id of ids) {
    const before = dispatchSnapshot(handle, id);
    assert.equal(dispatcher.deliverToAgent(id, 'agent-1', 'schedule', 'config-1'), null, `${id} 已失去资格`);
    assert.deepEqual(dispatchSnapshot(handle, id), before, `${id} 的指派/队列/run/调度状态必须原样`);
  }
  assert.equal(dispatcher.tick().claimed, 0, '启动前实时复核，不应起任何本机 run');
});

test('TAN-11027 返修：团队配置筛选后变更，登记与启动均拒绝', (t) => {
  const { handle, dispatcher } = setup(t);
  addIssue(handle, 'config-change');
  assert.ok(dispatcher.candidates().some((issue) => issue.id === 'config-change'), '原团队缺省配置下可领取');
  seedTeamStates(handle); // 只有 triage 属于未开始类别，todo 不再可领取
  const before = dispatchSnapshot(handle, 'config-change');
  assert.equal(dispatcher.deliverToAgent('config-change', 'agent-1', 'schedule', 'config-1'), null);
  assert.deepEqual(dispatchSnapshot(handle, 'config-change'), before);
  assert.equal(dispatcher.tick().claimed, 0);
  assert.deepEqual(dispatchSnapshot(handle, 'config-change').job, undefined);
});

test('TAN-11027 返修：未指派事项首次 auto claim 后正常确认，不反复重投', (t) => {
  const { handle, dispatcher } = setup(t, { concurrency: 10, autoMode: 'all' });
  handle.sqlite.prepare(
    "UPDATE agents SET adapter_type = 'external', team_id = 'team-1', auto_process_mode = 'all' WHERE id = 'agent-1'",
  ).run();
  addIssue(handle, 'auto-unassigned', { assigneeId: null, assigneeType: null });
  handle.sqlite.prepare(
    `INSERT INTO schedule_dispatches (id, config_id, issue_id, agent_id, status, created_at)
     VALUES ('offer-auto', 'cfg-auto', 'auto-unassigned', 'agent-1', 'pending', ?)`,
  ).run('2026-01-01T00:00:00.000Z');

  const before = handle.sqlite.prepare('SELECT version FROM issues WHERE id = ?')
    .get('auto-unassigned') as { version: number };
  assert.equal(before.version, 1);
  const task = dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(task, '未指派事项可由 auto 模式真实领取');
  assert.equal(task.issue.id, 'auto-unassigned');

  // 自动指派会把 version +1；回执必须取领取事务结束后的最终版本，不能取指派前的值。
  const afterClaim = handle.sqlite.prepare('SELECT version, assignee_id AS assigneeId FROM issues WHERE id = ?')
    .get('auto-unassigned') as { version: number; assigneeId: string };
  assert.equal(afterClaim.assigneeId, 'agent-1');
  assert.equal(afterClaim.version, 2, '首次 auto claim 写入自动指派');
  assert.equal(task.issue.version, afterClaim.version, 'Worker 载荷版本等于领取结束后的版本');
  const offer = handle.sqlite.prepare(
    `SELECT status, run_id AS runId, claimed_version AS claimedVersion,
            claimed_hash AS claimedHash, claimed_payload_hash AS claimedPayloadHash
       FROM schedule_dispatches WHERE issue_id = 'auto-unassigned'`,
  ).get() as {
    status: string; runId: string; claimedVersion: number; claimedHash: string; claimedPayloadHash: string;
  };
  assert.equal(offer.status, 'claimed');
  assert.equal(offer.runId, task.runId);
  assert.equal(offer.claimedVersion, 2, '回执绑定指派后的最终版本');
  assert.ok(offer.claimedHash);
  assert.ok(offer.claimedPayloadHash, '回执绑定实际载荷');

  assert.equal(
    dispatcher.confirmScheduleDelivery('auto-unassigned', 'agent-1'), task.runId,
    '首次 auto claim 可直接确认，不被领取自身的版本变化误判为陈旧',
  );
  assert.equal(
    (handle.sqlite.prepare("SELECT status FROM schedule_dispatches WHERE issue_id = 'auto-unassigned'").get() as { status: string }).status,
    'confirmed',
  );
  assert.equal(dispatcher.claimExternal('agent-1', 'team-1'), null, '确认后不重复领取');

  dispatcher.reportExternal('agent-1', 'team-1', task.runId, 'succeeded', '完成');
  assert.equal(
    (handle.sqlite.prepare("SELECT COUNT(*) AS n FROM schedule_dispatches WHERE issue_id = 'auto-unassigned'").get() as { n: number }).n,
    1, '只有一条调度登记，未被反复重投',
  );
  assert.equal(dispatcher.claimExternal('agent-1', 'team-1'), null, '回报后也不重复领取');
});

test('TAN-11027 返修：外部登记后资格变化不认领，审核登记与版本确认保留', (t) => {
  const { handle, dispatcher } = setup(t, { concurrency: 10 });
  handle.sqlite
    .prepare("UPDATE agents SET adapter_type = 'external', team_id = 'team-1' WHERE id = 'agent-1'")
    .run();
  const good = 'ext-good';
  const review = 'ext-review';
  const excluded = ['ext-archived', 'ext-blocked-by', 'ext-blocks', 'ext-triage'];
  for (const id of [good, review, ...excluded, 'ext-blocker-1', 'ext-blocker-2']) addIssue(handle, id);
  handle.sqlite.prepare("UPDATE issues SET state = 'done' WHERE id IN ('ext-blocker-1', 'ext-blocker-2')").run();
  handle.sqlite.prepare("UPDATE issues SET state = 'in_review' WHERE id = ?").run(review);

  for (const id of [good, review, ...excluded]) {
    const receipt = dispatcher.deliverToAgent(id, 'agent-1', 'schedule', 'config-1');
    assert.ok(receipt?.pending, `${id} 应先登记为待领`);
  }
  const before = new Map([good, review, ...excluded].map((id) => [id, dispatchSnapshot(handle, id)]));

  handle.sqlite.prepare("UPDATE issues SET archived_at = ? WHERE id = 'ext-archived'")
    .run('2026-12-03T00:00:00.000Z');
  handle.sqlite.prepare("UPDATE issues SET state = 'in_progress' WHERE id IN ('ext-blocker-1', 'ext-blocker-2')").run();
  handle.sqlite.prepare("UPDATE issues SET triage_state = 'deferred' WHERE id = 'ext-triage'").run();
  handle.sqlite.prepare(
    `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id)
     VALUES ('rel-ext-blocked-by', 'blocked_by', 'ext-blocked-by', 'ext-blocker-1', 'user', 'u1')`,
  ).run();
  handle.sqlite.prepare(
    `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id)
     VALUES ('rel-ext-blocks', 'blocks', 'ext-blocker-2', 'ext-blocks', 'user', 'u1')`,
  ).run();

  const claimed: string[] = [];
  for (let i = 0; i < [good, review, ...excluded].length; i += 1) {
    const task = dispatcher.claimExternal('agent-1', 'team-1');
    if (!task) break;
    claimed.push(task.issue.id);
    const offer = handle.sqlite.prepare('SELECT run_id AS runId FROM schedule_dispatches WHERE issue_id = ?')
      .get(task.issue.id) as { runId: string };
    assert.equal(dispatcher.confirmScheduleDelivery(task.issue.id, 'agent-1'), offer.runId,
      '版本确认仍由真实 Worker runId 驱动');
    dispatcher.reportExternal('agent-1', 'team-1', task.runId, 'succeeded', '完成');
  }
  assert.deepEqual(claimed.sort(), [good, review].sort(),
    '只有仍合格事项与显式登记的审核中事项被认领');
  for (const id of excluded) {
    assert.deepEqual(dispatchSnapshot(handle, id), before.get(id), `${id} 未被认领且状态原样`);
  }
});

test('软删除的阻塞关系与已归档阻塞方不再阻拦 eligibleForSchedule 与 candidates', (t) => {
  const { handle, dispatcher } = setup(t);
  addIssue(handle, 'blocker-deleted', { state: 'in_progress' });
  addIssue(handle, 'blocker-archived', { state: 'in_progress' });
  addIssue(handle, 'target-deleted-rel', { state: 'todo' });
  addIssue(handle, 'target-archived-blocker', { state: 'todo' });

  handle.sqlite.prepare(
    `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id, deleted_at)
     VALUES ('rel-soft-deleted', 'blocks', 'blocker-deleted', 'target-deleted-rel', 'user', 'u1', '2026-12-24T02:30:00.000Z')`,
  ).run();
  handle.sqlite.prepare(
    `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id)
     VALUES ('rel-archived-blocker', 'blocks', 'blocker-archived', 'target-archived-blocker', 'user', 'u1')`,
  ).run();
  handle.sqlite.prepare("UPDATE issues SET archived_at = '2026-12-24T02:31:00.000Z' WHERE id = 'blocker-archived'").run();

  assert.equal(dispatcher.eligibleForSchedule('target-deleted-rel'), true, '软删除的 blocks 关系不应继续阻塞');
  assert.equal(dispatcher.eligibleForSchedule('target-archived-blocker'), true, '已归档的阻塞方不应继续阻塞');
  const candidateIds = dispatcher.candidates().map((c) => c.id);
  assert.ok(candidateIds.includes('target-deleted-rel'));
  assert.ok(candidateIds.includes('target-archived-blocker'));
});
