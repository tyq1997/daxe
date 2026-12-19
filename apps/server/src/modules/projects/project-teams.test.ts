import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { Mailer } from '../auth/mailer.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ProjectService } from './service.ts';
import { projectPrimaryTeamId, projectTeamIds } from './teams.ts';

const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../../drizzle');

function setup(): { handle: DbHandle; service: ProjectService } {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  for (const [id, key] of [['ta', 'TA'], ['tb', 'TB'], ['tc', 'TC']]) {
    handle.sqlite.prepare('insert into teams (id, name, key) values (?, ?, ?)').run(id, key, key);
  }
  return { handle, service: new ProjectService(handle) };
}

function addIssue(handle: DbHandle, id: string, projectId: string | null, teamId: string): void {
  handle.sqlite
    .prepare(
      `insert into issues (id, identifier, title, state, priority, creator_type, creator_id,
                           team_id, project_id, created_at, updated_at, version)
       values (?, ?, ?, 'todo', 'none', 'user', 'u1', ?, ?, '2026-01-01T00:00:00.000Z',
               '2026-01-01T00:00:00.000Z', 1)`,
    )
    .run(id, `${teamId.toUpperCase()}-${id}`, `issue ${id}`, teamId, projectId);
}

test('迁移共存：两个 0030 迁移均执行且重复运行无副作用', () => {
  const handle = openDatabase(':memory:');
  try {
    const applied = migrateDatabase(handle);
    assert.ok(applied.includes('0030_agent_seed_retire.sql'));
    assert.ok(applied.includes('0030_project_teams.sql'));
    assert.deepEqual(migrateDatabase(handle), []);
    assert.deepEqual(projectTeamIds(handle.sqlite, 'missing'), []);
  } finally {
    closeDatabase(handle);
  }
});

test('跨团队归属：同一 ID 属于两个团队，主团队唯一，第三团队不可见', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({
      name: 'Shared', slug: 'shared', teamId: 'ta', teamIds: ['ta', 'tb'],
    });
    assert.deepEqual(project.teamIds, ['ta', 'tb']);
    assert.equal(project.primaryTeamId, 'ta');
    assert.equal(project.teamId, 'ta');
    assert.equal(projectPrimaryTeamId(handle.sqlite, project.id), 'ta');

    assert.deepEqual(service.listProjects({ teamId: 'ta' }).map((p) => p.id), [project.id]);
    assert.deepEqual(service.listProjects({ teamId: 'tb' }).map((p) => p.id), [project.id]);
    assert.deepEqual(service.listProjects({ teamId: 'tc' }), []);
    assert.deepEqual(service.listProjects({ teamIds: ['ta', 'tb'] }).map((p) => p.id), [project.id]);
    // 工作区列表按项目行返回，不因多团队关联而重复。
    assert.equal(service.listProjects().filter((p) => p.id === project.id).length, 1);

    const switched = service.updateProject(project.id, {
      version: project.version, teamId: 'tb',
    });
    assert.equal(switched.primaryTeamId, 'tb');
    assert.deepEqual(switched.teamIds, ['ta', 'tb']);

    assert.throws(
      () => service.createProject({ name: 'Bad', slug: 'bad', teamIds: ['missing'] }),
      /团队不存在/,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('移除团队：只解除该团队事项与项目的关联，不删除事项', () => {
  const { handle, service } = setup();
  try {
    const project = service.createProject({
      name: ' detach', slug: 'detach', teamId: 'ta', teamIds: ['ta', 'tb'],
    });
    const milestone = service.createMilestone(project.id, { name: 'M1' });
    addIssue(handle, 'i-ta', project.id, 'ta');
    addIssue(handle, 'i-tb', project.id, 'tb');
    handle.sqlite
      .prepare('update issues set milestone_id = ? where id = ?')
      .run(milestone.id, 'i-ta');

    assert.throws(
      () => service.updateProject(project.id, {
        version: project.version, teamIds: ['tb'], teamId: 'tb',
      }),
      /显式确认解绑/,
    );
    const updated = service.updateProject(project.id, {
      version: project.version, teamIds: ['tb'], teamId: 'tb', detachRemovedTeamIssues: true,
    });
    assert.deepEqual(updated.teamIds, ['tb']);
    assert.equal(updated.primaryTeamId, 'tb');
    assert.equal(projectPrimaryTeamId(handle.sqlite, project.id), 'tb');

    const rows = handle.sqlite
      .prepare('select id, project_id as projectId, milestone_id as milestoneId from issues order by id')
      .all() as Array<{ id: string; projectId: string | null; milestoneId: string | null }>;
    assert.deepEqual(
      rows.map((row) => [row.id, row.projectId, row.milestoneId]),
      [['i-ta', null, null], ['i-tb', project.id, null]],
    );
    assert.equal(service.getProject(project.id).milestones.length, 1);
  } finally {
    closeDatabase(handle);
  }
});

test('旧库升级：迁移回填既有 projects.team_id，重复执行幂等', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-proj-teams-'));
  const previousDir = join(dir, 'previous-migrations');
  mkdirSync(previousDir);
  for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql') && name < '0030')) {
    copyFileSync(join(MIGRATIONS_DIR, file), join(previousDir, file));
  }
  const dbPath = join(dir, 'legacy.db');
  let handle = openDatabase(dbPath);
  try {
    migrateDatabase(handle, previousDir);
    handle.sqlite.prepare("insert into teams (id, name, key) values ('ta','A','TA')").run();
    handle.sqlite.prepare("insert into teams (id, name, key) values ('tb','B','TB')").run();
    handle.sqlite
      .prepare("insert into projects (id,name,slug,state,team_id,version) values ('legacy','Legacy','legacy','planned','ta',1)")
      .run();
  } finally {
    closeDatabase(handle);
  }

  handle = openDatabase(dbPath);
  try {
    assert.ok(migrateDatabase(handle).includes('0030_project_teams.sql'));
    assert.deepEqual(projectTeamIds(handle.sqlite, 'legacy'), ['ta']);
    assert.equal(projectPrimaryTeamId(handle.sqlite, 'legacy'), 'ta');
    assert.deepEqual(migrateDatabase(handle), []);
    assert.deepEqual(projectTeamIds(handle.sqlite, 'legacy'), ['ta']);
  } finally {
    closeDatabase(handle);
  }
});

test('HTTP 真实登录：A/B 共享项目可读，C 隔离；归属修改需权限与显式确认', async (t) => {
  const { buildApp: createApp } = await import('../../app.ts');
  const dir = mkdtempSync(join(tmpdir(), 'daex-proj-real-auth-'));
  const dbPath = join(dir, 'acl.db');
  const secret = 'project-teams-real-auth-secret-0123456789';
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
  for (const [id, teamId] of [['shared', 'ta'], ['only-c', 'tc']]) {
    handle.sqlite
      .prepare("insert into projects (id,name,slug,state,team_id,version) values (?,?,?,'planned',?,1)")
      .run(id, id, id, teamId);
  }
  handle.sqlite.prepare('insert into project_teams (project_id, team_id, is_primary) values (?, ?, 1)').run('shared', 'ta');
  handle.sqlite.prepare('insert into project_teams (project_id, team_id, is_primary) values (?, ?, 0)').run('shared', 'tb');
  addIssue(handle, 'i-ta', 'shared', 'ta');
  addIssue(handle, 'i-tb', 'shared', 'tb');
  closeDatabase(handle);

  const app = createApp({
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
    const registered = await app.inject({ method: 'POST', url: '/api/auth/register', headers: authHeaders, payload: { email, name, password: 'Passw0rd!' } });
    assert.equal(registered.statusCode, 201, registered.body);
    const code = verificationTokens.at(-1);
    assert.ok(code, '注册应发送邮箱验证码');
    const verified = await app.inject({ method: 'POST', url: '/api/auth/email/verify', headers: authHeaders, payload: { email, code } });
    assert.equal(verified.statusCode, 200, verified.body);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: authHeaders, payload: { email, password: 'Passw0rd!' } });
    assert.equal(login.statusCode, 200, login.body);
    const body = login.json() as { user: { id: string }; tokens: { accessToken: string } };
    return { id: body.user.id, token: body.tokens.accessToken };
  };
  const userA = await register('cross-a@example.com', 'A');
  const userB = await register('cross-b@example.com', 'B');
  const userC = await register('cross-c@example.com', 'C');
  handle = openDatabase(dbPath);
  const membership = handle.sqlite.prepare(
    'insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)',
  );
  const at = new Date().toISOString();
  membership.run('ta', userA.id, 'admin', at, at);
  membership.run('tb', userB.id, 'admin', at, at);
  membership.run('tc', userC.id, 'viewer', at, at);
  closeDatabase(handle);

  const as = (user: { token: string }, team?: string): Record<string, string> => ({
    authorization: `Bearer ${user.token}`,
    ...(team ? { 'x-daex-team': team } : {}),
  });
  // 写请求仍需本地静态 token；静态 token 只在写接口出现，避免把读请求误判为 admin。
  const asWrite = (user: { token: string }, team?: string): Record<string, string> => ({
    ...as(user, team),
    'x-daex-token': 'dev-token',
  });

  // 复现点 1：真实 JWT 用户在没访问过 MCP 时列表/详情仍然可用。
  const listA = await app.inject({ method: 'GET', url: '/api/projects', headers: as(userA, 'ta') });
  assert.equal(listA.statusCode, 200, listA.body);
  assert.deepEqual((listA.json() as Array<{ id: string }>).map((p) => p.id), ['shared']);
  const listB = await app.inject({ method: 'GET', url: '/api/projects', headers: as(userB, 'tb') });
  assert.equal(listB.statusCode, 200, listB.body);
  assert.deepEqual((listB.json() as Array<{ id: string }>).map((p) => p.id), ['shared']);
  const workspaceList = await app.inject({ method: 'GET', url: '/api/projects', headers: as(userB) });
  assert.equal(workspaceList.statusCode, 200, workspaceList.body);
  assert.deepEqual((workspaceList.json() as Array<{ id: string }>).map((p) => p.id), ['shared']);

  // 复现点 2：参与团队 B 不再被 projects.team_id 单团队 ACL 拦截。
  const detailB = await app.inject({ method: 'GET', url: '/api/projects/shared', headers: as(userB, 'tb') });
  assert.equal(detailB.statusCode, 200, detailB.body);
  assert.deepEqual((detailB.json() as { teamIds: string[] }).teamIds, ['ta', 'tb']);
  const detailNoTeam = await app.inject({ method: 'GET', url: '/api/projects/shared', headers: as(userB) });
  assert.equal(detailNoTeam.statusCode, 200, detailNoTeam.body);

  // 项目共享不等于事项共享：只返回当前成员团队的事项。
  const issuesB = await app.inject({ method: 'GET', url: '/api/projects/shared/issues', headers: as(userB, 'tb') });
  assert.equal(issuesB.statusCode, 200, issuesB.body);
  assert.deepEqual((issuesB.json() as Array<{ id: string }>).map((item) => item.id), ['i-tb']);
  const issuesA = await app.inject({ method: 'GET', url: '/api/projects/shared/issues', headers: as(userA, 'ta') });
  assert.deepEqual((issuesA.json() as Array<{ id: string }>).map((item) => item.id), ['i-ta']);
  const privateIssue = await app.inject({ method: 'GET', url: '/api/issues/i-ta', headers: as(userB, 'tb') });
  assert.equal(privateIssue.statusCode, 404, '另一团队私有事项不得读取');

  // 第三团队：列表、详情、项目子资源与事项全部隔离。
  const listC = await app.inject({ method: 'GET', url: '/api/projects', headers: as(userC, 'tc') });
  assert.equal(listC.statusCode, 200, listC.body);
  assert.deepEqual((listC.json() as Array<{ id: string }>).map((p) => p.id), ['only-c']);
  const detailC = await app.inject({ method: 'GET', url: '/api/projects/shared', headers: as(userC, 'tc') });
  assert.equal(detailC.statusCode, 404, detailC.body);
  const updatesC = await app.inject({ method: 'GET', url: '/api/projects/shared/updates', headers: as(userC, 'tc') });
  assert.equal(updatesC.statusCode, 404, updatesC.body);
  const crossList = await app.inject({ method: 'GET', url: '/api/projects?teamId=tb', headers: as(userA, 'ta') });
  assert.equal(crossList.statusCode, 404);

  // 桌面安装模式的静态 token 兼容行为不变。
  const desktop = await app.inject({ method: 'GET', url: '/api/projects/shared', headers: { 'x-daex-token': 'dev-token' } });
  assert.equal(desktop.statusCode, 200, desktop.body);

  // 归属变更要求用户对变更前后涉及的所有团队都有成员关系。
  handle = openDatabase(dbPath);
  handle.sqlite.prepare(
    'insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)',
  ).run('tb', userA.id, 'admin', new Date().toISOString(), new Date().toISOString());
  handle.sqlite.prepare(
    'insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)',
  ).run('tc', userA.id, 'viewer', new Date().toISOString(), new Date().toISOString());
  closeDatabase(handle);

  const deniedCreate = await app.inject({
    method: 'POST', url: '/api/projects', headers: asWrite(userA, 'ta'),
    payload: { name: 'Blocked', slug: 'blocked', teamIds: ['ta', 'tc'] },
  });
  assert.equal(deniedCreate.statusCode, 403, deniedCreate.body);
  const deniedAttach = await app.inject({
    method: 'PATCH', url: '/api/projects/shared', headers: asWrite(userA, 'ta'),
    payload: { version: 1, teamIds: ['ta', 'tb', 'tc'] },
  });
  assert.equal(deniedAttach.statusCode, 403, deniedAttach.body);

  // 无权用户不能改归属；主团队必须属于项目。
  const deniedPatch = await app.inject({
    method: 'PATCH', url: '/api/projects/shared', headers: asWrite(userC, 'tc'),
    payload: { version: 1, teamIds: ['tc'] },
  });
  assert.equal(deniedPatch.statusCode, 404, deniedPatch.body);
  const badPrimary = await app.inject({
    method: 'PATCH', url: '/api/projects/shared', headers: asWrite(userA, 'ta'),
    payload: { version: 1, teamId: 'tc', teamIds: ['ta', 'tb'] },
  });
  assert.equal(badPrimary.statusCode, 400, badPrimary.body);

  // 移除仍有事项的团队：默认拒绝并提示，显式确认才解绑；刷新后关联一致。
  const refused = await app.inject({
    method: 'PATCH', url: '/api/projects/shared', headers: asWrite(userA, 'ta'),
    payload: { version: 1, teamIds: ['tb'], teamId: 'tb' },
  });
  assert.equal(refused.statusCode, 400, refused.body);
  assert.equal((refused.json() as { error: { details: { issueCount: number } } }).error.details.issueCount, 1);
  const confirmed = await app.inject({
    method: 'PATCH', url: '/api/projects/shared', headers: asWrite(userA, 'ta'),
    payload: { version: 1, teamIds: ['tb'], teamId: 'tb', detachRemovedTeamIssues: true },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.deepEqual((confirmed.json() as { teamIds: string[] }).teamIds, ['tb']);
  const reread = await app.inject({ method: 'GET', url: '/api/projects/shared', headers: as(userB, 'tb') });
  assert.equal(reread.statusCode, 200, reread.body);
  assert.deepEqual((reread.json() as { teamIds: string[] }).teamIds, ['tb']);
  const issuesAfter = await app.inject({ method: 'GET', url: '/api/projects/shared/issues', headers: as(userA, 'ta') });
  assert.equal(issuesAfter.statusCode, 404, '已移除的团队不能再以该团队身份访问项目子资源');
  assert.equal((await app.inject({ method: 'GET', url: '/api/issues/i-ta', headers: as(userA, 'ta') })).statusCode, 200);
});
