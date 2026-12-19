import assert from 'node:assert/strict';
import test from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ProjectService, ProjectServiceError } from './service.ts';

function setup(): { handle: DbHandle; service: ProjectService } {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  handle.sqlite
    .prepare("insert into teams (id, name, key) values ('team-1', 'Team', 'DCL')")
    .run();
  return { handle, service: new ProjectService(handle) };
}

function addIssue(handle: DbHandle, id: string, projectId: string, state: string, milestoneId?: string): void {
  handle.sqlite
    .prepare(
      `insert into issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id, milestone_id, created_at, updated_at, version)
       values (?, ?, ?, ?, 'none', 'user', 'u1', 'team-1', ?, ?, ?, ?, 1)`,
    )
    .run(
      id,
      `DCL-${id}`,
      `issue ${id}`,
      state,
      projectId,
      milestoneId ?? null,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
}

test('项目进度随 issue 完成实时变化；canceled 不计入分母', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'P1', slug: 'p1' });
    addIssue(handle, 'i1', project.id, 'done');
    addIssue(handle, 'i2', project.id, 'todo');
    addIssue(handle, 'i3', project.id, 'canceled');

    let view = service.getProject(project.id);
    assert.deepEqual(view.issueCounts, { total: 2, done: 1, canceled: 1 });
    assert.equal(view.progressPercent, 50);

    handle.sqlite.prepare("update issues set state = 'done' where id = 'i2'").run();
    view = service.getProject(project.id);
    assert.equal(view.progressPercent, 100);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11004：完成率按团队状态类别计算，不写死 done key', () => {
  const { handle, service } = setup();
  try {
    // 该团队把 in_progress 配置为 completed，done 改成 started。
    handle.sqlite
      .prepare(
        `insert into workflow_states (id, team_id, key, name, category, position) values
         ('ws-1', 'team-1', 'in_progress', '已交付', 'completed', 0),
         ('ws-2', 'team-1', 'done', '处理中', 'started', 1)`,
      )
      .run();
    const project = service.createProject({ name: 'P-cat', slug: 'p-cat' });
    addIssue(handle, 'c1', project.id, 'in_progress');
    addIssue(handle, 'c2', project.id, 'done');

    const view = service.getProject(project.id);
    assert.deepEqual(view.issueCounts, { total: 2, done: 1, canceled: 0 });
    assert.equal(view.progressPercent, 50);
  } finally {
    closeDatabase(handle);
  }
});

test('里程碑：按项目分组、完成率与延期高亮', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'P2', slug: 'p2' });
    const past = service.createMilestone(project.id, {
      name: 'M-past',
      targetAt: '2020-01-01T00:00:00.000Z',
    });
    const future = service.createMilestone(project.id, {
      name: 'M-future',
      targetAt: '2099-01-01T00:00:00.000Z',
    });
    addIssue(handle, 'a1', project.id, 'done', past.id);
    addIssue(handle, 'a2', project.id, 'todo', past.id);

    const detail = service.getProject(project.id);
    assert.equal(detail.milestones.length, 2);

    const pastView = detail.milestones.find((item) => item.id === past.id)!;
    assert.equal(pastView.progressPercent, 50);
    assert.equal(pastView.overdue, true, '目标日已过且未完成 → 延期');
    assert.equal(detail.milestones.find((item) => item.id === future.id)!.overdue, false);

    // 标记 done 后不再是延期
    service.updateMilestone(past.id, { version: past.version, state: 'done' });
    assert.equal(
      service.getProject(project.id).milestones.find((item) => item.id === past.id)!.overdue,
      false,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('CRUD 与乐观锁：重复 slug 409、版本冲突 409、删除级联', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'P3', slug: 'p3' });
    assert.throws(
      () => service.createProject({ name: 'dup', slug: 'p3' }),
      (error: unknown) => error instanceof ProjectServiceError && error.code === 'CONFLICT',
    );

    const updated = service.updateProject(project.id, { version: project.version, state: 'in_progress' });
    assert.equal(updated.state, 'in_progress');
    assert.equal(updated.version, project.version + 1);
    assert.throws(
      () => service.updateProject(project.id, { version: project.version, name: 'stale' }),
      (error: unknown) => error instanceof ProjectServiceError && error.code === 'CONFLICT',
    );

    const milestone = service.createMilestone(project.id, { name: 'M' });
    addIssue(handle, 'd1', project.id, 'todo', milestone.id);
    service.deleteProject(project.id);
    assert.throws(
      () => service.getProject(project.id),
      (error: unknown) => error instanceof ProjectServiceError && error.code === 'NOT_FOUND',
    );
    // 里程碑级联删除；issue 的 projectId 置空（外键 on delete set null 由 schema 负责）
    const remaining = handle.sqlite
      .prepare('select count(*) as n from milestones where id = ?')
      .get(milestone.id) as { n: number };
    assert.equal(remaining.n, 0);
  } finally {
    closeDatabase(handle);
  }
});

test('项目内 issue 列表：按 project 过滤、可再按 state', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'P4', slug: 'p4' });
    addIssue(handle, 'f1', project.id, 'todo');
    addIssue(handle, 'f2', project.id, 'done');

    assert.equal(service.projectIssues(project.id).length, 2);
    assert.equal(service.projectIssues(project.id, 'todo').length, 1);
  } finally {
    closeDatabase(handle);
  }
});

test('项目动态：创建后按时间倒序返回，空项目返回空列表', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({ name: 'Updates', slug: 'updates' });
    assert.deepEqual(service.listUpdates(project.id), []);
    const first = service.createUpdate(project.id, { body: '第一条更新', health: 'on_track' });
    const second = service.createUpdate(project.id, { body: '第二条更新', health: 'at_risk' });
    assert.equal(first.body, '第一条更新');
    assert.equal(second.health, 'at_risk');
    assert.deepEqual(service.listUpdates(project.id).map((item) => item.body), ['第二条更新', '第一条更新']);
    assert.equal(service.getProject(project.id).health, 'at_risk', '最新健康度必须回写项目');
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11020：发布/编辑/撤销保留历史，健康度回退且状态不被改写', () => {
  const { handle, service } = setup();
  try {
    const at = '2026-01-01T00:00:00.000Z';
    for (const id of ['u-author', 'u-member']) {
      handle.sqlite
        .prepare('insert into users (id, email, name, password_hash, created_at, updated_at) values (?, ?, ?, ?, ?, ?)')
        .run(id, `${id}@example.com`, id === 'u-author' ? '作者' : '成员', 'hash', at, at);
    }
    const project = service.createProject({ name: 'Health', slug: 'health', teamId: 'team-1', state: 'in_progress' });
    for (const userId of ['u-author', 'u-member']) {
      handle.sqlite
        .prepare('insert into project_members (project_id, user_id, created_at) values (?, ?, ?)')
        .run(project.id, userId, at);
    }
    const actor = { actorId: 'u-author', admin: false };

    const first = service.createUpdate(project.id, { body: '进展正常', health: 'on_track' }, actor);
    assert.equal(first.authorName, '作者');
    assert.deepEqual(first.selectedRecipientIds, ['u-member'], '选定通知对象为成员且排除作者');
    assert.equal(service.getProject(project.id).health, 'on_track');
    assert.equal(service.getProject(project.id).state, 'in_progress', '健康度不等于项目状态');

    const edited = service.editUpdate(project.id, first.id, {
      version: first.version, body: '发现风险', health: 'at_risk', notify: false,
    }, actor);
    assert.equal(edited.kind, 'update_edited');
    assert.equal(edited.supersedesId, first.id);
    assert.deepEqual(edited.selectedRecipientIds, []);
    assert.equal(service.getProject(project.id).health, 'at_risk');

    const revoked = service.revokeUpdate(project.id, edited.id, {
      version: edited.version, reason: '信息有误', notify: false,
    }, actor);
    assert.equal(revoked.kind, 'update_revoked');
    assert.equal(service.getProject(project.id).health, 'on_track', '撤销后回退到最近有效更新');
    assert.deepEqual(
      service.listUpdates(project.id).map((item) => item.kind).sort(),
      ['update', 'update_edited', 'update_revoked'],
      '历史不可删除',
    );
    assert.throws(
      () => service.editUpdate(project.id, first.id, { version: first.version, body: '过期编辑' }, actor),
      (error: unknown) => error instanceof ProjectServiceError && error.code === 'CONFLICT',
    );
    const view = service.getProject(project.id);
    assert.equal(view.lastUpdateAt, first.createdAt, '撤销后最近更新回退到仍有效的更新');
    assert.equal(view.healthStale, false);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11020：无更新/到期/陈旧提醒由服务端统一派生', () => {
  const { handle, service } = setup();
  try {
    const staleProject = service.createProject({ name: 'Stale', slug: 'stale', targetAt: '2020-01-01T00:00:00.000Z' });
    let view = service.getProject(staleProject.id);
    assert.equal(view.healthStale, false, '刚创建时还未发布更新不算超期');
    const createdAt = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    handle.sqlite.prepare('UPDATE projects SET created_at = ? WHERE id = ?').run(createdAt, staleProject.id);
    view = service.getProject(staleProject.id);
    assert.equal(view.healthStale, true);
    assert.equal(view.dueReminder, true);
    assert.equal(view.lastUpdateAt, null);

    handle.sqlite
      .prepare("update project_updates set created_at = ? where id = ?")
      .run(new Date().toISOString(), service.createUpdate(staleProject.id, { body: '刚刚更新' }).id);
    view = service.getProject(staleProject.id);
    assert.equal(view.healthStale, false);
    assert.equal(view.dueReminder, true, '到期提醒与更新新鲜度是两件事');
  } finally {
    closeDatabase(handle);
  }
});
