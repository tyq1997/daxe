import assert from 'node:assert/strict';
import test from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import type { ProjectActor } from '../projects/teams.ts';
import { ProjectService } from '../projects/service.ts';
import { InitiativeService, InitiativeServiceError } from './service.ts';

function setup(): { handle: DbHandle; service: InitiativeService; projects: ProjectService } {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  for (const [id, key] of [
    ['ta', 'TA'],
    ['tb', 'TB'],
    ['tc', 'TC'],
  ]) {
    handle.sqlite.prepare('insert into teams (id, name, key) values (?, ?, ?)').run(id, key, key);
  }
  const projects = new ProjectService(handle);
  return { handle, service: new InitiativeService(handle, projects), projects };
}

function addIssue(handle: DbHandle, id: string, projectId: string, teamId: string, state = 'todo'): void {
  handle.sqlite
    .prepare(
      `insert into issues (id, identifier, title, state, priority, creator_type, creator_id,
                           team_id, project_id, created_at, updated_at, version)
       values (?, ?, ?, ?, 'none', 'user', 'u1', ?, ?, '2026-01-01T00:00:00.000Z',
               '2026-01-01T00:00:00.000Z', 1)`,
    )
    .run(id, `${teamId.toUpperCase()}-${id}`, `issue ${id}`, state, teamId, projectId);
}

const adminActor: ProjectActor = { actorId: 'admin', admin: true };
const actorA: ProjectActor = { actorId: 'ua', teamIds: ['ta'], admin: false };
const actorC: ProjectActor = { actorId: 'uc', teamIds: ['tc'], admin: false };

test('组合进度按可见项目事项加权，项目或权限变化后实时重算', () => {
  const { handle, service, projects } = setup();
  try {
    const p1 = projects.createProject({ name: 'P1', slug: 'p1', teamIds: ['ta'] });
    const p2 = projects.createProject({ name: 'P2', slug: 'p2', teamIds: ['tb'] });
    addIssue(handle, 'i1', p1.id, 'ta', 'done');
    addIssue(handle, 'i2', p1.id, 'ta');
    addIssue(handle, 'i3', p2.id, 'tb');

    const initiative = service.createInitiative(
      {
        name: '发布组合',
        projectIds: [p1.id, p2.id],
        visibility: 'workspace',
      },
      adminActor,
    );
    assert.equal(initiative.progress.projectCount, 2);
    assert.deepEqual(initiative.progress.issueCounts, { total: 3, done: 1, canceled: 0 });
    assert.equal(initiative.progress.progressPercent, 33);

    handle.sqlite.prepare("update issues set state = 'done' where id = 'i3'").run();
    assert.equal(service.getInitiative(initiative.id, adminActor).progress.progressPercent, 67);

    // 移除项目关联后立即回到 1/2。
    const removed = service.updateInitiative(
      initiative.id,
      {
        version: initiative.version,
        projectIds: [p1.id],
      },
      adminActor,
    );
    assert.equal(removed.progress.totalProjectCount, 1);
    assert.equal(removed.progress.progressPercent, 50);
  } finally {
    closeDatabase(handle);
  }
});

test('跨团队可见性：限定团队、只暴露有权项目，第三团队不可见', () => {
  const { handle, service, projects } = setup();
  try {
    const pA = projects.createProject({ name: 'PA', slug: 'pa', teamIds: ['ta'] });
    const pB = projects.createProject({ name: 'PB', slug: 'pb', teamIds: ['tb'] });
    const pShared = projects.createProject({ name: 'PS', slug: 'ps', teamIds: ['ta', 'tb'] });
    addIssue(handle, 'a1', pA.id, 'ta', 'done');
    addIssue(handle, 'b1', pB.id, 'tb', 'done');
    addIssue(handle, 's1', pShared.id, 'ta', 'done');

    const initiative = service.createInitiative(
      {
        name: 'A 团队计划',
        visibility: 'teams',
        teamIds: ['ta'],
        projectIds: [pA.id, pB.id, pShared.id],
      },
      actorA,
    );
    const forA = service.getInitiative(initiative.id, actorA);
    assert.deepEqual(
      forA.projects.map((project) => project.id).sort(),
      [pA.id, pShared.id].sort(),
    );
    assert.deepEqual(forA.progress.issueCounts, { total: 2, done: 2, canceled: 0 });
    assert.equal(forA.progress.progressPercent, 100);
    assert.equal(service.listInitiatives({}, actorA).length, 1);
    assert.equal(service.listInitiatives({}, actorC).length, 0);
    assert.throws(
      () => service.getInitiative(initiative.id, actorC),
      (error: unknown) => error instanceof InitiativeServiceError && error.code === 'NOT_FOUND',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('子计划循环与层级约束', () => {
  const { handle, service } = setup();
  try {
    const parent = service.createInitiative({ name: '父计划' });
    const child = service.createInitiative({ name: '子计划', parentId: parent.id });
    assert.deepEqual(parent.childIds, []);
    assert.deepEqual(service.getInitiative(parent.id).childIds, [child.id]);

    assert.throws(
      () => service.updateInitiative(parent.id, { version: parent.version, parentId: child.id }),
      (error: unknown) =>
        error instanceof InitiativeServiceError &&
        error.code === 'VALIDATION' &&
        /循环/.test(error.message),
    );
    assert.throws(
      () => service.createInitiative({ name: '自环', parentId: 'missing' }),
      (error: unknown) => error instanceof InitiativeServiceError && error.code === 'VALIDATION',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('归档保留历史，默认列表隐藏且可显式恢复', () => {
  const { handle, service, projects } = setup();
  try {
    const project = projects.createProject({ name: 'P', slug: 'p', teamIds: ['ta'] });
    const initiative = service.createInitiative({ name: '历史计划', projectIds: [project.id] });
    const archived = service.archiveInitiative(initiative.id, initiative.version, true);
    assert.ok(archived.archivedAt);
    assert.equal(service.listInitiatives().length, 0);
    assert.equal(service.listInitiatives({ includeArchived: true }).length, 1);
    assert.equal(service.getInitiative(initiative.id, adminActor).projects.length, 1, '归档不删除项目关联');

    const restored = service.archiveInitiative(initiative.id, archived.version, false);
    assert.equal(restored.archivedAt, null);
    assert.equal(service.listInitiatives().length, 1);
  } finally {
    closeDatabase(handle);
  }
});

test('层级聚合包含子计划项目，但不重复计数', () => {
  const { handle, service, projects } = setup();
  try {
    const p1 = projects.createProject({ name: 'P1', slug: 'p1', teamIds: ['ta'] });
    const p2 = projects.createProject({ name: 'P2', slug: 'p2', teamIds: ['ta'] });
    addIssue(handle, 'i1', p1.id, 'ta', 'done');
    addIssue(handle, 'i2', p2.id, 'ta');
    const parent = service.createInitiative({ name: '父', projectIds: [p1.id] });
    const child = service.createInitiative({ name: '子', parentId: parent.id, projectIds: [p1.id, p2.id] });
    const view = service.getInitiative(parent.id, adminActor);
    assert.equal(view.projects.length, 1, '详情只列直接关联项目');
    assert.equal(view.progress.totalProjectCount, 2, '进度含子计划且去重');
    assert.deepEqual(view.progress.issueCounts, { total: 2, done: 1, canceled: 0 });
    assert.equal(view.progress.progressPercent, 50);
    assert.deepEqual(view.childIds, [child.id]);
  } finally {
    closeDatabase(handle);
  }
});
