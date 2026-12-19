import assert from 'node:assert/strict';
import test from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ProjectService, ProjectServiceError } from './service.ts';

function setup(): { handle: DbHandle; service: ProjectService } {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id, name, key) values ('team-1', 'Team', 'DCL')").run();
  return { handle, service: new ProjectService(handle) };
}

function addIssue(
  handle: DbHandle,
  id: string,
  projectId: string,
  milestoneId: string | null,
  state = 'todo',
): void {
  handle.sqlite
    .prepare(
      `insert into issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, milestone_id, created_at, updated_at, version)
       values (?, ?, ?, ?, 'none', 'user', 'u1', 'team-1', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
    )
    .run(id, `DCL-${id}`, `issue ${id}`, state, projectId, milestoneId);
}

function expectCode(run: () => unknown, code: 'CONFLICT' | 'VALIDATION'): void {
  assert.throws(
    run,
    (error: unknown) => error instanceof ProjectServiceError && error.code === code,
  );
}

test('TAN-11019：新建里程碑自动追加到末尾，重排按给定顺序落库', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'P', slug: 'p' });
    const first = service.createMilestone(project.id, { name: 'M1' });
    const second = service.createMilestone(project.id, { name: 'M2' });
    const third = service.createMilestone(project.id, { name: 'M3' });
    assert.deepEqual([first.position, second.position, third.position], [0, 1, 2]);

    const reordered = service.reorderMilestones(project.id, {
      ids: [third.id, first.id, second.id],
    });
    assert.deepEqual(
      reordered.map((item) => item.id),
      [third.id, first.id, second.id],
    );
    assert.deepEqual(
      reordered.map((item) => item.position),
      [0, 1, 2],
    );
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11019：跨项目、重复和缺项的重排都被拒绝且不写入', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'P', slug: 'p' });
    const other = service.createProject({ name: 'Other', slug: 'other' });
    const first = service.createMilestone(project.id, { name: 'M1' });
    const second = service.createMilestone(project.id, { name: 'M2' });
    const foreign = service.createMilestone(other.id, { name: 'Foreign' });

    expectCode(
      () => service.reorderMilestones(project.id, { ids: [foreign.id, first.id, second.id] }),
      'VALIDATION',
    );
    expectCode(
      () => service.reorderMilestones(project.id, { ids: [first.id, first.id, second.id] }),
      'VALIDATION',
    );
    expectCode(() => service.reorderMilestones(project.id, { ids: [first.id] }), 'VALIDATION');
    assert.deepEqual(
      service.getProject(project.id).milestones.map((item) => item.id),
      [first.id, second.id],
      '校验失败不应改变顺序',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11019：删除里程碑保留事项并回到未分配；取消事项不计入进度', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'P', slug: 'p' });
    const milestone = service.createMilestone(project.id, { name: 'M1' });
    addIssue(handle, 'i1', project.id, milestone.id, 'done');
    addIssue(handle, 'i2', project.id, milestone.id, 'todo');
    addIssue(handle, 'i3', project.id, milestone.id, 'canceled');

    let detail = service.getProject(project.id);
    assert.deepEqual(detail.milestones[0]!.issueCounts, { total: 2, done: 1 });
    assert.equal(detail.milestones[0]!.progressPercent, 50);

    service.deleteMilestone(milestone.id);
    const rows = handle.sqlite
      .prepare(
        'select id, project_id as projectId, milestone_id as milestoneId, version from issues order by id',
      )
      .all() as Array<{
      id: string;
      projectId: string;
      milestoneId: string | null;
      version: number;
    }>;
    assert.equal(rows.length, 3, '事项必须保留');
    assert.ok(rows.every((row) => row.milestoneId === null && row.projectId === project.id));
    assert.ok(
      rows.every((row) => row.version === 2),
      '解绑应递增版本便于其它入口刷新',
    );

    detail = service.getProject(project.id);
    assert.equal(detail.milestones.length, 0);
    assert.deepEqual(detail.issueCounts, { total: 2, done: 1, canceled: 1 });
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11019：里程碑编辑遇到版本冲突返回 409', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'P', slug: 'p' });
    const milestone = service.createMilestone(project.id, { name: 'M1' });
    const updated = service.updateMilestone(milestone.id, {
      version: milestone.version,
      targetAt: '2020-01-01T00:00:00.000Z',
      state: 'done',
    });
    assert.equal(updated.version, milestone.version + 1);
    expectCode(
      () => service.updateMilestone(milestone.id, { version: milestone.version, name: 'stale' }),
      'CONFLICT',
    );
    assert.equal(service.getProject(project.id).milestones[0]!.name, 'M1', '冲突写入不应生效');
  } finally {
    closeDatabase(handle);
  }
});
