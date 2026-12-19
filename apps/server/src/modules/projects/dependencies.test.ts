import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Mailer } from '../auth/mailer.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ProjectServiceError } from './errors.ts';
import {
  addProjectDependency,
  listProjectDependencies,
  removeProjectDependency,
} from './dependencies.ts';

function setup(): DbHandle {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  for (const [id, key] of [['ta', 'TA'], ['tb', 'TB'], ['tc', 'TC']]) {
    handle.sqlite.prepare('insert into teams (id, name, key) values (?, ?, ?)').run(id, key, key);
  }
  return handle;
}

function addProject(
  handle: DbHandle,
  id: string,
  name: string,
  teamId: string,
  state = 'planned',
): void {
  handle.sqlite
    .prepare(
      `insert into projects (id, name, slug, state, priority, health, team_id, target_at, version)
       values (?, ?, ?, ?, 'none', 'on_track', ?, '2026-07-01T00:00:00.000Z', 1)`,
    )
    .run(id, name, name.toLowerCase(), state, teamId);
  handle.sqlite
    .prepare('insert into project_teams (project_id, team_id, is_primary) values (?, ?, 1)')
    .run(id, teamId);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof ProjectServiceError ? error.code : undefined;
}

test('TAN-11016：双向方向一致、重复/自依赖/循环拒绝、删除两端同步', () => {
  const handle = setup();
  try {
    addProject(handle, 'a', 'Alpha', 'ta');
    addProject(handle, 'b', 'Beta', 'tb');
    addProject(handle, 'c', 'Gamma', 'ta');

    const edge = addProjectDependency(handle.sqlite, 'a', {
      relatedProjectId: 'b', direction: 'blocked_by',
    });
    assert.equal(edge.direction, 'blocked_by');
    assert.equal(edge.relatedProjectId, 'b');
    assert.equal(edge.name, 'Beta');
    assert.equal(edge.targetAt, '2026-07-01T00:00:00.000Z');
    assert.equal(edge.archived, false);

    const fromA = listProjectDependencies(handle.sqlite, 'a');
    const fromB = listProjectDependencies(handle.sqlite, 'b');
    assert.deepEqual(fromA.blockedBy.map((item) => item.relatedProjectId), ['b']);
    assert.deepEqual(fromB.blocks.map((item) => item.relatedProjectId), ['a']);
    assert.equal(fromB.blocks[0]?.direction, 'blocks');
    assert.equal(fromA.items[0]?.id, fromB.items[0]?.id, '两端应指向同一条关系');

    assert.throws(
      () => addProjectDependency(handle.sqlite, 'a', { relatedProjectId: 'b', direction: 'blocked_by' }),
      (error: unknown) => errorCode(error) === 'CONFLICT',
    );
    assert.throws(
      () => addProjectDependency(handle.sqlite, 'b', { relatedProjectId: 'a', direction: 'blocked_by' }),
      (error: unknown) => errorCode(error) === 'CONFLICT',
      '反向重复边也应拒绝',
    );
    assert.throws(
      () => addProjectDependency(handle.sqlite, 'a', { relatedProjectId: 'a', direction: 'blocks' }),
      (error: unknown) => errorCode(error) === 'VALIDATION',
    );

    const chainEdge = addProjectDependency(handle.sqlite, 'b', {
      relatedProjectId: 'c', direction: 'blocked_by',
    });
    let cycle: unknown;
    assert.throws(
      () => addProjectDependency(handle.sqlite, 'c', { relatedProjectId: 'a', direction: 'blocked_by' }),
      (error: unknown) => {
        cycle = error;
        return errorCode(error) === 'VALIDATION';
      },
    );
    assert.ok(cycle instanceof ProjectServiceError);
    // 返回已存在路径 a→b→c，新边 c→a 将其闭合为环。
    assert.deepEqual((cycle.details as { path: string[] }).path, ['a', 'b', 'c']);

    // 从任一端删除后，两端列表同时更新（另一条链路不受影响）。
    removeProjectDependency(handle.sqlite, 'b', edge.id);
    assert.equal(listProjectDependencies(handle.sqlite, 'a').items.length, 0);
    assert.deepEqual(
      listProjectDependencies(handle.sqlite, 'b').items.map((item) => item.id),
      [chainEdge.id],
    );
    assert.throws(
      () => removeProjectDependency(handle.sqlite, 'a', edge.id),
      (error: unknown) => errorCode(error) === 'NOT_FOUND',
    );

    // 硬删除项目后，外键级联清理另一端的关系。
    handle.sqlite.prepare('delete from projects where id = ?').run('c');
    assert.equal(listProjectDependencies(handle.sqlite, 'b').items.length, 0);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11016：循环检测使用完整图，错误详情不泄漏不可见中间项目', () => {
  const handle = setup();
  try {
    addProject(handle, 'visible-a', 'Visible A', 'ta');
    addProject(handle, 'hidden', 'Hidden', 'tb');
    addProject(handle, 'visible-c', 'Visible C', 'tc');
    const insert = handle.sqlite.prepare(
      'insert into project_dependencies (id, project_id, depends_on_project_id, created_by_id) values (?, ?, ?, null)',
    );
    // 完整图：visible-a → hidden → visible-c；viewer 仅可见 visible-a 与 visible-c。
    insert.run('edge-a-hidden', 'visible-a', 'hidden');
    insert.run('edge-hidden-c', 'hidden', 'visible-c');

    const viewer = { actorId: 'viewer', teamIds: ['ta', 'tc'], admin: false };
    let cycle: unknown;
    assert.throws(
      () => addProjectDependency(
        handle.sqlite,
        'visible-c',
        { relatedProjectId: 'visible-a', direction: 'blocked_by' },
        viewer,
      ),
      (error: unknown) => {
        cycle = error;
        return errorCode(error) === 'VALIDATION';
      },
      '经不可见项目的间接循环也必须被拒绝',
    );
    assert.ok(cycle instanceof ProjectServiceError);
    const details = cycle.details as { path: string[]; relatedProjectId: string };
    assert.deepEqual(details.path, ['visible-a', 'visible-c']);
    assert.ok(!details.path.includes('hidden'), '错误详情不得泄漏不可见项目 ID');
    assert.equal(details.relatedProjectId, 'visible-a');
    assert.equal(
      (handle.sqlite.prepare('select count(*) as n from project_dependencies').get() as { n: number }).n,
      2,
      '被拒绝的依赖不应写入',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11016：时间线记录依赖变更，归档项目仍展示状态与日期', () => {
  const handle = setup();
  try {
    addProject(handle, 'a', 'Alpha', 'ta');
    addProject(handle, 'b', 'Beta', 'tb', 'completed');
    const edge = addProjectDependency(handle.sqlite, 'a', {
      relatedProjectId: 'b', direction: 'blocked_by',
    });
    assert.equal(listProjectDependencies(handle.sqlite, 'a').blockedBy[0]?.archived, true);
    const events = handle.sqlite
      .prepare('select kind, body from project_updates where project_id = ? order by created_at')
      .all('a') as Array<{ kind: string; body: string }>;
    assert.equal(events.length, 1);
    assert.equal(events[0]?.kind, 'dependency_added');
    assert.match(events[0]?.body ?? '', /Beta/);

    removeProjectDependency(handle.sqlite, 'a', edge.id);
    const after = handle.sqlite
      .prepare('select kind from project_updates where project_id = ? order by created_at')
      .all('a') as Array<{ kind: string }>;
    assert.deepEqual(after.map((item) => item.kind).sort(), ['dependency_added', 'dependency_removed']);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11016 HTTP：越权不可读项目信息，重复/自依赖返回明确错误', async (t) => {
  const { buildApp } = await import('../../app.ts');
  const dir = mkdtempSync(join(tmpdir(), 'daex-proj-deps-'));
  const dbPath = join(dir, 'acl.db');
  const secret = 'project-deps-real-auth-secret-0123456789';
  const verificationTokens: string[] = [];
  const mailer: Mailer = {
    async sendPasswordReset() {},
    async sendEmailVerification(mail) { verificationTokens.push(mail.token); },
  };

  let handle = openDatabase(dbPath);
  migrateDatabase(handle);
  for (const [id, key] of [['ta', 'TA'], ['tb', 'TB'], ['tc', 'TC']]) {
    handle.sqlite.prepare('insert into teams (id, name, key) values (?, ?, ?)').run(id, key, key);
  }
  addProject(handle, 'alpha', 'Alpha', 'ta');
  addProject(handle, 'beta', 'Beta', 'tb');
  addProject(handle, 'gamma', 'Gamma', 'tc');
  closeDatabase(handle);

  const app = buildApp({
    env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath, DAEX_AUTH_SECRET: secret },
    auth: {
      secret,
      mailer,
      rateLimits: {
        register: { limit: 100, windowMs: 60_000 },
        'verify-email': { limit: 100, windowMs: 60_000 },
        login: { limit: 100, windowMs: 60_000 },
      },
    },
  });
  t.after(async () => { await app.close(); });

  const authHeaders = { 'x-daex-token': 'dev-token', 'content-type': 'application/json' };
  const register = async (email: string, name: string): Promise<{ id: string; token: string }> => {
    const registered = await app.inject({
      method: 'POST', url: '/api/auth/register', headers: authHeaders,
      payload: { email, name, password: 'Passw0rd!' },
    });
    assert.equal(registered.statusCode, 201, registered.body);
    const token = verificationTokens.at(-1);
    assert.ok(token);
    await app.inject({ method: 'POST', url: '/api/auth/email/verify', headers: authHeaders, payload: { email, code: token } });
    const login = await app.inject({
      method: 'POST', url: '/api/auth/login', headers: authHeaders,
      payload: { email, password: 'Passw0rd!' },
    });
    assert.equal(login.statusCode, 200, login.body);
    const body = login.json() as { user: { id: string }; tokens: { accessToken: string } };
    return { id: body.user.id, token: body.tokens.accessToken };
  };
  const userA = await register('deps-a@example.com', 'A');
  const userB = await register('deps-b@example.com', 'B');
  const userC = await register('deps-c@example.com', 'C');
  handle = openDatabase(dbPath);
  const membership = handle.sqlite.prepare(
    'insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)',
  );
  const at = new Date().toISOString();
  membership.run('ta', userA.id, 'admin', at, at);
  membership.run('tb', userB.id, 'admin', at, at);
  membership.run('tc', userC.id, 'viewer', at, at);
  // 跨团队依赖需要操作者同时可见两端项目；A/B 互为两个团队的成员。
  membership.run('tb', userA.id, 'admin', at, at);
  membership.run('ta', userB.id, 'admin', at, at);
  closeDatabase(handle);

  const as = (user: { token: string }, team?: string): Record<string, string> => ({
    authorization: `Bearer ${user.token}`,
    ...(team ? { 'x-daex-team': team } : {}),
  });
  const asWrite = (user: { token: string }, team?: string): Record<string, string> => ({
    ...as(user, team), 'x-daex-token': 'dev-token',
  });

  const denied = await app.inject({
    method: 'GET', url: '/api/projects/alpha/dependencies', headers: as(userC, 'tc'),
  });
  assert.equal(denied.statusCode, 404, denied.body);
  assert.ok(!denied.body.includes('Alpha'), '越权响应不得泄漏项目名称');

  const created = await app.inject({
    method: 'POST', url: '/api/projects/alpha/dependencies', headers: asWrite(userA, 'ta'),
    payload: { relatedProjectId: 'beta', direction: 'blocked_by' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const relation = created.json() as { id: string; relatedProjectId: string; direction: string };
  assert.equal(relation.relatedProjectId, 'beta');
  assert.equal(relation.direction, 'blocked_by');

  const fromA = await app.inject({
    method: 'GET', url: '/api/projects/alpha/dependencies', headers: as(userA, 'ta'),
  });
  assert.equal(fromA.statusCode, 200, fromA.body);
  const bodyA = fromA.json() as { blockedBy: Array<{ name: string }>; blocks: unknown[] };
  assert.equal(bodyA.blockedBy[0]?.name, 'Beta');
  assert.equal(bodyA.blocks.length, 0);

  const fromB = await app.inject({
    method: 'GET', url: '/api/projects/beta/dependencies', headers: as(userB, 'tb'),
  });
  assert.equal(fromB.statusCode, 200, fromB.body);
  const bodyB = fromB.json() as { blocks: Array<{ name: string; relatedProjectId: string }> };
  assert.equal(bodyB.blocks[0]?.name, 'Alpha');
  assert.equal(bodyB.blocks[0]?.relatedProjectId, 'alpha');

  const hidden = await app.inject({
    method: 'GET', url: '/api/projects/alpha/dependencies', headers: as(userC, 'tc'),
  });
  assert.equal(hidden.statusCode, 404);

  const duplicate = await app.inject({
    method: 'POST', url: '/api/projects/alpha/dependencies', headers: asWrite(userA, 'ta'),
    payload: { relatedProjectId: 'beta', direction: 'blocked_by' },
  });
  assert.equal(duplicate.statusCode, 409, duplicate.body);
  assert.match(duplicate.json().error.message, /已存在/);

  const self = await app.inject({
    method: 'POST', url: '/api/projects/alpha/dependencies', headers: asWrite(userA, 'ta'),
    payload: { relatedProjectId: 'alpha', direction: 'blocks' },
  });
  assert.equal(self.statusCode, 400, self.body);
  assert.match(self.json().error.message, /自身/);

  const cross = await app.inject({
    method: 'POST', url: '/api/projects/alpha/dependencies', headers: asWrite(userA, 'ta'),
    payload: { relatedProjectId: 'gamma', direction: 'blocked_by' },
  });
  assert.equal(cross.statusCode, 404, cross.body);
  assert.ok(!cross.body.includes('Gamma'), '无权项目不得出现在错误信息中');

  const search = await app.inject({
    method: 'GET', url: '/api/projects?q=alph', headers: as(userA, 'ta'),
  });
  assert.equal(search.statusCode, 200, search.body);
  assert.deepEqual((search.json() as Array<{ id: string }>).map((item) => item.id), ['alpha']);
  const searchHidden = await app.inject({
    method: 'GET', url: '/api/projects?q=gam', headers: as(userA, 'ta'),
  });
  assert.deepEqual(searchHidden.json(), []);

  const removed = await app.inject({
    method: 'DELETE', url: `/api/projects/beta/dependencies/${relation.id}`, headers: asWrite(userB, 'tb'),
  });
  assert.equal(removed.statusCode, 204, removed.body);
  const afterA = await app.inject({
    method: 'GET', url: '/api/projects/alpha/dependencies', headers: as(userA, 'ta'),
  });
  assert.deepEqual((afterA.json() as { items: unknown[] }).items, []);
  const timeline = await app.inject({
    method: 'GET', url: '/api/projects/alpha/updates', headers: as(userA, 'ta'),
  });
  const events = (timeline.json() as { items: Array<{ kind: string }> }).items;
  assert.ok(events.some((item) => item.kind === 'dependency_added'));
  assert.ok(events.some((item) => item.kind === 'dependency_removed'));
});
