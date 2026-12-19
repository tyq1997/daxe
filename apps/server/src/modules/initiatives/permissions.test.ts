import assert from 'node:assert/strict';
import Fastify, { type FastifyInstance } from 'fastify';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import type { ProjectActor } from '../projects/teams.ts';
import { ProjectService } from '../projects/service.ts';
import { registerInitiativeRoutes } from './routes.ts';
import type { InitiativeView } from './schemas.ts';
import { InitiativeService } from './service.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const admin: ProjectActor = { actorId: 'root', admin: true };

/** x-test-actor -> 身份；不带头或未知值视为匿名。 */
const ACTORS: Record<string, ProjectActor> = {
  ua: { actorId: 'ua', teamIds: ['ta'], admin: false },
  ur: { actorId: 'ur', teamIds: ['ta'], admin: false },
  ub: { actorId: 'ub', teamIds: ['tb'], admin: false },
  um: { actorId: 'um', teamIds: ['ta', 'tb'], admin: false },
  uall: { actorId: 'uall', teamIds: ['ta', 'tb'], admin: false },
};

type ActorKey = keyof typeof ACTORS;

function setup(t: TestContext): {
  handle: DbHandle;
  service: InitiativeService;
  projects: ProjectService;
  app: FastifyInstance;
} {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  for (const id of ['ta', 'tb']) {
    handle.sqlite.prepare('insert into teams (id, name, key) values (?, ?, ?)').run(id, id, id.toUpperCase());
  }
  for (const [id, name] of [
    ['ua', 'A 写'],
    ['ur', 'A 只读'],
    ['ub', 'B 写'],
    ['um', 'A 写 B 只读'],
    ['uall', 'A B 均可写'],
  ]) {
    handle.sqlite
      .prepare('insert into users (id, email, name, password_hash, created_at, updated_at) values (?, ?, ?, ?, ?, ?)')
      .run(id, `${id}@example.com`, name, 'hash', NOW, NOW);
  }
  const membership = handle.sqlite.prepare(
    'insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)',
  );
  membership.run('ta', 'ua', 'admin', NOW, NOW);
  membership.run('ta', 'ur', 'viewer', NOW, NOW);
  membership.run('tb', 'ub', 'admin', NOW, NOW);
  membership.run('ta', 'um', 'admin', NOW, NOW);
  membership.run('tb', 'um', 'viewer', NOW, NOW);
  membership.run('ta', 'uall', 'admin', NOW, NOW);
  membership.run('tb', 'uall', 'admin', NOW, NOW);

  const projects = new ProjectService(handle);
  const service = new InitiativeService(handle, projects);
  const app = Fastify({ logger: false });
  app.register(async (instance) => {
    registerInitiativeRoutes(instance, {
      service: () => service,
      authorize: (request) => {
        const key = request.headers['x-test-actor'];
        const found = typeof key === 'string' ? ACTORS[key] : undefined;
        return found ?? null;
      },
    });
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  return { handle, service, projects, app };
}

function call(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  actor?: ActorKey,
  payload?: Record<string, unknown>,
) {
  return app.inject({
    method,
    url,
    headers: actor ? { 'x-test-actor': actor } : {},
    ...(payload ? { payload } : {}),
  });
}

function okBody<T>(body: string): T {
  return JSON.parse(body) as T;
}

test('匿名：仅工作区级可读且不暴露项目明细，团队计划不可见，写操作全部拒绝', async (t) => {
  const { app, service, projects } = setup(t);
  const project = projects.createProject({ name: 'PA', slug: 'pa', teamIds: ['ta'] }, admin);
  const workspace = service.createInitiative(
    { name: '工作区计划', visibility: 'workspace', projectIds: [project.id] },
    admin,
  );
  const teamOnly = service.createInitiative(
    { name: 'A 团队计划', visibility: 'teams', teamIds: ['ta'], projectIds: [project.id] },
    admin,
  );

  const list = await call(app, 'GET', '/api/initiatives');
  assert.equal(list.statusCode, 200);
  const items = okBody<InitiativeView[]>(list.body);
  assert.deepEqual(
    items.map((item) => item.id),
    [workspace.id],
  );
  const [only] = items;
  assert.ok(only, '应返回一个工作区级计划');
  assert.equal(only.projects.length, 0, '匿名不应读取项目明细');
  assert.deepEqual(only.progress.issueCounts, { total: 0, done: 0, canceled: 0 });

  const detail = await call(app, 'GET', `/api/initiatives/${teamOnly.id}`);
  assert.equal(detail.statusCode, 404);
  const filtered = await call(app, 'GET', '/api/initiatives?teamId=ta');
  assert.deepEqual(okBody<InitiativeView[]>(filtered.body), []);

  const created = await call(app, 'POST', '/api/initiatives', undefined, { name: '匿名创建' });
  assert.equal(created.statusCode, 403, created.body);
  const patched = await call(app, 'PATCH', `/api/initiatives/${workspace.id}`, undefined, {
    version: workspace.version,
    name: '匿名改名',
  });
  assert.equal(patched.statusCode, 403, patched.body);
  const archived = await call(app, 'POST', `/api/initiatives/${workspace.id}/archive`, undefined, {
    version: workspace.version,
    archived: true,
  });
  assert.equal(archived.statusCode, 403, archived.body);

  assert.equal(service.getInitiative(workspace.id, admin).name, '工作区计划');
  assert.equal(service.getInitiative(workspace.id, admin).version, workspace.version);
});

test('只读成员：可读目标团队计划，但不能创建、编辑、归档', async (t) => {
  const { app, service, projects } = setup(t);
  const project = projects.createProject({ name: 'PA', slug: 'pa', teamIds: ['ta'] }, admin);
  const initiative = service.createInitiative(
    { name: 'A 团队计划', visibility: 'teams', teamIds: ['ta'], projectIds: [project.id] },
    admin,
  );

  const detail = await call(app, 'GET', `/api/initiatives/${initiative.id}`, 'ur');
  assert.equal(detail.statusCode, 200, detail.body);
  const view = okBody<InitiativeView>(detail.body);
  assert.deepEqual(
    view.projects.map((item) => item.id),
    [project.id],
  );

  const created = await call(app, 'POST', '/api/initiatives', 'ur', {
    name: '只读创建',
    visibility: 'teams',
    teamIds: ['ta'],
  });
  assert.equal(created.statusCode, 403, created.body);
  const patched = await call(app, 'PATCH', `/api/initiatives/${initiative.id}`, 'ur', {
    version: initiative.version,
    name: '只读改名',
  });
  assert.equal(patched.statusCode, 403, patched.body);
  const archived = await call(app, 'POST', `/api/initiatives/${initiative.id}/archive`, 'ur', {
    version: initiative.version,
    archived: true,
  });
  assert.equal(archived.statusCode, 403, archived.body);

  assert.equal(service.getInitiative(initiative.id, admin).version, initiative.version);
});

test('一支团队可写但目标团队不可写：按实际目标团队逐项拒绝', async (t) => {
  const { app, service, projects } = setup(t);
  const projectB = projects.createProject({ name: 'PB', slug: 'pb', teamIds: ['tb'] }, admin);
  // um 在 ta 有 issue.write、在 tb 只有 issue.read。
  const targetTeam = await call(app, 'POST', '/api/initiatives', 'um', {
    name: '目标团队只读',
    visibility: 'teams',
    teamIds: ['tb'],
  });
  assert.equal(targetTeam.statusCode, 403, targetTeam.body);

  const targetProject = await call(app, 'POST', '/api/initiatives', 'um', {
    name: '项目属于只读团队',
    visibility: 'workspace',
    projectIds: [projectB.id],
  });
  assert.equal(targetProject.statusCode, 403, targetProject.body);

  const initiative = service.createInitiative(
    { name: 'B 团队计划', visibility: 'teams', teamIds: ['tb'] },
    admin,
  );
  // PATCH 不带 teamIds 时也必须按当前限定团队校验，不能退化成任意成员团队。
  const patched = await call(app, 'PATCH', `/api/initiatives/${initiative.id}`, 'um', {
    version: initiative.version,
    name: '越权改名',
  });
  assert.equal(patched.statusCode, 403, patched.body);
  const archived = await call(app, 'POST', `/api/initiatives/${initiative.id}/archive`, 'um', {
    version: initiative.version,
    archived: true,
  });
  assert.equal(archived.statusCode, 403, archived.body);
  assert.equal(service.getInitiative(initiative.id, admin).version, initiative.version);
});

test('跨团队父级：写入需覆盖父级团队，读取不泄漏子团队项目', async (t) => {
  const { app, service, projects } = setup(t);
  const projectA = projects.createProject({ name: 'PA', slug: 'pa', teamIds: ['ta'] }, admin);
  const projectB = projects.createProject({ name: 'PB', slug: 'pb', teamIds: ['tb'] }, admin);
  const parentB = service.createInitiative(
    { name: 'B 团队父计划', visibility: 'teams', teamIds: ['tb'] },
    admin,
  );

  const crossParent = await call(app, 'POST', '/api/initiatives', 'um', {
    name: '跨团队子计划',
    visibility: 'teams',
    teamIds: ['ta'],
    parentId: parentB.id,
  });
  assert.equal(crossParent.statusCode, 403, crossParent.body);
  const singleTeam = await call(app, 'POST', '/api/initiatives', 'ua', {
    name: 'A 用户挂 B 父计划',
    parentId: parentB.id,
  });
  assert.equal(singleTeam.statusCode, 403, singleTeam.body);

  const parentA = service.createInitiative(
    { name: 'A 团队父计划', projectIds: [projectA.id] },
    admin,
  );
  service.createInitiative(
    { name: 'B 团队子计划', parentId: parentA.id, visibility: 'teams', teamIds: ['tb'], projectIds: [projectB.id] },
    admin,
  );
  const detail = await call(app, 'GET', `/api/initiatives/${parentA.id}`, 'ua');
  assert.equal(detail.statusCode, 200, detail.body);
  const view = okBody<InitiativeView>(detail.body);
  assert.deepEqual(view.childIds, [], '不得暴露无权查看的子计划');
  assert.deepEqual(
    view.projects.map((item) => item.id),
    [projectA.id],
  );
  assert.equal(view.progress.totalProjectCount, 1, '不得把跨团队子计划项目计入进度');
});

test('更新归属：移除原团队也需要原团队写权限，拒绝后记录不变', async (t) => {
  const { app, service } = setup(t);
  const initiative = service.createInitiative(
    { name: 'A+B 计划', visibility: 'teams', teamIds: ['ta', 'tb'] },
    admin,
  );

  const denied = await call(app, 'PATCH', `/api/initiatives/${initiative.id}`, 'um', {
    version: initiative.version,
    name: '不应生效',
    teamIds: ['ta'],
  });
  assert.equal(denied.statusCode, 403, denied.body);
  const unchanged = service.getInitiative(initiative.id, admin);
  assert.deepEqual(unchanged.teamIds, ['ta', 'tb'], '原团队关联必须保留');
  assert.equal(unchanged.name, 'A+B 计划');
  assert.equal(unchanged.version, initiative.version);

  const allowed = await call(app, 'PATCH', `/api/initiatives/${initiative.id}`, 'uall', {
    version: unchanged.version,
    teamIds: ['ta'],
  });
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.deepEqual(okBody<InitiativeView>(allowed.body).teamIds, ['ta']);
});

test('更新归属：解除原项目也需要原项目团队写权限，拒绝后关联不变', async (t) => {
  const { handle, app, service, projects } = setup(t);
  const projectA = projects.createProject({ name: 'PA', slug: 'pa', teamIds: ['ta'] }, admin);
  const projectB = projects.createProject({ name: 'PB', slug: 'pb', teamIds: ['tb'] }, admin);
  const initiative = service.createInitiative(
    { name: 'A+B 项目计划', visibility: 'teams', teamIds: ['ta', 'tb'], projectIds: [projectA.id, projectB.id] },
    admin,
  );

  const denied = await call(app, 'PATCH', `/api/initiatives/${initiative.id}`, 'um', {
    version: initiative.version,
    projectIds: [projectA.id],
  });
  assert.equal(denied.statusCode, 403, denied.body);
  const links = handle.sqlite
    .prepare('SELECT project_id AS projectId FROM initiative_projects WHERE initiative_id = ? ORDER BY project_id')
    .all(initiative.id) as Array<{ projectId: string }>;
  assert.deepEqual(
    links.map((row) => row.projectId),
    [projectA.id, projectB.id].sort(),
    '原项目关联必须保留',
  );
  assert.equal(service.getInitiative(initiative.id, admin).version, initiative.version);

  const allowed = await call(app, 'PATCH', `/api/initiatives/${initiative.id}`, 'uall', {
    version: initiative.version,
    projectIds: [projectA.id],
  });
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.deepEqual(
    okBody<InitiativeView>(allowed.body).projects.map((project) => project.id),
    [projectA.id],
  );
});

test('更新归属：解除原父级也需要原父级链写权限，拒绝后父子关系不变', async (t) => {
  const { handle, app, service } = setup(t);
  const parent = service.createInitiative(
    { name: 'B 团队父计划', visibility: 'teams', teamIds: ['tb'] },
    admin,
  );
  const child = service.createInitiative(
    { name: 'A 团队子计划', visibility: 'teams', teamIds: ['ta'], parentId: parent.id },
    admin,
  );

  const denied = await call(app, 'PATCH', `/api/initiatives/${child.id}`, 'um', {
    version: child.version,
    parentId: null,
  });
  assert.equal(denied.statusCode, 403, denied.body);
  const row = handle.sqlite.prepare('SELECT parent_id AS parentId, version FROM initiatives WHERE id = ?').get(child.id) as
    | { parentId: string | null; version: number }
    | undefined;
  assert.equal(row?.parentId, parent.id, '原父级必须保留');
  assert.equal(row?.version, child.version);

  const allowed = await call(app, 'PATCH', `/api/initiatives/${child.id}`, 'uall', {
    version: child.version,
    parentId: null,
  });
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.equal(okBody<InitiativeView>(allowed.body).parentId, null);
});
