import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { DispatchPlanService } from './service.ts';

interface Fixture {
  handle: DbHandle;
  service: DispatchPlanService;
  at: () => string;
  /** 新建事项的便捷入口（直接写库，模拟已有任务）。 */
  seedIssue: (input: {
    id: string;
    identifier: string;
    teamId: string;
    title: string;
    state?: string;
    priority?: string;
    createdAt?: string;
    archived?: boolean;
  }) => void;
  relate: (type: 'blocked_by' | 'blocks' | 'duplicate', issueId: string, relatedIssueId: string) => void;
}

function fixture(t: TestContext): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-dispatch-plan-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => {
    try {
      closeDatabase(handle);
    } catch {
      /* Windows 上可能已被关闭 */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响断言 */
    }
  });

  const clock = Date.parse('2026-12-03T00:00:00.000Z');
  const now = () => new Date(clock);
  const at = () => now().toISOString();
  handle.sqlite
    .prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-a', '团队 A', 'TA', at(), at());
  handle.sqlite
    .prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-b', '团队 B', 'TB', at(), at());
  // 编号从 100 起，避免手工 seed 的 TA-1… 与 IssueService 自动编号撞 UNIQUE。
  handle.sqlite.prepare('INSERT INTO issue_counters (team_id, next_value) VALUES (?, ?)').run('team-a', 100);
  handle.sqlite.prepare('INSERT INTO issue_counters (team_id, next_value) VALUES (?, ?)').run('team-b', 100);

  const seedIssue: Fixture['seedIssue'] = (input) => {
    const created = input.createdAt ?? at();
    handle.sqlite
      .prepare(
        `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id,
           archived_at, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, 'user', 'u-1', ?, ?, ?, ?, 1)`,
      )
      .run(
        input.id,
        input.identifier,
        input.title,
        input.state ?? 'todo',
        input.priority ?? 'none',
        input.teamId,
        input.archived ? created : null,
        created,
        created,
      );
  };
  const relate: Fixture['relate'] = (type, issueId, relatedIssueId) => {
    handle.sqlite
      .prepare(
        `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id, created_at)
         VALUES (?, ?, ?, ?, 'user', 'u-1', ?)`,
      )
      .run(`${type}-${issueId}-${relatedIssueId}`, type, issueId, relatedIssueId, at());
  };

  return { handle, service: new DispatchPlanService(handle, { now }), at, seedIssue, relate };
}

const actor = { type: 'user' as const, id: 'u-1' };

test('TAN-11028：按目标筛选可执行项，阻塞/重复/已完成/归档/在途各有明确原因', (t) => {
  const f = fixture(t);
  f.seedIssue({ id: 'i-todo', identifier: 'TA-1', teamId: 'team-a', title: '实现登录', priority: 'high' });
  f.seedIssue({ id: 'i-done', identifier: 'TA-2', teamId: 'team-a', title: '旧登录方案', state: 'done' });
  f.seedIssue({ id: 'i-blocked', identifier: 'TA-3', teamId: 'team-a', title: '接入短信', priority: 'urgent' });
  f.seedIssue({ id: 'i-blocker', identifier: 'TA-4', teamId: 'team-a', title: '申请短信通道', state: 'in_progress' });
  // 两条同标题的未完成事项：一条保留为可执行，另一条判为重复。
  f.seedIssue({ id: 'i-dup-a', identifier: 'TA-5', teamId: 'team-a', title: '整理发布说明', createdAt: '2026-11-01T00:00:00.000Z' });
  f.seedIssue({ id: 'i-dup-b', identifier: 'TA-6', teamId: 'team-a', title: '整理发布说明  ', createdAt: '2026-11-02T00:00:00.000Z' });
  f.seedIssue({ id: 'i-archived', identifier: 'TA-7', teamId: 'team-a', title: '早已归档', archived: true });
  f.seedIssue({ id: 'i-other-team', identifier: 'TB-1', teamId: 'team-b', title: '别的团队' });
  f.relate('blocked_by', 'i-blocked', 'i-blocker');
  // 在途：已有排队中的调度任务。
  f.handle.sqlite
    .prepare(
      `INSERT INTO dispatch_jobs (issue_id, agent_id, state, attempts, created_at, updated_at)
       VALUES ('i-todo', 'agent-1', 'queued', 1, ?, ?)`,
    )
    .run(f.at(), f.at());

  const analysis = f.service.analyze('team-a', {}, 20);
  const reasons = new Map(analysis.skipped.map((item) => [item.identifier, item.reason]));
  assert.equal(reasons.get('TA-2'), 'completed', '已完成事项出局');
  assert.equal(reasons.get('TA-3'), 'blocked', '阻塞未解除出局');
  assert.equal(reasons.has('TA-7'), false, '归档事项默认不进入考察范围');
  assert.equal(reasons.get('TA-1'), 'in_flight', '已有调度任务出局');
  assert.equal(reasons.get('TA-6'), 'duplicate', '同标题重复项出局');
  assert.deepEqual(
    analysis.skipped.find((item) => item.identifier === 'TA-6')?.relatedIdentifiers,
    ['TA-5'],
    '重复项要指出原事项',
  );
  assert.deepEqual(
    analysis.skipped.find((item) => item.identifier === 'TA-3')?.relatedIdentifiers,
    ['TA-4'],
    '阻塞项要指出阻塞方',
  );
  assert.deepEqual(analysis.selected.map((item) => item.identifier), ['TA-5'], '只有无阻塞且唯一的待办被选中');
  assert.equal(analysis.scanned, 7, '扫描范围是整个团队（含已归档）');
  assert.equal(analysis.counts.blocked, 1);
  assert.equal(analysis.counts.completed, 1);
  assert.equal(analysis.counts.duplicate, 1);
  assert.equal(analysis.counts.archived, 1);
  assert.equal(analysis.counts.inFlight, 1);
  assert.equal(analysis.counts.stateNotClaimable, 1, '进行中的事项不属于未开始集合');
  assert.equal(
    analysis.skipped.find((item) => item.identifier === 'TA-4')?.reason,
    'state_not_claimable',
    '阻塞方本身在 in_progress，不能当作可执行项',
  );
  // 显式纳入归档事项：只用于分析展示，仍不会被选中。
  const withArchived = f.service.analyze('team-a', { includeArchived: true }, 20);
  assert.equal(
    withArchived.skipped.find((item) => item.identifier === 'TA-7')?.reason,
    'archived',
    '显式纳入后归档事项以 archived 原因出局',
  );
  assert.ok(!withArchived.selected.some((item) => item.identifier === 'TA-7'));
  // 团队隔离：别队事项不进入分析。
  assert.ok(!analysis.skipped.some((item) => item.identifier === 'TB-1'));
  // 分析依据必须可读：状态集合、优先级、阻塞结论都来自真实字段。
  assert.match(analysis.selected[0]!.rationale, /状态 todo 属于未开始/);
  assert.match(analysis.selected[0]!.rationale, /优先级 none/);
  assert.match(analysis.selected[0]!.rationale, /无阻塞前置/);
});

test('TAN-11028：按标题/状态/优先级/标签筛选，超过上限标 limit_exceeded', (t) => {
  const f = fixture(t);
  f.handle.sqlite
    .prepare('INSERT INTO labels (id, team_id, name, color, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, 1)')
    .run('label-1', 'team-a', 'backend', '#fff', f.at(), f.at());
  f.seedIssue({ id: 'i-1', identifier: 'TA-1', teamId: 'team-a', title: '登录接口', priority: 'urgent' });
  f.seedIssue({ id: 'i-2', identifier: 'TA-2', teamId: 'team-a', title: '登录页面', priority: 'low' });
  f.seedIssue({ id: 'i-3', identifier: 'TA-3', teamId: 'team-a', title: '部署脚本', priority: 'urgent' });
  f.handle.sqlite.prepare('INSERT INTO issue_labels (issue_id, label_id) VALUES (?, ?)').run('i-1', 'label-1');

  const byQuery = f.service.analyze('team-a', { query: '登录' }, 20);
  assert.deepEqual(byQuery.selected.map((item) => item.identifier).sort(), ['TA-1', 'TA-2']);

  const byPriority = f.service.analyze('team-a', { priorities: ['urgent'] }, 20);
  assert.deepEqual(byPriority.selected.map((item) => item.identifier).sort(), ['TA-1', 'TA-3']);

  const byLabel = f.service.analyze('team-a', { labelIds: ['label-1'] }, 20);
  assert.deepEqual(byLabel.selected.map((item) => item.identifier), ['TA-1']);

  const byState = f.service.analyze('team-a', { states: ['in_progress'] }, 20);
  assert.equal(byState.selected.length, 0, '没有进行中的事项');

  const limited = f.service.analyze('team-a', {}, 1);
  assert.equal(limited.selected.length, 1, 'urgent 优先被选中');
  assert.equal(limited.selected[0]!.identifier, 'TA-1');
  assert.equal(limited.counts.limitExceeded, 2);
});

test('TAN-11028：创建/修改/归档/恢复四类操作经 Daxe service 落库并记录结果', (t) => {
  const f = fixture(t);
  f.seedIssue({ id: 'i-1', identifier: 'TA-1', teamId: 'team-a', title: '登录接口', priority: 'low' });
  f.seedIssue({ id: 'i-2', identifier: 'TA-2', teamId: 'team-a', title: '待归档' });

  const plan = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '把登录相关的待办推进到本轮', selection: { query: '登录' } },
      operations: [
        {
          kind: 'create',
          dedupeKey: 'ta:checkout',
          draft: { title: '补结算页空态', priority: 'medium' },
        },
        {
          kind: 'update',
          issueId: 'TA-1',
          expectedVersion: 1,
          patch: { priority: 'high' },
        },
        { kind: 'archive', issueId: 'TA-2', expectedVersion: 1 },
      ],
    },
    actor,
  );
  assert.equal(plan.state, 'planned');
  assert.equal(plan.results.length, 0, '计划阶段不写库');
  assert.deepEqual(plan.preview.map((item) => item.status), ['applied', 'applied', 'applied'], '预校验全部通过');

  const applied = f.service.apply(plan.id, actor);
  assert.equal(applied.state, 'applied');
  assert.deepEqual(applied.results.map((item) => item.status), ['applied', 'applied', 'applied']);

  const created = applied.results[0]!;
  assert.equal(created.kind, 'create');
  assert.ok(created.issueId, '创建结果必须带真实事项 id');
  const createdRow = f.handle.sqlite
    .prepare('SELECT title, priority, team_id AS teamId FROM issues WHERE id = ?')
    .get(created.issueId!) as { title: string; priority: string; teamId: string };
  assert.equal(createdRow.title, '补结算页空态');
  assert.equal(createdRow.priority, 'medium');
  assert.equal(createdRow.teamId, 'team-a');

  const updatedRow = f.handle.sqlite.prepare('SELECT priority, version FROM issues WHERE id = ?').get('i-1') as {
    priority: string;
    version: number;
  };
  assert.equal(updatedRow.priority, 'high');
  assert.equal(updatedRow.version, 2, '修改后版本递增');

  const archivedRow = f.handle.sqlite.prepare('SELECT archived_at AS archivedAt FROM issues WHERE id = ?').get('i-2') as {
    archivedAt: string | null;
  };
  assert.notEqual(archivedRow.archivedAt, null, '归档写 archived_at（可恢复）');

  // 恢复：归档的反向操作，重新可被调度。
  const restore = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '撤销误归档' },
      operations: [{ kind: 'restore', issueId: 'TA-2', expectedVersion: 2 }],
    },
    actor,
  );
  assert.equal(f.service.apply(restore.id, actor).results[0]!.status, 'applied');
  const restored = f.handle.sqlite.prepare('SELECT archived_at AS archivedAt FROM issues WHERE id = ?').get('i-2') as {
    archivedAt: string | null;
  };
  assert.equal(restored.archivedAt, null, '恢复后 archived_at 归零');

  // 应用结果写进事项活动流，可追溯是哪份计划改的。
  const activity = f.handle.sqlite
    .prepare("SELECT COUNT(*) AS n FROM activities WHERE kind = 'issue.dispatch_applied' AND issue_id = 'i-1'")
    .get() as { n: number };
  assert.equal(activity.n, 1);
});

test('TAN-11028：同一份计划重复提交与应用不重复建单', (t) => {
  const f = fixture(t);
  const input = {
    teamId: 'team-a',
    objective: { goal: '补一条结算页待办' },
    operations: [{ kind: 'create' as const, dedupeKey: 'ta:checkout', draft: { title: '补结算页空态' } }],
  };
  const first = f.service.plan(input, actor);
  const second = f.service.plan(input, actor);
  assert.equal(second.id, first.id, '相同输入回放同一计划');
  assert.equal(f.service.list('team-a').length, 1, '计划不重复落库');

  const appliedFirst = f.service.apply(first.id, actor);
  assert.equal(appliedFirst.results[0]!.status, 'applied');
  const replay = f.service.apply(first.id, actor);
  assert.equal(replay.state, 'applied');
  assert.equal(replay.results[0]!.status, 'applied', '重复应用直接回放结果');

  // 另一份计划（目标文字不同 → 不同 planKey）用同一 dedupeKey，命中台账不重复建单。
  const other = f.service.plan(
    { ...input, objective: { goal: '换个说法再建一次' } },
    actor,
  );
  assert.notEqual(other.id, first.id);
  const appliedOther = f.service.apply(other.id, actor);
  assert.equal(appliedOther.results[0]!.status, 'deduplicated');
  assert.equal(appliedOther.results[0]!.issueId, appliedFirst.results[0]!.issueId, '复用同一事项');

  const count = f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM issues WHERE team_id = ?').get('team-a') as { n: number };
  assert.equal(count.n, 1, '两条计划只建出一条事项');

  // 缺省 dedupeKey 时按规范化标题派生：同标题的后续计划同样不会重复建单。
  const derivedFirst = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '补一条未命名去重键的待办' },
      operations: [{ kind: 'create', draft: { title: '补结算页空态 2' } }],
    },
    actor,
  );
  const derivedApplied = f.service.apply(derivedFirst.id, actor);
  assert.equal(derivedApplied.results[0]!.status, 'applied');
  assert.equal(derivedApplied.results[0]!.dedupeKey, 'title:补结算页空态 2');

  const derivedAgain = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '又想起同一件事（大小写/空格不同）' },
      operations: [{ kind: 'create', draft: { title: '  补结算页空态   2 ' } }],
    },
    actor,
  );
  const derivedReplay = f.service.apply(derivedAgain.id, actor);
  assert.equal(derivedReplay.results[0]!.status, 'deduplicated', '规范化标题相同即命中台账');
  assert.equal(derivedReplay.results[0]!.issueId, derivedApplied.results[0]!.issueId);
  const total = f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM issues WHERE team_id = ?').get('team-a') as { n: number };
  assert.equal(total.n, 2, '第二组计划同样只多出一条事项');
});

test('TAN-11028：版本冲突不写入、计划可重算后再应用', (t) => {
  const f = fixture(t);
  f.seedIssue({ id: 'i-1', identifier: 'TA-1', teamId: 'team-a', title: '登录接口', priority: 'low' });

  const stale = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '提升登录优先级' },
      operations: [{ kind: 'update', issueId: 'TA-1', expectedVersion: 1, patch: { priority: 'urgent' } }],
    },
    actor,
  );
  // 计划生成后事项被别人改了：版本推进到 2。
  f.handle.sqlite
    .prepare("UPDATE issues SET version = 2, title = '登录接口 v2' WHERE id = 'i-1'")
    .run();

  const conflicted = f.service.apply(stale.id, actor);
  assert.equal(conflicted.state, 'failed');
  const conflict = conflicted.results[0]!;
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.reason, 'version_conflict');
  assert.equal(conflict.currentVersion, 2, '冲突要给出当前版本便于重算');
  const untouched = f.handle.sqlite.prepare('SELECT priority FROM issues WHERE id = ?').get('i-1') as { priority: string };
  assert.equal(untouched.priority, 'low', '冲突的操作不得写入');

  // 重算：带新版本与新关联，planKey 变化 → 新计划可应用。
  const recomputed = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '提升登录优先级' },
      operations: [{ kind: 'update', issueId: 'TA-1', expectedVersion: 2, patch: { priority: 'urgent' } }],
      recomputeOf: stale.id,
    },
    actor,
  );
  assert.notEqual(recomputed.planKey, stale.planKey);
  assert.equal(recomputed.recomputeOf, stale.id);
  const applied = f.service.apply(recomputed.id, actor);
  assert.equal(applied.state, 'applied');
  const after = f.handle.sqlite.prepare('SELECT priority, version FROM issues WHERE id = ?').get('i-1') as {
    priority: string;
    version: number;
  };
  assert.equal(after.priority, 'urgent');
  assert.equal(after.version, 3);
});

test('TAN-11028：移除默认可恢复，永久删除需要显式权限与确认', (t) => {
  const f = fixture(t);
  f.seedIssue({ id: 'i-1', identifier: 'TA-1', teamId: 'team-a', title: '要移除的事项' });
  f.seedIssue({ id: 'i-2', identifier: 'TA-2', teamId: 'team-a', title: '另一个要移除的事项' });
  f.seedIssue({ id: 'i-3', identifier: 'TB-1', teamId: 'team-b', title: '别队事项' });

  // 只声明 delete 但 permanent 未置 true → 拒绝，且不删。
  const noFlag = f.service.plan(
    { teamId: 'team-a', objective: { goal: '清理' }, operations: [{ kind: 'delete', issueId: 'TA-1' }] },
    actor,
  );
  assert.equal(noFlag.preview[0]!.status, 'blocked');
  assert.equal(noFlag.preview[0]!.reason, 'permanent_delete_flag_required');
  const noFlagApplied = f.service.apply(noFlag.id, actor);
  assert.equal(noFlagApplied.results[0]!.status, 'blocked');
  assert.ok(f.handle.sqlite.prepare('SELECT 1 FROM issues WHERE id = ?').get('i-1'), '未删除');

  // 计划内声明了永久删除，但应用时未确认 → 仍拒绝。
  const planOnly = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '清理' },
      permissions: { permanentDelete: true },
      operations: [{ kind: 'delete', issueId: 'TA-1', permanent: true }],
    },
    actor,
  );
  assert.equal(planOnly.preview[0]!.status, 'applied', '计划阶段预校验通过');
  const planOnlyApplied = f.service.apply(planOnly.id, actor);
  assert.equal(planOnlyApplied.results[0]!.status, 'blocked');
  assert.equal(planOnlyApplied.results[0]!.reason, 'permanent_delete_requires_permission');
  assert.ok(f.handle.sqlite.prepare('SELECT 1 FROM issues WHERE id = ?').get('i-1'), '确认前不删除');

  // 计划声明 + 应用确认 —— 真正永久删除。
  const confirmed = f.service.apply(planOnly.id, actor, { permanentDelete: true });
  assert.equal(confirmed.results[0]!.status, 'applied');
  assert.equal(f.handle.sqlite.prepare('SELECT 1 FROM issues WHERE id = ?').get('i-1'), undefined, '已永久删除');

  // 跨团队目标一律拒绝。
  const crossTeam = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '清理' },
      permissions: { permanentDelete: true },
      operations: [{ kind: 'delete', issueId: 'TB-1', permanent: true }],
    },
    actor,
  );
  assert.equal(crossTeam.preview[0]!.status, 'blocked');
  assert.equal(crossTeam.preview[0]!.reason, 'cross_team');
  assert.ok(f.handle.sqlite.prepare('SELECT 1 FROM issues WHERE id = ?').get('i-3'), '别队事项不受影响');
});

test('TAN-11028：部分失败后重试只补做未成功的操作', (t) => {
  const f = fixture(t);
  f.seedIssue({ id: 'i-1', identifier: 'TA-1', teamId: 'team-a', title: '甲' });
  f.seedIssue({ id: 'i-2', identifier: 'TA-2', teamId: 'team-a', title: '乙' });

  const plan = f.service.plan(
    {
      teamId: 'team-a',
      objective: { goal: '批量改优先级' },
      operations: [
        { kind: 'update', issueId: 'TA-1', expectedVersion: 1, patch: { priority: 'high' } },
        { kind: 'update', issueId: 'TA-2', expectedVersion: 99, patch: { priority: 'high' } },
      ],
    },
    actor,
  );
  const first = f.service.apply(plan.id, actor);
  assert.equal(first.state, 'partially_applied');
  assert.deepEqual(first.results.map((item) => item.status), ['applied', 'conflict']);

  // 修正第二个操作依赖的版本后重新应用同一计划：只补做失败项。
  // 甲（TA-1）此时已是版本 2，如果被重跑必然 conflict —— 成功即证明没有重复执行。
  f.handle.sqlite.prepare("UPDATE issues SET version = 99 WHERE id = 'i-2'").run();
  const retry = f.service.apply(plan.id, actor);
  assert.equal(retry.state, 'applied');
  assert.deepEqual(retry.results.map((item) => item.status), ['applied', 'applied']);
  const second = f.handle.sqlite.prepare('SELECT priority, version FROM issues WHERE id = ?').get('i-2') as {
    priority: string;
    version: number;
  };
  assert.equal(second.priority, 'high');
  const firstIssue = f.handle.sqlite.prepare('SELECT version FROM issues WHERE id = ?').get('i-1') as { version: number };
  assert.equal(firstIssue.version, 2, '已成功的操作不会被重复执行');
});

test('TAN-11028：无操作的计划标为 no_op，未知团队直接拒绝', (t) => {
  const f = fixture(t);
  f.seedIssue({ id: 'i-1', identifier: 'TA-1', teamId: 'team-a', title: '甲' });
  const plan = f.service.plan({ teamId: 'team-a', objective: { goal: '只看不改' } }, actor);
  assert.equal(plan.operations.length, 0);
  assert.equal(plan.analysis.selected.length, 1);
  assert.equal(f.service.apply(plan.id, actor).state, 'no_op');

  assert.throws(() => f.service.plan({ teamId: 'nope', objective: { goal: 'x' } }, actor), /团队不存在/);
  assert.throws(() => f.service.get('missing'), /调度计划不存在/);
});
