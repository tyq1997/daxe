import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { labels, milestones, projectTeams, projects, teams } from '../../db/schema.ts';
import { IssueService } from './service.ts';
import { IssueServiceError } from './schemas.ts';

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-assoc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'daex.db');
}

function seed(handle: DbHandle): void {
  migrateDatabase(handle);
  handle.db.insert(teams).values([
    { id: 'team-a', name: 'A', key: 'AAA' },
    { id: 'team-b', name: 'B', key: 'BBB' },
  ]).run();
  // 项目 P-A 属于 A 团队；P-B 属于 B 团队。
  for (const [id, slug, teamId] of [
    ['p-a', 'p-a', 'team-a'],
    ['p-a2', 'p-a2', 'team-a'],
    ['p-b', 'p-b', 'team-b'],
  ] as const) {
    handle.db.insert(projects).values({
      id, name: id, slug, teamId, state: 'planned',
      autoAssignNewIssues: false,
    }).run();
    handle.db.insert(projectTeams).values({ projectId: id, teamId, isPrimary: true }).run();
  }
  handle.db.insert(milestones).values([
    { id: 'm-a1', projectId: 'p-a', name: 'A1' },
    { id: 'm-a2', projectId: 'p-a', name: 'A2' },
    { id: 'm-b1', projectId: 'p-b', name: 'B1' },
  ]).run();
  handle.db.insert(labels).values([
    { id: 'label-a', name: 'A标签', teamId: 'team-a' },
    { id: 'label-b', name: 'B标签', teamId: 'team-b' },
    { id: 'label-global', name: '全局标签', teamId: null },
  ]).run();
}

function errorCode(error: unknown): string {
  return error instanceof IssueServiceError ? error.code : '';
}

test('create_issue：项目归属团队不符 → VALIDATION_ERROR', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    seed(handle);
    const service = new IssueService(handle);
    assert.throws(
      () => service.create({ teamId: 'team-a', title: '跨团队项目', projectId: 'p-b' } as never),
      (error) => errorCode(error) === 'VALIDATION_ERROR',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('create_issue：同团队不同项目的里程碑 → NOT_FOUND', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    seed(handle);
    const service = new IssueService(handle);
    assert.throws(
      () => service.create({
        teamId: 'team-a', title: '错项目里程碑', projectId: 'p-a', milestoneId: 'm-b1',
      } as never),
      (error) => errorCode(error) === 'NOT_FOUND',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('create_issue：跨团队标签被拒，全局标签放行', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    seed(handle);
    const service = new IssueService(handle);
    assert.throws(
      () => service.create({
        teamId: 'team-a', title: '跨团队标签', labelIds: ['label-b'],
      } as never),
      (error) => errorCode(error) === 'VALIDATION_ERROR',
    );
    const created = service.create({
      teamId: 'team-a', title: '合法标签', labelIds: ['label-a', 'label-global'],
    } as never);
    assert.deepEqual(new Set(created.labelIds), new Set(['label-a', 'label-global']));
  } finally {
    closeDatabase(handle);
  }
});

test('update_issue：更换项目但沿用旧里程碑 → NOT_FOUND', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    seed(handle);
    const service = new IssueService(handle);
    const created = service.create({
      teamId: 'team-a', title: '换项目', projectId: 'p-a', milestoneId: 'm-a1',
    } as never);
    assert.throws(
      () => service.update(created.id, {
        version: created.version, projectId: 'p-a2',
      } as never),
      (error) => errorCode(error) === 'NOT_FOUND',
    );
    // 显式清空里程碑 + 换项目应成功。
    const swapped = service.update(created.id, {
      version: created.version, projectId: 'p-a2', milestoneId: null,
    } as never);
    assert.equal(swapped.projectId, 'p-a2');
    assert.equal(swapped.milestoneId, null);
  } finally {
    closeDatabase(handle);
  }
});

test('update_issue：同团队换里程碑合法，跨团队项目标签被拒', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    seed(handle);
    const service = new IssueService(handle);
    const created = service.create({ teamId: 'team-a', title: '换里程碑' } as never);
    const moved = service.update(created.id, {
      version: created.version, projectId: 'p-a', milestoneId: 'm-a2', labelIds: ['label-a'],
    } as never);
    assert.equal(moved.milestoneId, 'm-a2');
    assert.throws(
      () => service.update(moved.id, {
        version: moved.version, projectId: 'p-b', labelIds: ['label-b'],
      } as never),
      (error) => errorCode(error) === 'VALIDATION_ERROR',
    );
  } finally {
    closeDatabase(handle);
  }
});
