import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import type { Mailer } from '../auth/mailer.ts';
import { buildApp } from '../../app.ts';
import { ProjectService } from '../projects/service.ts';
import { ProjectLabelService } from './service.ts';
import { ProjectLabelServiceError } from './schemas.ts';

function setup(): { handle: DbHandle; service: ProjectLabelService; projects: ProjectService } {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  for (const [id, key] of [['ta', 'TA'], ['tb', 'TB'], ['tc', 'TC']]) {
    handle.sqlite.prepare('insert into teams (id, name, key) values (?, ?, ?)').run(id, key, key);
  }
  return { handle, service: new ProjectLabelService(handle), projects: new ProjectService(handle) };
}

function admin() {
  return { actorId: 'admin', teamId: null, teamIds: [], admin: true };
}

test('迁移：项目标签表与项目归档列表可用且重复执行幂等', () => {
  const handle = openDatabase(':memory:');
  try {
    const applied = migrateDatabase(handle);
    assert.ok(applied.includes('0033_project_labels.sql'));
    assert.deepEqual(migrateDatabase(handle), []);
    const tables = handle.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'project_label%'")
      .all() as Array<{ name: string }>;
    assert.deepEqual(tables.map((t) => t.name).sort(), ['project_label_links', 'project_labels']);
    const cols = handle.sqlite.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === 'archived_at'));
  } finally {
    closeDatabase(handle);
  }
});

test('作用域：工作区标签通用、团队标签限归属项目；同名按作用域判重', () => {
  const { handle, service, projects } = setup();
  try {
    const global = service.create({ name: '战略', color: '#FF0000' }, admin());
    const teamA = service.create({ name: '战略', teamId: 'ta' }, admin());
    assert.notEqual(global.id, teamA.id, '同名的团队标签与工作区标签可共存');
    assert.throws(
      () => service.create({ name: '战略' }, admin()),
      (e) => e instanceof ProjectLabelServiceError && e.code === 'CONFLICT',
    );

    const pA = projects.createProject({ name: 'A', slug: 'a', teamIds: ['ta'] });
    const pB = projects.createProject({ name: 'B', slug: 'b', teamIds: ['tb'] });
    projects.createProject({ name: 'Shared', slug: 'shared', teamIds: ['ta', 'tb'] });

    assert.deepEqual(service.availableForProject(pA.id, admin()).map((l) => l.id), [global.id, teamA.id]);
    assert.deepEqual(service.availableForProject(pB.id, admin()).map((l) => l.id), [global.id]);
    assert.throws(
      () => service.setProjectLabels(pB.id, [teamA.id], admin()),
      (e) => e instanceof ProjectLabelServiceError && e.code === 'VALIDATION',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('多标签与同名标签：按 ID 同时关联和筛选，同名作用域互不覆盖', () => {
  const { handle, service, projects } = setup();
  try {
    const global = service.create({ name: '重点', color: '#111111' }, admin());
    const teamA = service.create({ name: '重点', teamId: 'ta', color: '#222222' }, admin());
    const teamB = service.create({ name: '重点', teamId: 'tb', color: '#333333' }, admin());
    assert.equal(new Set([global.id, teamA.id, teamB.id]).size, 3, '同名标签在不同作用域必须保持不同 ID');

    const project = projects.createProject({
      name: 'Shared', slug: 'shared', teamIds: ['ta', 'tb'],
      labelIds: [global.id, teamA.id, teamB.id],
    });
    const expected = [global.id, teamA.id, teamB.id].sort();
    assert.deepEqual([...projects.getProject(project.id).labelIds].sort(), expected);
    assert.deepEqual(projects.getProject(project.id).labels.map((label) => label.id).sort(), expected);
    assert.deepEqual(service.projectLabels(project.id, admin()).map((label) => label.id).sort(), expected);
    for (const labelId of [global.id, teamA.id, teamB.id]) {
      assert.deepEqual(
        projects.listProjects({ labelIds: [labelId] }).map((item) => item.id),
        [project.id],
      );
    }
    assert.deepEqual(
      projects.listProjects({ labelIds: [teamA.id, teamB.id] }).map((item) => item.id),
      [project.id],
    );
  } finally {
    closeDatabase(handle);
  }
});

test('设置标签后刷新仍在、筛选正确，且事项标签不被误改', () => {
  const { handle, service, projects } = setup();
  try {
    const global = service.create({ name: '重点' }, admin());
    const teamA = service.create({ name: '团队A', teamId: 'ta' }, admin());
    handle.sqlite
      .prepare(`insert into labels (id, name, color, team_id) values ('issue-label-1', 'bug', '#123456', 'ta')`)
      .run();
    handle.sqlite
      .prepare(`insert into issues (id, identifier, title, state, creator_type, creator_id, team_id, project_id)
                values ('i1', 'TA-1', 'issue', 'todo', 'user', 'u1', 'ta', null)`)
      .run();
    handle.sqlite.prepare("insert into issue_labels (issue_id, label_id) values ('i1', 'issue-label-1')").run();

    const pA = projects.createProject({ name: 'A', slug: 'a', teamIds: ['ta'], labelIds: [global.id, teamA.id] });
    const pB = projects.createProject({ name: 'B', slug: 'b', teamIds: ['tb'], labelIds: [global.id] });
    projects.createProject({ name: 'C', slug: 'c', teamIds: ['tc'] });

    // 重新读取（等价于刷新）仍保留标签
    assert.deepEqual([...projects.getProject(pA.id).labelIds].sort(), [global.id, teamA.id].sort());
    assert.deepEqual(projects.getProject(pA.id).labels.map((l) => l.name), ['团队A', '重点']);
    assert.deepEqual(service.projectLabels(pA.id, admin()).map((l) => l.name).sort(), ['团队A', '重点'].sort());

    assert.deepEqual(projects.listProjects({ labelIds: [global.id] }).map((p) => p.id).sort(), [pA.id, pB.id].sort());
    assert.deepEqual(projects.listProjects({ labelIds: [global.id, teamA.id] }).map((p) => p.id), [pA.id]);

    const issueLabel = handle.sqlite
      .prepare('select label_id as labelId from issue_labels where issue_id = ?')
      .get('i1') as { labelId: string };
    assert.equal(issueLabel.labelId, 'issue-label-1', '项目标签不得改动事项标签');
    assert.equal(
      (handle.sqlite.prepare('select count(*) as n from labels').get() as { n: number }).n,
      1,
      '项目标签不得写入事项标签表',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('改名/颜色/停用：停用后不可新选但已关联项目保留；乐观锁', () => {
  const { handle, service, projects } = setup();
  try {
    const label = service.create({ name: '旧名', color: '#111111' }, admin());
    const project = projects.createProject({ name: 'A', slug: 'a', teamIds: ['ta'], labelIds: [label.id] });
    const renamed = service.update(label.id, { version: label.version, name: '新名', color: '#22AA33' }, admin());
    assert.equal(renamed.name, '新名');
    assert.equal(renamed.color, '#22aa33');
    assert.throws(
      () => service.update(label.id, { version: label.version, name: '并发' }, admin()),
      (e) => e instanceof ProjectLabelServiceError && e.code === 'CONFLICT',
    );
    const inactive = service.update(label.id, { version: renamed.version, isActive: false }, admin());
    assert.equal(inactive.isActive, false);
    assert.deepEqual(service.list({}, admin()).map((l) => l.id), []);
    assert.deepEqual(service.projectLabels(project.id, admin()).map((l) => l.name), ['新名']);
    assert.throws(
      () => service.setProjectLabels(project.id, [label.id], admin()),
      (e) => e instanceof ProjectLabelServiceError && e.code === 'VALIDATION',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('关联写入：保留停用/不可见/越界的既有关联，只覆盖可编辑部分', () => {
  const { handle, service, projects } = setup();
  try {
    const global = service.create({ name: '全局' }, admin());
    const teamA = service.create({ name: 'A标签', teamId: 'ta' }, admin());
    const teamB = service.create({ name: 'B标签', teamId: 'tb' }, admin());
    const project = projects.createProject({
      name: 'A', slug: 'a', teamIds: ['ta'], labelIds: [global.id, teamA.id],
    });
    // 模拟旧数据：项目已不属于 tb，但仍保留 tb 标签关联。
    handle.sqlite
      .prepare('insert into project_label_links (project_id, label_id) values (?, ?)')
      .run(project.id, teamB.id);
    handle.sqlite
      .prepare(`insert into users (id, email, name, password_hash, created_at, updated_at)
                values ('u1', 'u1@example.com', 'U1', 'x', datetime('now'), datetime('now'))`)
      .run();
    handle.sqlite
      .prepare(`insert into memberships (team_id, user_id, role, created_at, updated_at)
                values ('ta', 'u1', 'admin', datetime('now'), datetime('now'))`)
      .run();
    service.update(teamA.id, { version: teamA.version, isActive: false }, admin());

    const actor = { actorId: 'u1', teamId: 'ta', teamIds: ['ta'], admin: false };
    service.setProjectLabels(project.id, [global.id], actor);
    const expected = [global.id, teamA.id, teamB.id].sort();
    // 返回给当前用户的是可见子集；数据库关联用 admin 回读才能看到全部保留结果。
    assert.deepEqual(service.projectLabels(project.id, admin()).map((label) => label.id).sort(), expected);

    // 新提交的停用标签仍被拒绝，不会静默写入。
    assert.throws(
      () => service.setProjectLabels(project.id, [teamA.id], actor),
      (error) => error instanceof ProjectLabelServiceError && error.code === 'VALIDATION',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('通用项目更新：PATCH 的 labelIds 与专用入口共用写入，空列表保留停用/不可见关联', () => {
  const { handle, service, projects } = setup();
  try {
    const global = service.create({ name: '全局' }, admin());
    const inactive = service.create({ name: '停用保留' }, admin());
    const teamB = service.create({ name: 'B团队', teamId: 'tb' }, admin());
    const project = projects.createProject({
      name: 'Patch', slug: 'patch', teamIds: ['ta'], labelIds: [global.id, inactive.id],
    });
    // 模拟旧数据：非成员团队的标签仍有关联。
    handle.sqlite
      .prepare('insert into project_label_links (project_id, label_id) values (?, ?)')
      .run(project.id, teamB.id);
    service.update(inactive.id, { version: inactive.version, isActive: false }, admin());
    handle.sqlite
      .prepare(`insert into users (id, email, name, password_hash, created_at, updated_at)
                values ('u1', 'u1@example.com', 'U1', 'x', datetime('now'), datetime('now'))`)
      .run();
    handle.sqlite
      .prepare(`insert into memberships (team_id, user_id, role, created_at, updated_at)
                values ('ta', 'u1', 'admin', datetime('now'), datetime('now'))`)
      .run();
    const actor = { actorId: 'u1', teamId: 'ta', teamIds: ['ta'], admin: false };
    const version = project.version;

    const cleared = projects.updateProject(project.id, { version, labelIds: [] }, actor);
    // 启用且可见的 global 被覆盖清除；停用与不可见的既有标签仍在库中，但不返回给 A。
    assert.deepEqual(cleared.labelIds, [inactive.id]);
    assert.deepEqual(
      service.projectLabels(project.id, admin()).map((label) => label.id).sort(),
      [inactive.id, teamB.id].sort(),
    );

    const added = service.create({ name: '新标签' }, admin());
    const updated = projects.updateProject(project.id, { version: version + 1, labelIds: [added.id] }, actor);
    assert.deepEqual(
      [...updated.labelIds].sort(),
      [inactive.id, added.id].sort(),
    );
    // 两个入口写出的关联集合完全一致。
    service.setProjectLabels(project.id, [added.id], actor);
    assert.deepEqual(
      service.projectLabels(project.id, admin()).map((label) => label.id).sort(),
      [inactive.id, teamB.id, added.id].sort(),
    );
    assert.throws(
      () => projects.updateProject(project.id, { version: version + 2, labelIds: [inactive.id] }, actor),
      (error) => error instanceof ProjectLabelServiceError && error.code === 'VALIDATION',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('共享项目读取：A 成员在列表/详情/筛选看不到 B 团队标签，保存后数据库仍保留 B 关联', () => {
  const { handle, service, projects } = setup();
  try {
    const teamA = service.create({ name: 'A标签', teamId: 'ta' }, admin());
    const teamB = service.create({ name: 'B标签', teamId: 'tb' }, admin());
    const shared = projects.createProject({
      name: 'Shared', slug: 'shared-read', teamIds: ['ta', 'tb'], labelIds: [teamA.id, teamB.id],
    });
    handle.sqlite
      .prepare(`insert into users (id, email, name, password_hash, created_at, updated_at) values
                ('u1', 'u1@example.com', 'U1', 'x', datetime('now'), datetime('now')),
                ('u2', 'u2@example.com', 'U2', 'x', datetime('now'), datetime('now'))`)
      .run();
    handle.sqlite
      .prepare(`insert into memberships (team_id, user_id, role, created_at, updated_at) values
                ('ta', 'u1', 'admin', datetime('now'), datetime('now')),
                ('tb', 'u2', 'admin', datetime('now'), datetime('now'))`)
      .run();
    const actorA = { actorId: 'u1', teamId: 'ta', teamIds: ['ta'], admin: false };
    const actorB = { actorId: 'u2', teamId: 'tb', teamIds: ['tb'], admin: false };

    const detailA = projects.getProject(shared.id, actorA);
    assert.deepEqual(detailA.labels.map((label) => label.id), [teamA.id]);
    assert.deepEqual(detailA.labelIds, [teamA.id]);
    assert.deepEqual(
      projects.listProjects({ teamIds: ['ta'] }, actorA).find((project) => project.id === shared.id)!.labelIds,
      [teamA.id],
    );
    assert.deepEqual(projects.listProjects({ labelIds: [teamA.id] }, actorA).map((p) => p.id), [shared.id]);
    assert.deepEqual(projects.listProjects({ labelIds: [teamB.id] }, actorA), []);
    assert.deepEqual(
      [...projects.getProject(shared.id, admin()).labelIds].sort(),
      [teamA.id, teamB.id].sort(),
    );
    assert.deepEqual(service.list({ projectId: shared.id, includeInactive: 'true' }, actorA).map((l) => l.id), [teamA.id]);
    assert.deepEqual(service.list({ projectId: shared.id, includeInactive: 'true' }, actorB).map((l) => l.id), [teamB.id]);

    const saved = projects.updateProject(shared.id, { version: shared.version, labelIds: [] }, actorA);
    assert.deepEqual(saved.labelIds, []);
    assert.deepEqual(service.projectLabels(shared.id, admin()).map((l) => l.id), [teamB.id]);
    assert.deepEqual(projects.getProject(shared.id, actorB).labelIds, [teamB.id]);
  } finally {
    closeDatabase(handle);
  }
});

test('删除预览：只返回可见项目，确认按全量关联计数', () => {
  const { handle, service, projects } = setup();
  try {
    const label = service.create({ name: '内部', teamId: 'ta' }, admin());
    const visible = projects.createProject({ name: 'A', slug: 'a', teamIds: ['ta'], labelIds: [label.id] });
    const hidden = projects.createProject({ name: 'C', slug: 'c', teamIds: ['tc'] });
    handle.sqlite
      .prepare('insert into project_label_links (project_id, label_id) values (?, ?)')
      .run(hidden.id, label.id);
    handle.sqlite
      .prepare(`insert into users (id, email, name, password_hash, created_at, updated_at)
                values ('u1', 'u1@example.com', 'U1', 'x', datetime('now'), datetime('now'))`)
      .run();
    handle.sqlite
      .prepare(`insert into memberships (team_id, user_id, role, created_at, updated_at)
                values ('ta', 'u1', 'admin', datetime('now'), datetime('now'))`)
      .run();
    const actor = { actorId: 'u1', teamId: 'ta', teamIds: ['ta'], admin: false };

    assert.deepEqual(service.affectedProjects(label.id, actor).map((project) => project.id), [visible.id]);
    assert.deepEqual(
      service.affectedProjects(label.id, admin()).map((project) => project.id).sort(),
      [visible.id, hidden.id].sort(),
    );
    assert.throws(
      () => service.remove(label.id, actor),
      (error) =>
        error instanceof ProjectLabelServiceError &&
        error.code === 'VALIDATION' &&
        (error.details as { projectCount?: number })?.projectCount === 2 &&
        (error.details as { projects?: unknown[] })?.projects?.length === 1,
    );
    const result = service.remove(label.id, actor, true);
    assert.equal(result.removedLinks, 2, '不可见项目的关联也要实际解除');
    assert.deepEqual(service.projectLabels(visible.id, admin()).map((item) => item.id), []);
    assert.deepEqual(service.projectLabels(hidden.id, admin()).map((item) => item.id), []);
  } finally {
    closeDatabase(handle);
  }
});

test('仅不可见关联：删除预览安全且未显式确认时不会删除', () => {
  const { handle, service, projects } = setup();
  try {
    const label = service.create({ name: '隐藏关联标签', teamId: 'ta' }, admin());
    const hidden = projects.createProject({ name: '隐藏项目', slug: 'hidden-only', teamIds: ['tc'] });
    handle.sqlite
      .prepare('insert into project_label_links (project_id, label_id) values (?, ?)')
      .run(hidden.id, label.id);
    handle.sqlite
      .prepare(`insert into users (id, email, name, password_hash, created_at, updated_at)
                values ('u2', 'u2@example.com', 'U2', 'x', datetime('now'), datetime('now'))`)
      .run();
    handle.sqlite
      .prepare(`insert into memberships (team_id, user_id, role, created_at, updated_at)
                values ('ta', 'u2', 'admin', datetime('now'), datetime('now'))`)
      .run();
    const actor = { actorId: 'u2', teamId: 'ta', teamIds: ['ta'], admin: false };

    const preview = service.deletePreview(label.id, actor);
    assert.deepEqual(preview.items, [], '预览不得返回不可见项目的标题和 ID');
    assert.equal(preview.requiresConfirm, true, '只要存在关联就要求显式确认');
    assert.throws(
      () => service.remove(label.id, actor),
      (error) => {
        const details = error instanceof ProjectLabelServiceError
          ? (error.details as Record<string, unknown> | undefined)
          : undefined;
        return error instanceof ProjectLabelServiceError
          && error.code === 'VALIDATION'
          && details?.requiresConfirmation === true
          && !JSON.stringify(details).includes(hidden.id)
          && !JSON.stringify(details).includes(hidden.name);
      },
      '未确认时拒绝删除，且错误信息不得泄露隐藏项目',
    );
    assert.ok(service.get(label.id, actor), '未确认时标签仍在');
    assert.equal(
      (handle.sqlite.prepare('select count(*) as n from project_label_links where label_id = ?').get(label.id) as { n: number }).n,
      1,
      '未确认时关联仍在',
    );

    const result = service.remove(label.id, actor, true);
    assert.equal(result.removedLinks, 1, '显式确认后解除隐藏关联');
  } finally {
    closeDatabase(handle);
  }
});

test('写事务重查关联：预览后新增关联时未确认删除仍被拒绝', () => {
  const { handle, service, projects } = setup();
  try {
    const label = service.create({ name: '竞态标签', teamId: 'ta' }, admin());
    const hidden = projects.createProject({ name: '后绑定项目', slug: 'late-binding', teamIds: ['tc'] });
    assert.equal(service.deletePreview(label.id, admin()).requiresConfirm, false, '预览时确实没有关联');

    const linkSql = 'insert into project_label_links (project_id, label_id) values (?, ?)';
    const originalCountOf = (service as unknown as {
      countOf: (labelId: string) => number;
    }).countOf.bind(service);
    let calls = 0;
    (service as unknown as { countOf: (labelId: string) => number }).countOf = (labelId: string): number => {
      calls += 1;
      // 第 1 次是事务外的预览；第 2 次已在写事务内，模拟另一个请求刚刚绑定项目。
      if (calls === 2) handle.sqlite.prepare(linkSql).run(hidden.id, labelId);
      return originalCountOf(labelId);
    };
    try {
      assert.throws(
        () => service.remove(label.id, admin()),
        (error) => error instanceof ProjectLabelServiceError
          && error.code === 'VALIDATION'
          && (error.details as { requiresConfirmation?: boolean; projectCount?: number })?.requiresConfirmation === true
          && (error.details as { projectCount?: number })?.projectCount === 1,
        '写事务重查到新关联后必须拒绝未确认删除',
      );
    } finally {
      (service as unknown as { countOf: (labelId: string) => number }).countOf = originalCountOf;
    }
    assert.ok(service.get(label.id, admin()), '被拒绝后标签仍在');
    // 回滚会撤销模拟插入的关联；重新建立同一场景，验证确认后才真正解除。
    handle.sqlite.prepare(linkSql).run(hidden.id, label.id);
    const result = service.remove(label.id, admin(), true);
    assert.equal(result.removedLinks, 1, '显式确认后解除预览后新增的关联');
  } finally {
    closeDatabase(handle);
  }
});

test('删除行为：有关联需确认并预览影响，删除后项目与事项不受影响', () => {
  const { handle, service, projects } = setup();
  try {
    const label = service.create({ name: '待删' }, admin());
    const project = projects.createProject({ name: 'A', slug: 'a', teamIds: ['ta'], labelIds: [label.id] });
    const affected = service.affectedProjects(label.id, admin());
    assert.deepEqual(affected.map((p) => p.id), [project.id]);
    assert.equal(service.get(label.id, admin()).projectCount, 1);
    assert.throws(
      () => service.remove(label.id, admin()),
      (e) =>
        e instanceof ProjectLabelServiceError &&
        e.code === 'VALIDATION' &&
        (e.details as { requiresConfirmation?: boolean })?.requiresConfirmation === true,
    );
    const result = service.remove(label.id, admin(), true);
    assert.equal(result.removedLinks, 1);
    assert.deepEqual(projects.getProject(project.id).labelIds, []);
    assert.ok(handle.sqlite.prepare('select id from projects where id = ?').get(project.id));
  } finally {
    closeDatabase(handle);
  }
});

test('权限：非成员看不到团队标签，非管理员不能建工作区标签/管理团队标签', () => {
  const { handle, service } = setup();
  try {
    const teamLabel = service.create({ name: '内部', teamId: 'ta' }, admin());
    const outsider = { actorId: 'u2', teamId: 'tc', teamIds: ['tc'], admin: false };
    assert.deepEqual(service.list({}, outsider).map((l) => l.id), []);
    assert.throws(() => service.get(teamLabel.id, outsider), (e) => e instanceof ProjectLabelServiceError && e.code === 'NOT_FOUND');
    assert.throws(() => service.create({ name: '非法工作区' }, outsider), (e) => e instanceof ProjectLabelServiceError && e.code === 'FORBIDDEN');
    assert.throws(
      () => service.update(teamLabel.id, { version: teamLabel.version, name: '篡改' }, outsider),
      (e) => e instanceof ProjectLabelServiceError && e.code === 'FORBIDDEN',
    );
    assert.throws(() => service.remove(teamLabel.id, outsider), (e) => e instanceof ProjectLabelServiceError && e.code === 'FORBIDDEN');
  } finally {
    closeDatabase(handle);
  }
});

test('归档：默认列表隐藏，archived=true 只看归档，取消归档恢复', () => {
  const { handle, projects } = setup();
  try {
    const a = projects.createProject({ name: 'A', slug: 'a', teamIds: ['ta'] });
    projects.createProject({ name: 'B', slug: 'b', teamIds: ['ta'] });
    projects.updateProject(a.id, { version: a.version, archived: true });
    assert.deepEqual(projects.listProjects().map((p) => p.id), [projects.listProjects().find((p) => p.name === 'B')!.id]);
    const archived = projects.listProjects({ archived: true });
    assert.deepEqual(archived.map((p) => p.id), [a.id]);
    assert.ok(archived[0]!.archivedAt);
    const restored = projects.updateProject(a.id, { version: a.version + 1, archived: false });
    assert.equal(restored.archivedAt, null);
    assert.equal(projects.listProjects().length, 2);
  } finally {
    closeDatabase(handle);
  }
});

test('HTTP：真实登录用户可设置/回读项目标签，事项标签接口与权限独立', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-project-labels-'));
  const dbPath = join(dir, 'labels.db');
  const noopMailer = { sendVerification: async () => {}, sendRecovery: async () => {} } as unknown as Mailer;
  const prepared = openDatabase(dbPath);
  migrateDatabase(prepared);
  prepared.sqlite.prepare("insert into teams (id, name, key) values ('ta', 'TA', 'TA')").run();
  closeDatabase(prepared);
  const app = buildApp({
    env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
    mailer: noopMailer,
  } as never);
  try {
    await app.ready();
    // admin（静态 token）创建团队标签与项目
    const created = await app.inject({
      method: 'POST', url: '/api/project-labels',
      headers: { 'x-daex-token': 'dev-token' },
      payload: { name: 'HTTP标签', color: '#ABCDEF' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const labelId = (created.json() as { id: string }).id;
    const project = await app.inject({
      method: 'POST', url: '/api/projects',
      headers: { 'x-daex-token': 'dev-token' },
      payload: { name: 'HTTP项目', slug: 'http-project', teamIds: ['ta'], labelIds: [labelId] },
    });
    assert.equal(project.statusCode, 201, project.body);
    const projectId = (project.json() as { id: string }).id;

    const read = await app.inject({ method: 'GET', url: `/api/projects/${projectId}`, headers: { 'x-daex-token': 'dev-token' } });
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual((read.json() as { labelIds: string[] }).labelIds, [labelId]);

    const filtered = await app.inject({
      method: 'GET', url: `/api/projects?labelId=${labelId}`, headers: { 'x-daex-token': 'dev-token' },
    });
    assert.deepEqual((filtered.json() as Array<{ id: string }>).map((p) => p.id), [projectId]);

    // 事项标签接口仍独立存在，未被项目标签路由覆盖
    const issueLabels = await app.inject({
      method: 'GET', url: '/api/labels', headers: { 'x-daex-token': 'dev-token' },
    });
    assert.equal(issueLabels.statusCode, 200, issueLabels.body);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP PATCH /api/projects/:id 修改标签：空列表与专用入口一样保留不可编辑关联', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-project-patch-labels-'));
  const dbPath = join(dir, 'labels.db');
  const secret = 'project-labels-patch-secret-0123456789';
  const verificationTokens: string[] = [];
  const mailer = {
    async sendPasswordReset() {},
    async sendEmailVerification(mail: { token: string }) { verificationTokens.push(mail.token); },
  } as unknown as Mailer;

  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite
    .prepare("insert into teams (id, name, key) values ('ta', 'TA', 'TA'), ('tb', 'TB', 'TB')")
    .run();
  closeDatabase(handle);

  const app = buildApp({
    env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath, DAEX_AUTH_SECRET: secret },
    mailer,
    auth: {
      secret,
      mailer,
      rateLimits: {
        register: { limit: 100, windowMs: 60_000 },
        'verify-email': { limit: 100, windowMs: 60_000 },
        login: { limit: 100, windowMs: 60_000 },
      },
    },
  } as never);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const adminHeaders = { 'x-daex-token': 'dev-token', 'content-type': 'application/json' };
  const registered = await app.inject({
    method: 'POST', url: '/api/auth/register', headers: adminHeaders,
    payload: { email: 'label-user@example.com', name: 'User', password: 'Passw0rd!' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const verifyToken = verificationTokens.at(-1)!;
  assert.ok(verifyToken, '注册应产生邮箱验证 token');
  const verified = await app.inject({
    method: 'POST', url: '/api/auth/email/verify', headers: adminHeaders, payload: { email: 'label-user@example.com', code: verifyToken },
  });
  assert.equal(verified.statusCode, 200, verified.body);
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', headers: adminHeaders,
    payload: { email: 'label-user@example.com', password: 'Passw0rd!' },
  });
  assert.equal(login.statusCode, 200, login.body);
  const loginBody = login.json() as { user: { id: string }; tokens: { accessToken: string } };
  const asUser = {
    authorization: `Bearer ${loginBody.tokens.accessToken}`,
    'x-daex-token': 'dev-token', // Web/桌面写请求同时带静态 token，JWT 必须优先。
    'content-type': 'application/json',
  };

  handle = openDatabase(dbPath);
  handle.sqlite
    .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
    .run('ta', loginBody.user.id, 'admin', new Date().toISOString(), new Date().toISOString());
  closeDatabase(handle);

  const createLabel = async (name: string, teamId?: string): Promise<{ id: string; version: number }> => {
    const response = await app.inject({
      method: 'POST', url: '/api/project-labels', headers: adminHeaders,
      payload: { name, ...(teamId ? { teamId } : {}) },
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json() as { id: string; version: number };
  };
  const kept = await createLabel('停用保留');
  const added = await createLabel('可编辑');
  const teamB = await createLabel('B团队', 'tb');

  const created = await app.inject({
    method: 'POST', url: '/api/projects', headers: adminHeaders,
    payload: { name: 'Patch项目', slug: 'patch-labels', teamIds: ['ta', 'tb'], labelIds: [kept.id, added.id] },
  });
  assert.equal(created.statusCode, 201, created.body);
  const project = created.json() as { id: string; version: number };

  const deactivated = await app.inject({
    method: 'PATCH', url: `/api/project-labels/${kept.id}`, headers: adminHeaders,
    payload: { version: kept.version, isActive: false },
  });
  assert.equal(deactivated.statusCode, 200, deactivated.body);

  // 当前用户看不到 tb 团队的标签，但该项目仍存在这条历史关联。
  handle = openDatabase(dbPath);
  handle.sqlite
    .prepare('insert into project_label_links (project_id, label_id) values (?, ?)')
    .run(project.id, teamB.id);
  closeDatabase(handle);

  const cleared = await app.inject({
    method: 'PATCH', url: `/api/projects/${project.id}`, headers: asUser,
    payload: { version: project.version, labelIds: [] },
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  // 停用标签对 A 可见，B 团队标签在响应中隐藏，但库里仍保留。
  assert.deepEqual((cleared.json() as { labelIds: string[] }).labelIds, [kept.id]);

  const reread = async (): Promise<string[]> => {
    const response = await app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: adminHeaders });
    assert.equal(response.statusCode, 200, response.body);
    return [...(response.json() as { labelIds: string[] }).labelIds].sort();
  };
  assert.deepEqual(await reread(), [kept.id, teamB.id].sort());

  const dedicated = await app.inject({
    method: 'PUT', url: `/api/projects/${project.id}/labels`, headers: asUser, payload: { labelIds: [] },
  });
  assert.equal(dedicated.statusCode, 200, dedicated.body);
  assert.deepEqual(await reread(), [kept.id, teamB.id].sort());

  const rejected = await app.inject({
    method: 'PATCH', url: `/api/projects/${project.id}`, headers: asUser,
    payload: { version: project.version + 1, labelIds: [kept.id] },
  });
  assert.equal(rejected.statusCode, 400, rejected.body);
  assert.equal((rejected.json() as { error: { code: string } }).error.code, 'VALIDATION');

  const patched = await app.inject({
    method: 'PATCH', url: `/api/projects/${project.id}`, headers: asUser,
    payload: { version: project.version + 1, labelIds: [added.id] },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.deepEqual(
    [...(patched.json() as { labelIds: string[] }).labelIds].sort(),
    [kept.id, added.id].sort(),
  );
  assert.deepEqual(await reread(), [kept.id, teamB.id, added.id].sort());
});

test('HTTP 双团队回归：A 成员看不到共享项目的 B 标签，保存后 B 关联仍在库中', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-project-label-visibility-'));
  const dbPath = join(dir, 'labels.db');
  const secret = 'project-labels-visibility-secret-0123456789';
  const verificationTokens: string[] = [];
  const mailer = {
    async sendPasswordReset() {},
    async sendEmailVerification(mail: { token: string }) { verificationTokens.push(mail.token); },
  } as unknown as Mailer;

  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite
    .prepare("insert into teams (id, name, key) values ('ta', 'TA', 'TA'), ('tb', 'TB', 'TB')")
    .run();
  closeDatabase(handle);

  const app = buildApp({
    env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath, DAEX_AUTH_SECRET: secret },
    mailer,
    auth: {
      secret,
      mailer,
      rateLimits: {
        register: { limit: 100, windowMs: 60_000 },
        'verify-email': { limit: 100, windowMs: 60_000 },
        login: { limit: 100, windowMs: 60_000 },
      },
    },
  } as never);
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const adminHeaders = { 'x-daex-token': 'dev-token', 'content-type': 'application/json' };
  const register = async (email: string): Promise<{ id: string; token: string }> => {
    const registered = await app.inject({
      method: 'POST', url: '/api/auth/register', headers: adminHeaders,
      payload: { email, name: email.split('@')[0], password: 'Passw0rd!' },
    });
    assert.equal(registered.statusCode, 201, registered.body);
    const token = verificationTokens.at(-1)!;
    assert.ok(token, '注册应产生邮箱验证 token');
    const verified = await app.inject({
      method: 'POST', url: '/api/auth/email/verify', headers: adminHeaders, payload: { email, code: token },
    });
    assert.equal(verified.statusCode, 200, verified.body);
    const login = await app.inject({
      method: 'POST', url: '/api/auth/login', headers: adminHeaders,
      payload: { email, password: 'Passw0rd!' },
    });
    assert.equal(login.statusCode, 200, login.body);
    const body = login.json() as { user: { id: string }; tokens: { accessToken: string } };
    return { id: body.user.id, token: body.tokens.accessToken };
  };
  const userA = await register('visible-a@example.com');
  const userB = await register('visible-b@example.com');
  const as = (user: { token: string }, team: string): Record<string, string> => ({
    authorization: `Bearer ${user.token}`,
    'x-daex-team': team,
    'x-daex-token': 'dev-token', // JWT 必须优先于静态 token
    'content-type': 'application/json',
  });

  handle = openDatabase(dbPath);
  handle.sqlite
    .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
    .run('ta', userA.id, 'admin', new Date().toISOString(), new Date().toISOString());
  handle.sqlite
    .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
    .run('tb', userB.id, 'admin', new Date().toISOString(), new Date().toISOString());
  closeDatabase(handle);

  const createLabel = async (name: string, teamId: string): Promise<{ id: string }> => {
    const response = await app.inject({
      method: 'POST', url: '/api/project-labels', headers: adminHeaders,
      payload: { name, teamId },
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json() as { id: string };
  };
  const labelA = await createLabel('A团队标签', 'ta');
  const labelB = await createLabel('B团队标签', 'tb');
  const created = await app.inject({
    method: 'POST', url: '/api/projects', headers: adminHeaders,
    payload: { name: '共享项目', slug: 'shared-visibility', teamIds: ['ta', 'tb'], labelIds: [labelA.id, labelB.id] },
  });
  assert.equal(created.statusCode, 201, created.body);
  const project = created.json() as { id: string; version: number };

  const getProject = async (headers: Record<string, string>): Promise<{ id: string; labels: Array<{ id: string }>; labelIds: string[] }> => {
    const response = await app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as { id: string; labels: Array<{ id: string }>; labelIds: string[] };
  };
  const detailA = await getProject(as(userA, 'ta'));
  assert.deepEqual(detailA.labelIds, [labelA.id]);
  assert.deepEqual(detailA.labels.map((label) => label.id), [labelA.id]);
  assert.deepEqual(
    (await getProject(adminHeaders)).labelIds.slice().sort(),
    [labelA.id, labelB.id].sort(),
  );

  const listA = await app.inject({ method: 'GET', url: '/api/projects', headers: as(userA, 'ta') });
  assert.equal(listA.statusCode, 200, listA.body);
  const listed = (listA.json() as Array<{ id: string; labelIds: string[] }>).find((item) => item.id === project.id)!;
  assert.deepEqual(listed.labelIds, [labelA.id]);

  const filteredA = await app.inject({
    method: 'GET', url: `/api/projects?labelId=${labelB.id}`, headers: as(userA, 'ta'),
  });
  assert.equal(filteredA.statusCode, 200, filteredA.body);
  assert.deepEqual(filteredA.json(), []);
  const filteredB = await app.inject({
    method: 'GET', url: `/api/projects?labelId=${labelB.id}`, headers: as(userB, 'tb'),
  });
  assert.deepEqual((filteredB.json() as Array<{ id: string }>).map((item) => item.id), [project.id]);
  const dedicatedA = await app.inject({
    method: 'GET', url: `/api/project-labels?projectId=${project.id}&includeInactive=true`, headers: as(userA, 'ta'),
  });
  assert.deepEqual((dedicatedA.json() as { items: Array<{ id: string }> }).items.map((item) => item.id), [labelA.id]);

  // 未登录请求必须显式视为匿名身份，不能被当成可信的内部 service 调用。
  const anonymousList = await app.inject({ method: 'GET', url: '/api/projects' });
  assert.equal(anonymousList.statusCode, 200, anonymousList.body);
  const anonymousItem = (anonymousList.json() as Array<{
    id: string; labels: Array<{ id: string }>; labelIds: string[];
  }>).find((item) => item.id === project.id)!;
  assert.ok(anonymousItem, '匿名请求仍可看到共享项目');
  assert.deepEqual(anonymousItem.labelIds, [], '匿名列表不得返回 B 团队标签 ID');
  assert.deepEqual(anonymousItem.labels, [], '匿名列表不得返回 B 团队标签对象');

  const anonymousFiltered = await app.inject({
    method: 'GET', url: `/api/projects?labelId=${labelB.id}`,
  });
  assert.equal(anonymousFiltered.statusCode, 200, anonymousFiltered.body);
  assert.deepEqual(anonymousFiltered.json(), [], '匿名按 B 团队标签筛选不得查出项目');

  const saved = await app.inject({
    method: 'PATCH', url: `/api/projects/${project.id}`, headers: as(userA, 'ta'),
    payload: { version: project.version, labelIds: [] },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual((saved.json() as { labelIds: string[] }).labelIds, []);
  assert.deepEqual((await getProject(as(userA, 'ta'))).labelIds, []);
  assert.deepEqual((await getProject(adminHeaders)).labelIds, [labelB.id], '数据库仍保留 B 团队标签关联');
  assert.deepEqual((await getProject(as(userB, 'tb'))).labelIds, [labelB.id]);
  const filteredBAfter = await app.inject({
    method: 'GET', url: `/api/projects?labelId=${labelB.id}`, headers: as(userB, 'tb'),
  });
  assert.deepEqual(
    (filteredBAfter.json() as Array<{ id: string }>).map((item) => item.id),
    [project.id],
    'B 成员保存前后都能按自己的标签筛出项目',
  );

  // 仅存在不可见关联：预览不暴露隐藏项目，且不能因为没有可见项目就自动删除。
  const hiddenOnlyLabel = await createLabel('仅隐藏关联', 'ta');
  const hiddenProject = await app.inject({
    method: 'POST', url: '/api/projects', headers: adminHeaders,
    payload: { name: '不可见项目', slug: 'hidden-only-project', teamIds: ['tb'] },
  });
  assert.equal(hiddenProject.statusCode, 201, hiddenProject.body);
  const hiddenId = (hiddenProject.json() as { id: string }).id;
  handle = openDatabase(dbPath);
  handle.sqlite
    .prepare('insert into project_label_links (project_id, label_id) values (?, ?)')
    .run(hiddenId, hiddenOnlyLabel.id);
  closeDatabase(handle);

  const preview = await app.inject({
    method: 'GET', url: `/api/project-labels/${hiddenOnlyLabel.id}/affected`, headers: as(userA, 'ta'),
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const previewBody = preview.json() as {
    items: Array<{ id: string; name: string; slug: string }>;
    requiresConfirm: boolean;
  };
  assert.deepEqual(previewBody.items, [], '预览不得返回不可见项目的标题和 ID');
  assert.equal(previewBody.requiresConfirm, true, '只有不可见关联时仍要求显式确认');
  assert.ok(!preview.body.includes(hiddenId), '预览响应不得包含隐藏项目 ID');
  assert.ok(!preview.body.includes('不可见项目'), '预览响应不得包含隐藏项目标题');

  const deleteHeaders = as(userA, 'ta');
  delete deleteHeaders['content-type']; // Fastify 不接受 content-type: application/json 的空 body
  const unconfirmed = await app.inject({
    method: 'DELETE', url: `/api/project-labels/${hiddenOnlyLabel.id}`, headers: deleteHeaders,
  });
  assert.equal(unconfirmed.statusCode, 400, `没有显式确认不得自动删除：${unconfirmed.body}`);
  assert.ok(!unconfirmed.body.includes(hiddenId), '错误响应不得包含隐藏项目 ID');
  assert.ok(!unconfirmed.body.includes('不可见项目'), '错误响应不得包含隐藏项目标题');
  handle = openDatabase(dbPath);
  assert.ok(
    handle.sqlite.prepare('select id from project_labels where id = ?').get(hiddenOnlyLabel.id),
    '未确认时标签仍在',
  );
  assert.ok(
    handle.sqlite.prepare('select 1 from project_label_links where label_id = ?').get(hiddenOnlyLabel.id),
    '未确认时关联仍在',
  );
  closeDatabase(handle);

  const confirmed = await app.inject({
    method: 'DELETE', url: `/api/project-labels/${hiddenOnlyLabel.id}?confirm=true`, headers: deleteHeaders,
  });
  assert.equal(confirmed.statusCode, 204, confirmed.body);
  handle = openDatabase(dbPath);
  const remaining = handle.sqlite
    .prepare('select count(*) as n from project_label_links where label_id = ?')
    .get(hiddenOnlyLabel.id) as { n: number };
  assert.equal(remaining.n, 0, '显式确认后隐藏关联也被解除');
  closeDatabase(handle);

  // 零关联预览后新增不可见关联：自动删除必须被服务端拒绝，确认后才解除。
  const lateLabel = await createLabel('预览后绑定', 'ta');
  const emptyPreview = await app.inject({
    method: 'GET', url: `/api/project-labels/${lateLabel.id}/affected`, headers: as(userA, 'ta'),
  });
  assert.equal(emptyPreview.statusCode, 200, emptyPreview.body);
  assert.deepEqual(emptyPreview.json(), { items: [], requiresConfirm: false }, '零关联预览不应要求确认');
  handle = openDatabase(dbPath);
  handle.sqlite
    .prepare('insert into project_label_links (project_id, label_id) values (?, ?)')
    .run(hiddenId, lateLabel.id);
  closeDatabase(handle);

  const lateUnconfirmed = await app.inject({
    method: 'DELETE', url: `/api/project-labels/${lateLabel.id}`, headers: deleteHeaders,
  });
  assert.equal(lateUnconfirmed.statusCode, 400, `预览后新增关联必须拒绝自动删除：${lateUnconfirmed.body}`);
  const conflict = lateUnconfirmed.json() as {
    error?: { code?: string; details?: { requiresConfirmation?: boolean; projects?: unknown[] } };
  };
  assert.equal(conflict.error?.code, 'VALIDATION');
  assert.equal(conflict.error?.details?.requiresConfirmation, true, '返回是否需要确认，供前端刷新预览');
  assert.deepEqual(conflict.error?.details?.projects, [], '冲突详情不得泄露隐藏项目');
  assert.ok(!lateUnconfirmed.body.includes(hiddenId), '冲突响应不得包含隐藏项目 ID');
  assert.ok(!lateUnconfirmed.body.includes('不可见项目'), '冲突响应不得包含隐藏项目标题');
  handle = openDatabase(dbPath);
  assert.ok(
    handle.sqlite.prepare('select 1 from project_labels where id = ?').get(lateLabel.id),
    '首次删除被拒绝后标签仍在',
  );
  assert.ok(
    handle.sqlite.prepare('select 1 from project_label_links where label_id = ?').get(lateLabel.id),
    '首次删除被拒绝后关联仍在',
  );
  closeDatabase(handle);

  const lateConfirmed = await app.inject({
    method: 'DELETE', url: `/api/project-labels/${lateLabel.id}?confirm=true`, headers: deleteHeaders,
  });
  assert.equal(lateConfirmed.statusCode, 204, lateConfirmed.body);
  handle = openDatabase(dbPath);
  const lateRemaining = handle.sqlite
    .prepare('select count(*) as n from project_label_links where label_id = ?')
    .get(lateLabel.id) as { n: number };
  assert.equal(lateRemaining.n, 0, '用户确认后才解除关联');
  closeDatabase(handle);
});
