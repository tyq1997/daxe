import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../server/src/app.ts';
import { closeDatabase, openDatabase } from '../../server/src/db/client.ts';
import { migrateDatabase } from '../../server/src/db/migrate.ts';
import { createApiClient } from '../src/lib/api.ts';
import { ProjectsApi, loadProjectBoard } from '../src/features/projects/api.ts';
import { normalizeMilestoneDrafts } from '../src/features/projects/milestone-input.ts';
import {
  groupIssuesByMilestone,
  isOverdue,
  newIssueDefaults,
  progressPercent,
  projectSummary,
} from '../src/features/projects/progress.ts';

test('progressPercent：排除 canceled，空项目 0，整数四舍五入', () => {
  assert.equal(progressPercent({ total: 0, done: 0 }), 0);
  assert.equal(progressPercent({ total: 4, done: 1 }), 25);
  assert.equal(progressPercent({ total: 3, done: 2, canceled: 1 }), 100);
  assert.equal(progressPercent({ total: 3, done: 1, canceled: 1 }), 50);
});

test('isOverdue：过去且未完成才延期；done/canceled/无日期不算', () => {
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  assert.equal(isOverdue('2026-01-01T00:00:00.000Z', 'open', now), true);
  assert.equal(isOverdue('2026-01-01T00:00:00.000Z', 'done', now), false);
  assert.equal(isOverdue('2026-01-01T00:00:00.000Z', 'canceled', now), false);
  assert.equal(isOverdue('2026-12-01T00:00:00.000Z', 'open', now), false);
  assert.equal(isOverdue(null, 'open', now), false);
});

test('groupIssuesByMilestone：按里程碑分组，未分配的进 __none__', () => {
  const groups = groupIssuesByMilestone(
    [
      { id: 'a', milestoneId: 'm1' },
      { id: 'b', milestoneId: null },
      { id: 'c', milestoneId: 'm2' },
    ],
    [
      { id: 'm1', name: 'M1' },
      { id: 'm2', name: 'M2' },
    ],
  );
  assert.deepEqual(
    groups.map((group) => [group.id, group.issues.map((issue) => issue.id)]),
    [
      ['m1', ['a']],
      ['m2', ['c']],
      ['__none__', ['b']],
    ],
  );
});

test('TAN-11019：创建与详情共用里程碑输入校验与日期序列化', () => {
  const valid = normalizeMilestoneDrafts([
    { name: '  M1  ', targetAt: '2026-12-24' },
    { name: 'M2', targetAt: '', state: 'done' },
  ]);
  assert.deepEqual(valid, {
    milestones: [
      { name: 'M1', targetAt: new Date('2026-12-24T00:00:00.000Z').toISOString() },
      { name: 'M2', state: 'done' },
    ],
  });
  assert.match(normalizeMilestoneDrafts([{ name: '', targetAt: '' }]).error ?? '', /名称/);
  assert.match(normalizeMilestoneDrafts([{ name: 'M', targetAt: 'not-a-date' }]).error ?? '', /日期/);
});

test('项目页新建 issue 默认带 projectId / 可选 milestoneId', () => {
  assert.deepEqual(newIssueDefaults('p1'), { projectId: 'p1' });
  assert.deepEqual(newIssueDefaults('p1', 'm1'), { projectId: 'p1', milestoneId: 'm1' });
});

test('projectSummary：进度与延期标记', () => {
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const summary = projectSummary(
    {
      id: 'p1',
      name: 'P1',
      state: 'in_progress',
      targetAt: '2026-01-01T00:00:00.000Z',
      issueCounts: { total: 2, done: 1 },
      progressPercent: 50,
    },
    now,
  );
  assert.equal(summary, '50% · 已延期');
});

test('联调：建项目/里程碑/issue → 进度实时变化、延期高亮、issue 归属正确', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-proj-'));
  const dbPath = join(dir, 'daex.db');
  const seed = openDatabase(dbPath);
  migrateDatabase(seed);
  seed.sqlite
    .prepare("insert into teams (id, name, key) values ('team-p', 'Team', 'DCL')")
    .run();
  closeDatabase(seed);

  const app = buildApp({
    env: { DAEX_ALLOW_NO_AUTH: '1', AUTH_TOKEN: 'test-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
  });
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const api = new ProjectsApi(createApiClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      getToken: () => 'test-token',
      onError: () => {},
    }));

    const project = await api.createProject({ name: '验收项目', slug: 'acc', targetAt: '2020-01-01T00:00:00.000Z' });
    const milestone = await api.createMilestone(project.id, { name: 'M1', targetAt: '2020-01-01T00:00:00.000Z' });

    const created = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': 'test-token' },
      payload: {
        teamId: 'team-p',
        title: '项目内任务',
        ...newIssueDefaults(project.id, milestone.id),
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const issueId = (created.json() as { id: string }).id;

    let board = await loadProjectBoard(api, project.id);
    assert.equal(board.project.issueCounts.total, 1);
    assert.equal(board.project.progressPercent, 0);
    assert.equal(board.project.milestones[0]?.overdue, true, '过期未完成应高亮');
    assert.equal(board.groups.find((group) => group.id === milestone.id)?.issues.length, 1);

    await app.inject({
      method: 'PATCH',
      url: `/api/issues/${issueId}`,
      headers: { 'x-daex-token': 'test-token' },
      payload: { version: 1, state: 'done' },
    });

    board = await loadProjectBoard(api, project.id);
    assert.equal(board.project.progressPercent, 100, '完成 issue 后进度实时变化');
    assert.equal(board.project.milestones[0]?.overdue, false, '里程碑完成率 100% 后不再延期');

    // 从项目页新建的 issue 带 projectId
    assert.equal(board.groups.find((g) => g.id === milestone.id)?.issues[0]?.milestoneId, milestone.id);

    // TAN-11019：重排、移动与删除后，所有入口从 API 重读得到一致归属。
    const second = await api.createMilestone(project.id, { name: 'M2' });
    await api.reorderMilestones(project.id, [second.id, milestone.id]);
    const issue = board.groups.find((g) => g.id === milestone.id)!.issues[0]!;
    await api.moveIssue(issue.id, {
      version: issue.version,
      projectId: project.id,
      milestoneId: second.id,
    });
    board = await loadProjectBoard(api, project.id);
    assert.equal(board.project.milestones[0]?.id, second.id);
    assert.equal(board.groups.find((g) => g.id === second.id)?.issues.length, 1);

    await api.deleteMilestone(second.id);
    board = await loadProjectBoard(api, project.id);
    assert.equal(board.groups.find((g) => g.id === '__none__')?.issues.length, 1, '删除里程碑后事项回到未分配');
    assert.equal(board.project.issueCounts.total, 1, '事项本身保留');
  } finally {
    await app.close();
  }
});

