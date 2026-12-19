import assert from 'node:assert/strict';
import test from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { ProjectService } from './service.ts';
import {
  buildProgressHistory,
  setProgressClockForTests,
  type ProgressHistory,
} from './progress-history.ts';

interface Fixture {
  handle: DbHandle;
  projects: ProjectService;
  issues: IssueService;
  projectId: string;
  m1: string;
  m2: string;
}

function fixture(): Fixture {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  handle.sqlite
    .prepare('insert into teams (id, name, key) values (?, ?, ?)')
    .run('ta', 'Team A', 'TA');
  handle.sqlite
    .prepare(
      `insert into workflow_states (id, team_id, key, name, category, position, is_active, is_default)
       values
         ('ws-backlog', 'ta', 'backlog', 'Backlog', 'backlog', 0, 1, 1),
         ('ws-todo', 'ta', 'todo', 'Todo', 'unstarted', 1, 1, 0),
         ('ws-progress', 'ta', 'in_progress', 'In Progress', 'started', 2, 1, 0),
         ('ws-done', 'ta', 'done', 'Done', 'completed', 3, 1, 0),
         ('ws-canceled', 'ta', 'canceled', 'Canceled', 'canceled', 4, 1, 0)`,
    )
    .run();
  const projects = new ProjectService(handle);
  const project = projects.createProject({ name: 'P-history', slug: 'p-history', teamId: 'ta' });
  const m1 = projects.createMilestone(project.id, { name: 'M1' }).id;
  const m2 = projects.createMilestone(project.id, { name: 'M2' }).id;
  return { handle, projects, issues: new IssueService(handle), projectId: project.id, m1, m2 };
}

function at(clock: { value: string }, value: string): void {
  clock.value = value;
  setProgressClockForTests(() => clock.value);
}

function change(
  fixture: Fixture,
  id: string,
  patch: { state?: string; projectId?: string | null; milestoneId?: string | null },
): void {
  const version = fixture.issues.get(id).version;
  fixture.issues.update(id, { version, ...patch });
}

test('TAN-11092：真实事件回放创建、完成、重开、跨里程碑移动与删除', () => {
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  const ctx = fixture();
  setProgressClockForTests(() => clock.value);
  try {
    at(clock, '2026-12-01T09:00:00.000Z');
    const a = ctx.issues.create({
      teamId: 'ta', title: 'A', state: 'todo', projectId: ctx.projectId, milestoneId: ctx.m1,
    });
    at(clock, '2026-12-02T09:00:00.000Z');
    change(ctx, a.id, { state: 'done' });
    at(clock, '2026-12-03T09:00:00.000Z');
    change(ctx, a.id, { state: 'in_progress' }); // 重开：done → started
    at(clock, '2026-12-04T09:00:00.000Z');
    const b = ctx.issues.create({
      teamId: 'ta', title: 'B', state: 'done', projectId: ctx.projectId, milestoneId: ctx.m1,
    });
    at(clock, '2026-12-05T09:00:00.000Z');
    change(ctx, a.id, { milestoneId: ctx.m2 }); // 跨里程碑移动
    at(clock, '2026-12-06T09:00:00.000Z');
    ctx.issues.remove(b.id);

    const history = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId,
      from: '2026-12-01',
      to: '2026-12-06',
      timezone: 'UTC',
      groupBy: 'milestone',
    });
    assert.equal(history.coverageStart, '2026-12-01');
    assert.equal(history.partialCoverage, false);
    assert.deepEqual(history.scopes.map((scope) => scope.type), ['milestone', 'milestone', 'unassigned']);
    assert.deepEqual(history.scopes.map((scope) => scope.coverageStart), [
      '2026-12-01', '2026-12-05', null,
    ], 'groupBy 根取最早覆盖，各 scope 保留自己的覆盖日');
    const m1 = history.scopes[0]!;
    assert.deepEqual(m1.points.map((point) => [point.date, point.total, point.done, point.started]), [
      ['2026-12-01', 1, 0, 0],
      ['2026-12-02', 1, 1, 0],
      ['2026-12-03', 1, 0, 1],
      ['2026-12-04', 2, 1, 1],
      ['2026-12-05', 1, 1, 0],
      ['2026-12-06', 0, 0, 0],
    ]);
    const m2 = history.scopes[1]!;
    assert.deepEqual(m2.points.map((point) => [point.date, point.total, point.started]), [
      ['2026-12-05', 1, 1],
      ['2026-12-06', 1, 1],
    ]);
    assert.deepEqual(history.scopes[2]!.points, []);

    const project = ctx.projects.getProject(ctx.projectId);
    const latest = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-06', to: '2026-12-06', timezone: 'UTC',
    }).scopes[0]!;
    assert.deepEqual(
      { total: latest.current.total, done: latest.current.done, started: latest.current.started },
      {
        total: project.issueCounts.total,
        done: project.issueCounts.done,
        started: project.startedIssueCount,
      },
    );
    assert.deepEqual(
      { total: latest.points[0]!.total, done: latest.points[0]!.done, started: latest.points[0]!.started },
      { total: project.issueCounts.total, done: project.issueCounts.done, started: project.startedIssueCount },
    );
  } finally {
    setProgressClockForTests(null);
    closeDatabase(ctx.handle);
  }
});

test('TAN-11092 返修：移出与移入同时刷新测量，空日延续，未来日不产出', () => {
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  const ctx = fixture();
  setProgressClockForTests(() => clock.value);
  try {
    at(clock, '2026-12-01T09:00:00.000Z');
    const a = ctx.issues.create({
      teamId: 'ta', title: '移动样本', state: 'todo',
      projectId: ctx.projectId, milestoneId: ctx.m1,
    });
    at(clock, '2026-12-03T09:00:00.000Z');
    change(ctx, a.id, { milestoneId: ctx.m2 });
    // 当前时钟停在 12-03；12-04/12-05 属于未来，不能出现点。
    at(clock, '2026-12-03T12:00:00.000Z');
    const history = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-05',
      timezone: 'UTC', groupBy: 'milestone',
    });
    const m1 = history.scopes[0]!;
    const m2 = history.scopes[1]!;
    assert.deepEqual(m1.points.map((point) => [
      point.date, point.total, point.measurement, point.measuredAt,
    ]), [
      ['2026-12-01', 1, 'measured', '2026-12-01T09:00:00.000Z'],
      ['2026-12-02', 1, 'continued', '2026-12-01T09:00:00.000Z'],
      ['2026-12-03', 0, 'measured', '2026-12-03T09:00:00.000Z'],
    ]);
    assert.deepEqual(m2.points.map((point) => [
      point.date, point.total, point.measurement, point.measuredAt,
    ]), [
      ['2026-12-03', 1, 'measured', '2026-12-03T09:00:00.000Z'],
    ]);

    // 目标里程碑单独查询同样拿到移入当天，且不把未来日补成点。
    const onlyM2 = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-05',
      timezone: 'UTC', milestoneId: ctx.m2,
    });
    assert.deepEqual(onlyM2.scopes[0]!.points.map((point) => [point.date, point.total]), [
      ['2026-12-03', 1],
    ]);

    // 返修：整段查询都在未来时，不能把未来的 from 当成根或 scope 的覆盖起点；current 仍为当前汇总。
    const future = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-04', to: '2026-12-05',
      timezone: 'UTC', groupBy: 'milestone',
    });
    assert.equal(future.coverageStart, null, '未来区间不应产生覆盖日期');
    assert.equal(future.partialCoverage, false);
    assert.match(future.coverageNote ?? '', /没有可靠历史/);
    assert.deepEqual(future.scopes.map((scope) => [
      scope.coverageStart, scope.partialCoverage, scope.points.length,
    ]), [[null, false, 0], [null, false, 0], [null, false, 0]]);
    assert.deepEqual(future.scopes.map((scope) => [
      scope.current.total, scope.current.done, scope.current.started,
    ]), [[0, 0, 0], [1, 0, 0], [0, 0, 0]]);

    const futureProject = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-04', to: '2026-12-05', timezone: 'UTC',
    });
    assert.equal(futureProject.coverageStart, null);
    assert.equal(futureProject.scopes[0]!.coverageStart, null);
    assert.deepEqual(futureProject.scopes[0]!.points, []);
    assert.equal(futureProject.scopes[0]!.current.total, 1);

    // 仅结束日在未来：有效区间截止到今天，覆盖点与点日期都不越过今天。
    const partlyFuture = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-03', to: '2026-12-05',
      timezone: 'UTC', groupBy: 'milestone',
    });
    assert.equal(partlyFuture.coverageStart, '2026-12-03');
    assert.deepEqual(partlyFuture.scopes.map((scope) => [
      scope.coverageStart, scope.points.map((point) => point.date),
    ]), [
      ['2026-12-03', ['2026-12-03']],
      ['2026-12-03', ['2026-12-03']],
      [null, []],
    ]);

    // 今天界限按查询时区计算：UTC+14 下同一时刻已是 12-04，区间不再为空；UTC-8 下仍为空。
    const ahead = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-04', to: '2026-12-05',
      timezone: 'Pacific/Kiritimati', groupBy: 'milestone',
    });
    assert.equal(ahead.coverageStart, '2026-12-04');
    assert.deepEqual(ahead.scopes.map((scope) => [scope.coverageStart, scope.points.length]), [
      ['2026-12-04', 1], ['2026-12-04', 1], [null, 0],
    ]);
    const behind = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-04', to: '2026-12-05',
      timezone: 'America/Los_Angeles', groupBy: 'milestone',
    });
    assert.equal(behind.coverageStart, null);
    assert.deepEqual(behind.scopes.map((scope) => scope.points.length), [0, 0, 0]);
  } finally {
    setProgressClockForTests(null);
    closeDatabase(ctx.handle);
  }
});

test('TAN-11092 返修：跨项目移动同时刷新源项目里程碑与目标项目里程碑', () => {
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  const ctx = fixture();
  setProgressClockForTests(() => clock.value);
  try {
    at(clock, '2026-12-01T09:00:00.000Z');
    const a = ctx.issues.create({
      teamId: 'ta', title: '跨项目样本', state: 'done',
      projectId: ctx.projectId, milestoneId: ctx.m1,
    });
    const other = ctx.projects.createProject({ name: 'P-other', slug: 'p-other', teamId: 'ta' });
    const n1 = ctx.projects.createMilestone(other.id, { name: 'N1' }).id;
    at(clock, '2026-12-02T09:00:00.000Z');
    change(ctx, a.id, { projectId: other.id, milestoneId: null });
    at(clock, '2026-12-02T10:00:00.000Z');
    change(ctx, a.id, { milestoneId: n1 });
    at(clock, '2026-12-02T12:00:00.000Z');

    const source = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-02',
      timezone: 'UTC', groupBy: 'milestone',
    });
    assert.equal(source.coverageStart, '2026-12-01', 'A 的根覆盖日是事项创建日');
    assert.equal(source.scopes[0]!.coverageStart, '2026-12-01');
    assert.equal(source.partialCoverage, false);
    assert.deepEqual(source.scopes[0]!.points.map((point) => [
      point.date, point.total, point.measurement, point.measuredAt,
    ]), [
      ['2026-12-01', 1, 'measured', '2026-12-01T09:00:00.000Z'],
      ['2026-12-02', 0, 'measured', '2026-12-02T09:00:00.000Z'],
    ]);
    const target = buildProgressHistory(ctx.handle.sqlite, {
      projectId: other.id, from: '2026-12-01', to: '2026-12-02',
      timezone: 'UTC', groupBy: 'milestone',
    });
    assert.equal(target.coverageStart, '2026-12-02', 'B 的根覆盖日不能取进入本项目之前的事件');
    assert.equal(target.scopes[0]!.coverageStart, '2026-12-02', '后续进入的里程碑覆盖日与范围一致');
    assert.equal(target.scopes.at(-1)!.coverageStart, '2026-12-02', '未分配范围同样从进入 B 当天起');
    assert.equal(target.partialCoverage, false);
    assert.deepEqual(target.scopes[0]!.points.map((point) => [
      point.date, point.total, point.done, point.measurement, point.measuredAt,
    ]), [
      ['2026-12-02', 1, 1, 'measured', '2026-12-02T10:00:00.000Z'],
    ]);
    assert.deepEqual(target.scopes.at(-1)!.points.map((point) => [point.date, point.total]), [
      ['2026-12-02', 0],
    ]);

    // 单独指定 B 中后来才进入的里程碑：根与该 scope 的覆盖日都必须与范围一致。
    const onlyLater = buildProgressHistory(ctx.handle.sqlite, {
      projectId: other.id, from: '2026-12-01', to: '2026-12-02',
      timezone: 'UTC', milestoneId: n1,
    });
    assert.equal(onlyLater.coverageStart, '2026-12-02');
    assert.equal(onlyLater.scopes[0]!.coverageStart, '2026-12-02');
    assert.deepEqual(onlyLater.scopes[0]!.points.map((point) => point.date), ['2026-12-02']);
  } finally {
    setProgressClockForTests(null);
    closeDatabase(ctx.handle);
  }
});

test('TAN-11092 返修：同一毫秒连续变更与重开按稳定提交序号回放', () => {
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  const ctx = fixture();
  setProgressClockForTests(() => clock.value);
  try {
    const a = ctx.issues.create({
      teamId: 'ta', title: '同毫秒样本', state: 'todo',
      projectId: ctx.projectId, milestoneId: ctx.m1,
    });
    change(ctx, a.id, { state: 'done' });
    change(ctx, a.id, { state: 'in_progress' }); // 重开
    const rows = ctx.handle.sqlite
      .prepare('SELECT occurred_at, seq, state_category FROM project_progress_events ORDER BY occurred_at, seq')
      .all() as Array<{ occurred_at: string; seq: number; state_category: string }>;
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3]);
    assert.deepEqual(new Set(rows.map((row) => row.occurred_at)).size, 1, '三次写入固定在同一毫秒');
    assert.deepEqual(rows.map((row) => row.state_category), ['unstarted', 'completed', 'started']);

    const point = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-01', timezone: 'UTC',
    }).scopes[0]!.points[0]!;
    assert.deepEqual(
      [point.total, point.done, point.started, point.measurement, point.measuredAt],
      [1, 0, 1, 'measured', '2026-12-01T09:00:00.000Z'],
    );
  } finally {
    setProgressClockForTests(null);
    closeDatabase(ctx.handle);
  }
});

test('TAN-11092：日期边界按查询时区判定，事件不落到前一天', () => {
  const clock = { value: '2026-12-01T20:00:00.000Z' };
  const ctx = fixture();
  setProgressClockForTests(() => clock.value);
  try {
    ctx.issues.create({
      teamId: 'ta', title: 'cross-day', state: 'done', projectId: ctx.projectId, milestoneId: ctx.m1,
    });
    at(clock, '2026-12-02T01:00:00.000Z');
    const utc = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-02', timezone: 'UTC',
    });
    assert.deepEqual(utc.scopes[0]!.points.map((point) => point.date), ['2026-12-01', '2026-12-02']);
    const shanghai = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-02', timezone: 'Asia/Shanghai',
    });
    // 20:00Z = 次日 04:00（东八区），只属于 12-02。
    assert.deepEqual(shanghai.scopes[0]!.points.map((point) => point.date), ['2026-12-02']);
  } finally {
    setProgressClockForTests(null);
    closeDatabase(ctx.handle);
  }
});

test('TAN-11092：没有历史返回空；旧库首个快照标注部分覆盖；自定义类别按 category 计数', () => {
  const clock = { value: '2026-12-01T09:00:00.000Z' };
  const ctx = fixture();
  setProgressClockForTests(() => clock.value);
  try {
    const empty = ctx.projects.createProject({ name: 'P-empty', slug: 'p-empty', teamId: 'ta' });
    const noHistory = buildProgressHistory(ctx.handle.sqlite, {
      projectId: empty.id, from: '2026-12-01', to: '2026-12-05', timezone: 'UTC',
    });
    assert.deepEqual(noHistory.scopes[0]!.points, []);
    assert.equal(noHistory.coverageStart, null);
    assert.equal(noHistory.scopes[0]!.coverageStart, null);
    assert.equal(noHistory.partialCoverage, false);
    assert.match(noHistory.coverageNote ?? '', /没有可靠历史/);

    // 迁移前已有事项：首次快照标记部分覆盖，不回填其创建日之前的数值。
    const legacy = ctx.projects.createProject({ name: 'P-legacy', slug: 'p-legacy', teamId: 'ta' });
    ctx.handle.sqlite
      .prepare(
        `insert into issues (id, identifier, title, state, priority, creator_type, creator_id,
                             team_id, project_id, created_at, updated_at, version)
         values ('legacy-1', 'TA-900', 'legacy', 'todo', 'none', 'user', 'u1', 'ta', ?,
                 '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 1)`,
      )
      .run(legacy.id);
    at(clock, '2026-12-02T09:00:00.000Z');
    ctx.handle.sqlite.exec(`
      INSERT INTO project_progress_events (
        id, issue_id, team_id, project_id, milestone_id, state_category, archived, deleted,
        occurred_at, kind
      ) VALUES (
        'snapshot-legacy', 'legacy-1', 'ta', '${legacy.id}', NULL, 'unstarted', 0, 0,
        '${clock.value}', 'snapshot'
      )
    `);
    const partial: ProgressHistory = buildProgressHistory(ctx.handle.sqlite, {
      projectId: legacy.id, from: '2026-11-30', to: '2026-12-02', timezone: 'UTC',
    });
    assert.equal(partial.coverageStart, '2026-12-02');
    assert.equal(partial.partialCoverage, true);
    assert.equal(partial.scopes[0]!.coverageStart, '2026-12-02');
    assert.equal(partial.scopes[0]!.partialCoverage, true, '旧库快照仍按范围标注部分覆盖');
    assert.deepEqual(partial.scopes[0]!.points.map((point) => point.date), ['2026-12-02']);

    // 自定义状态类别：把 done 改成 started，完成后不计入 done。
    at(clock, '2026-12-03T09:00:00.000Z');
    ctx.handle.sqlite
      .prepare("update workflow_states set category = 'started' where id = 'ws-done'")
      .run();
    ctx.handle.sqlite
      .prepare(
        `insert into project_progress_events (
           id, issue_id, team_id, project_id, milestone_id, state_category, archived, deleted,
           occurred_at, kind
         ) values ('custom-1', 'custom-1', 'ta', '${ctx.projectId}', NULL, 'started', 0, 0, ?, 'snapshot')`,
      )
      .run(clock.value);
    const custom = buildProgressHistory(ctx.handle.sqlite, {
      projectId: ctx.projectId, from: '2026-12-03', to: '2026-12-03', timezone: 'UTC',
    });
    assert.equal(custom.scopes[0]!.points[0]!.started, 1);
    assert.equal(custom.scopes[0]!.points[0]!.done, 0);
    assert.equal(custom.coverageStart, '2026-12-03');
    assert.equal(custom.partialCoverage, false, '非迁移快照不应被误标为部分覆盖');
  } finally {
    setProgressClockForTests(null);
    closeDatabase(ctx.handle);
  }
});

test('TAN-11092：查询日期必须有界且时区合法', () => {
  const ctx = fixture();
  try {
    assert.throws(
      () => buildProgressHistory(ctx.handle.sqlite, {
        projectId: ctx.projectId, from: '2026-12-01', to: '2029-12-01',
      }),
      /不能超过 366 天/,
    );
    assert.throws(
      () => buildProgressHistory(ctx.handle.sqlite, {
        projectId: ctx.projectId, from: '2026-12-02', to: '2026-12-01',
      }),
      /from 不能晚于 to/,
    );
    assert.throws(
      () => buildProgressHistory(ctx.handle.sqlite, {
        projectId: ctx.projectId, from: '2026-12-01', to: '2026-12-02', timezone: 'Mars/Olympus',
      }),
      /未知时区/,
    );
  } finally {
    closeDatabase(ctx.handle);
  }
});
