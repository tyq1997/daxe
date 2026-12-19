import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents, teams } from '../../db/schema.ts';
import { DispatcherService } from '../dispatcher/service.ts';
import { IssueService } from '../issues/service.ts';
import { RunService, type RunExecutor } from '../runs/service.ts';
import { buildProgressHistory, setProgressClockForTests } from './progress-history.ts';
import { ProjectService } from './service.ts';

interface Harness {
  handle: DbHandle;
  dispatcher: DispatcherService;
  projects: ProjectService;
  projectId: string;
  milestoneId: string;
  issueId: string;
  clock: { value: string };
  dir: string;
}

function fixture(external: boolean, executor?: RunExecutor): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11092-dispatch-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  setProgressClockForTests(() => clock.value);
  const now = () => new Date(clock.value);
  handle.db.insert(teams).values({ id: 'team-1', name: 'Team', key: 'T92' }).run();
  handle.db.insert(agents).values({
    id: 'agent-1', name: 'Agent', status: 'online',
    adapterType: external ? 'external' : 'custom',
    command: external ? null : 'dsh',
    teamId: external ? 'team-1' : null,
    maxConcurrentRuns: 2,
    autoProcessMode: 'assigned',
  }).run();
  handle.sqlite
    .prepare(
      `INSERT INTO workflow_states (id, team_id, key, name, category, position, is_active, is_default)
       VALUES
         ('ws-todo', 'team-1', 'todo', 'Todo', 'unstarted', 0, 1, 1),
         ('ws-progress', 'team-1', 'in_progress', 'In Progress', 'started', 1, 1, 0),
         ('ws-done', 'team-1', 'done', 'Done', 'completed', 2, 1, 0),
         ('ws-canceled', 'team-1', 'canceled', 'Canceled', 'canceled', 3, 1, 0)`,
    )
    .run();
  const projects = new ProjectService(handle);
  const issues = new IssueService(handle);
  const project = projects.createProject({ name: 'P-dispatch', slug: 'p-dispatch', teamId: 'team-1' });
  const milestone = projects.createMilestone(project.id, { name: 'M1' });
  const issue = issues.create({
    teamId: 'team-1', title: '调度进入审核', state: 'todo',
    projectId: project.id, milestoneId: milestone.id,
    assigneeType: 'agent', assigneeId: 'agent-1',
  });
  const runService = new RunService(handle, {
    executor: executor ?? (async () => ({ exitCode: 0, stdout: 'ok' })),
    runsDir: join(dir, 'runs'), defaultTimeoutMs: 5_000, now,
  });
  const dispatcher = new DispatcherService(handle, {
    runService, now,
    config: { backoffBaseMs: 0, leaseMs: 100_000, leaseExpireMs: 200_000 },
  });
  return {
    handle, dispatcher, projects, projectId: project.id, milestoneId: milestone.id,
    issueId: issue.id, clock, dir,
  };
}

function assertLatestMatchesCurrent(ctx: Harness): void {
  const history = buildProgressHistory(ctx.handle.sqlite, {
    projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-02', timezone: 'UTC',
  });
  const scope = history.scopes[0]!;
  const last = scope.points.at(-1)!;
  const project = ctx.projects.getProject(ctx.projectId);
  assert.deepEqual(
    { total: last.total, done: last.done, started: last.started },
    { total: project.issueCounts.total, done: project.issueCounts.done, started: project.startedIssueCount },
    '调度写入后历史最新点必须与当前统计一致',
  );
  const events = ctx.handle.sqlite
    .prepare('SELECT occurred_at, seq, kind, state_category FROM project_progress_events ORDER BY seq')
    .all() as Array<{ occurred_at: string; seq: number; kind: string; state_category: string }>;
  assert.equal(events.length, 2, '创建 + 调度提交审核应恰好写两条事件');
  assert.deepEqual(events.map((event) => event.seq), [1, 2]);
  assert.equal(events[1]!.kind, 'issue.dispatched_to_review');
  assert.equal(events[1]!.state_category, 'started');
}

test('TAN-11092 返修：外部 Worker 正常提交进入审核会写进度事件，最新点与当前统计一致', (t) => {
  const ctx = fixture(true);
  t.after(() => {
    setProgressClockForTests(null);
    closeDatabase(ctx.handle);
    rmSync(ctx.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  ctx.clock.value = '2026-12-02T09:00:00.000Z';
  const claim = ctx.dispatcher.claimExternal('agent-1', 'team-1');
  assert.ok(claim, '外部 Worker 应能领取');
  ctx.clock.value = '2026-12-02T09:00:05.000Z';
  const report = ctx.dispatcher.reportExternal('agent-1', 'team-1', claim.runId, 'succeeded', '完成');
  ctx.clock.value = '2026-12-02T12:00:00.000Z';
  assert.equal(report.outcome, 'succeeded');
  assert.equal(
    (ctx.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get(ctx.issueId) as { state: string }).state,
    'in_progress',
  );
  const history = buildProgressHistory(ctx.handle.sqlite, {
    projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-02', timezone: 'UTC',
  });
  assert.deepEqual(
    history.scopes[0]!.points.map((point) => [
      point.date, point.started, point.measurement, point.measuredAt,
    ]),
    [
      ['2026-12-01', 0, 'measured', '2026-12-01T09:00:00.000Z'],
      ['2026-12-02', 1, 'measured', '2026-12-02T09:00:05.000Z'],
    ],
  );
  assertLatestMatchesCurrent(ctx);
});

test('TAN-11092 返修：本机 run 成功进入审核同样写进度事件', async (t) => {
  const ctx = fixture(false);
  t.after(() => {
    setProgressClockForTests(null);
    closeDatabase(ctx.handle);
    rmSync(ctx.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  for (let i = 0; i < 20; i += 1) {
    ctx.dispatcher.tick();
    if (ctx.dispatcher.queue().length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(
    (ctx.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get(ctx.issueId) as { state: string }).state,
    'in_progress',
  );
  const events = ctx.handle.sqlite
    .prepare('SELECT seq, kind, state_category FROM project_progress_events ORDER BY seq')
    .all() as Array<{ seq: number; kind: string; state_category: string }>;
  assert.deepEqual(events.map((event) => [event.kind, event.state_category]), [
    ['issue.created', 'unstarted'],
    ['issue.run_reviewed', 'started'],
  ]);
});
