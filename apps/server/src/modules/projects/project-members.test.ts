import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { Mailer } from '../auth/mailer.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ProjectMemberService, ProjectMemberError } from './members.ts';
import { ProjectService } from './service.ts';

const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../../drizzle');

function setup(): { handle: DbHandle; service: ProjectService; members: ProjectMemberService } {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  for (const [id, key] of [['ta', 'TA'], ['tb', 'TB'], ['tc', 'TC']]) {
    handle.sqlite.prepare('insert into teams (id, name, key) values (?, ?, ?)').run(id, key, key);
  }
  for (const id of ['u-a', 'u-b', 'u-c']) {
    handle.sqlite
      .prepare('insert into users (id, email, name, password_hash, created_at, updated_at) values (?, ?, ?, ?, ?, ?)')
      .run(id, `${id}@example.com`, id, 'hash', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  }
  handle.sqlite
    .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
    .run('ta', 'u-a', 'admin', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  handle.sqlite
    .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
    .run('tb', 'u-b', 'viewer', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  return {
    handle,
    service: new ProjectService(handle),
    members: new ProjectMemberService(handle),
  };
}

test('TAN-11014：创建即保存成员与负责人，读取不是团队全员，替换/移除保持一致', () => {
  const { handle, service, members } = setup();
  try {
    const project = service.createProject({
      name: 'Members', slug: 'members', teamId: 'ta', teamIds: ['ta', 'tb'],
      leadId: 'u-a', memberIds: ['u-b'],
    });
    assert.equal(project.version, 1, '创建成员不应额外递增版本');
    assert.deepEqual(project.memberIds, ['u-a', 'u-b']);

    const view = members.list(project.id);
    assert.equal(view.leadId, 'u-a');
    assert.deepEqual(view.items.map((item) => item.userId), ['u-a', 'u-b']);
    assert.deepEqual(view.candidates.map((item) => item.userId), ['u-a', 'u-b']);
    assert.equal(view.items.find((item) => item.userId === 'u-a')?.isLead, true);
    assert.equal(view.agents.length, 0, 'Agent 成员池与人类成员分开');

    const replaced = members.replace(project.id, { memberIds: ['u-b'], leadId: 'u-b' });
    assert.deepEqual(replaced.items.map((item) => item.userId), ['u-b']);
    assert.equal(replaced.leadId, 'u-b');
    assert.equal(members.list(project.id).items.length, 1);

    const added = members.add(project.id, 'u-a');
    assert.equal(added.items.length, 2, '新增成员幂等');
    const removed = members.remove(project.id, 'u-b');
    assert.equal(removed.leadId, null, '移除负责人后不留悬挂引用');
    assert.deepEqual(removed.items.map((item) => item.userId), ['u-a']);

    assert.throws(
      () => members.add(project.id, 'u-c'),
      (error: unknown) => error instanceof ProjectMemberError
        && error.code === 'VALIDATION'
        && /项目参与团队/.test(error.message),
      '非参与团队成员必须被拒绝',
    );
    assert.throws(
      () => service.updateProject(project.id, { version: service.getProject(project.id).version, leadId: 'u-c' }),
      /项目参与团队/,
      '主服务改负责人复用同一候选校验',
    );
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11014 返工：同时换团队与负责人按新归属校验，非法负责人整次回滚', () => {
  const { handle, service, members } = setup();
  try {
    handle.sqlite
      .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
      .run('tc', 'u-c', 'member', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    const project = service.createProject({
      name: 'Switch', slug: 'switch', teamId: 'ta', leadId: 'u-a', memberIds: ['u-a'],
    });

    // 新加入团队的成员可以立刻成为负责人，不再被旧团队归属拒绝。
    const updated = service.updateProject(project.id, {
      version: project.version, teamIds: ['ta', 'tb'], teamId: 'ta', leadId: 'u-b',
    });
    assert.deepEqual([...updated.teamIds].sort(), ['ta', 'tb']);
    assert.equal(updated.leadId, 'u-b');
    assert.equal(members.list(project.id).items.find((item) => item.userId === 'u-b')?.isLead, true);

    const before = service.getProject(project.id);
    // 负责人随团队移除变得不合格：整次更新（含改名）回滚。
    assert.throws(
      () => service.updateProject(project.id, {
        version: before.version, name: 'ShouldNotPersist', teamIds: ['ta'], teamId: 'ta', leadId: 'u-b',
      }),
      /项目参与团队/,
    );
    const after = service.getProject(project.id);
    assert.equal(after.name, before.name, '非法负责人时名称不应写入');
    assert.equal(after.version, before.version, '非法负责人时版本不应递增');
    assert.deepEqual([...after.teamIds].sort(), [...before.teamIds].sort(), '团队归属不应部分写入');
    assert.equal(after.leadId, before.leadId, '负责人不应部分写入');
    assert.deepEqual(after.memberIds, before.memberIds, '成员表不应部分写入');

    // 属于第三个团队的负责人同样被拒绝，且已保存数据仍一致。
    assert.throws(
      () => service.updateProject(project.id, {
        version: before.version, leadId: 'u-c',
      }),
      /项目参与团队/,
    );
    assert.deepEqual(service.getProject(project.id), after);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11014：团队归属变更与离队会撤销项目成员身份和负责人', () => {
  const { handle, service, members } = setup();
  try {
    const project = service.createProject({
      name: 'Leave', slug: 'leave', teamId: 'ta', teamIds: ['ta', 'tb'],
      leadId: 'u-b', memberIds: ['u-a', 'u-b'],
    });
    const updated = service.updateProject(project.id, {
      version: project.version, teamIds: ['ta'], teamId: 'ta', detachRemovedTeamIssues: true,
    });
    assert.equal(updated.version, project.version + 1);
    assert.deepEqual(members.list(project.id).items.map((item) => item.userId), ['u-a']);
    assert.equal(members.list(project.id).leadId, null, '离队负责人自动清空');

    const again = service.createProject({
      name: 'Leave2', slug: 'leave2', teamId: 'ta', teamIds: ['ta', 'tb'],
      leadId: 'u-b', memberIds: ['u-b'],
    });
    handle.sqlite
      .prepare('delete from memberships where team_id = ? and user_id = ?')
      .run('tb', 'u-b');
    const afterLeave = members.list(again.id);
    assert.deepEqual(afterLeave.items, [], '离队触发器清理项目成员');
    assert.equal(afterLeave.leadId, null);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11014 返工：离队触发器只影响退出团队确实关联的项目', () => {
  const { handle, service, members } = setup();
  const at = '2026-01-01T00:00:00.000Z';
  const join = (teamId: string, userId: string): void => {
    handle.sqlite
      .prepare('insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)')
      .run(teamId, userId, 'member', at, at);
  };
  const leave = (teamId: string, userId: string): void => {
    handle.sqlite.prepare('delete from memberships where team_id = ? and user_id = ?').run(teamId, userId);
  };
  const legacyState = (): { lead: string | null; memberIds: string[] } => ({
    lead: (handle.sqlite.prepare('select lead_id as lead from projects where id = ?').get('legacy') as { lead: string | null }).lead,
    memberIds: (handle.sqlite.prepare('select user_id as userId from project_members where project_id = ?').all('legacy') as Array<{ userId: string }>)
      .map((row) => row.userId),
  });
  try {
    // 旧工作区项目：只有 projects.team_id，没有 project_teams 记录。
    handle.sqlite
      .prepare("insert into projects (id, name, slug, state, team_id, version) values ('legacy', 'Legacy', 'legacy', 'planned', 'ta', 1)")
      .run();
    handle.sqlite
      .prepare('insert into project_members (project_id, user_id, created_at) values (?, ?, ?)')
      .run('legacy', 'u-a', at);
    handle.sqlite.prepare("update projects set lead_id = 'u-a' where id = 'legacy'").run();

    const modern = service.createProject({
      name: 'Modern', slug: 'modern', teamId: 'ta', leadId: 'u-a', memberIds: ['u-a'],
    });

    // 退出与项目无关的团队：旧工作区项目与新归属项目都不应被清掉。
    join('tc', 'u-a');
    leave('tc', 'u-a');
    assert.deepEqual(legacyState(), { lead: 'u-a', memberIds: ['u-a'] });
    assert.equal(members.list(modern.id).leadId, 'u-a');
    assert.deepEqual(members.list(modern.id).items.map((item) => item.userId), ['u-a']);

    // 多参与团队：退出 ta 后仍在 tb，项目负责人和成员保留。
    join('tb', 'u-a');
    service.updateProject(modern.id, {
      version: service.getProject(modern.id).version, teamIds: ['ta', 'tb'], teamId: 'ta',
    });
    leave('ta', 'u-a');
    assert.equal(members.list(modern.id).leadId, 'u-a', '仍有其他参与团队时不清空负责人');
    assert.deepEqual(members.list(modern.id).items.map((item) => item.userId), ['u-a']);
    // 旧工作区项目只关联 ta，退出 ta 后应正常清理。
    assert.deepEqual(legacyState(), { lead: null, memberIds: [] }, '旧工作区项目按 team_id 关联退出团队');

    // 退出最后一个参与团队：新归属项目此时才清理。
    leave('tb', 'u-a');
    assert.equal(members.list(modern.id).leadId, null);
    assert.deepEqual(members.list(modern.id).items, []);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11014：旧库升级回填负责人为项目成员，重复迁移幂等', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-proj-members-'));
  const previousDir = join(dir, 'previous-migrations');
  mkdirSync(previousDir);
  for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql') && name < '0033')) {
    copyFileSync(join(MIGRATIONS_DIR, file), join(previousDir, file));
  }
  const dbPath = join(dir, 'legacy.db');
  let handle = openDatabase(dbPath);
  try {
    migrateDatabase(handle, previousDir);
    handle.sqlite.prepare("insert into teams (id, name, key) values ('ta','A','TA')").run();
    handle.sqlite
      .prepare('insert into users (id, email, name, password_hash, created_at, updated_at) values (?, ?, ?, ?, ?, ?)')
      .run('u-old', 'old@example.com', 'Old', 'hash', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    handle.sqlite
      .prepare("insert into projects (id,name,slug,state,team_id,lead_id,version) values ('legacy','Legacy','legacy','planned','ta','u-old',1)")
      .run();
  } finally {
    closeDatabase(handle);
  }

  handle = openDatabase(dbPath);
  try {
    assert.ok(migrateDatabase(handle).includes('0033_project_members.sql'));
    assert.deepEqual(
      (handle.sqlite.prepare('select user_id as userId from project_members where project_id = ?').all('legacy') as Array<{ userId: string }>)
        .map((row) => row.userId),
      ['u-old'],
    );
    assert.deepEqual(migrateDatabase(handle), []);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11014：HTTP 真实登录读写成员，权限与错误候选有明确反馈', async (t) => {
  const { buildApp: createApp } = await import('../../app.ts');
  const dir = mkdtempSync(join(tmpdir(), 'daex-proj-members-auth-'));
  const dbPath = join(dir, 'acl.db');
  const secret = 'project-members-real-auth-secret-0123456789';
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
  handle.sqlite
    .prepare("insert into projects (id,name,slug,state,team_id,version) values ('shared','Shared','shared','planned','ta',1)")
    .run();
  handle.sqlite.prepare('insert into project_teams (project_id, team_id, is_primary) values (?, ?, 1)').run('shared', 'ta');
  handle.sqlite.prepare('insert into project_teams (project_id, team_id, is_primary) values (?, ?, 0)').run('shared', 'tb');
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

  const baseHeaders = { 'x-daex-token': 'dev-token', 'content-type': 'application/json' };
  const register = async (email: string, name: string): Promise<{ id: string; token: string }> => {
    const registered = await app.inject({ method: 'POST', url: '/api/auth/register', headers: baseHeaders, payload: { email, name, password: 'Passw0rd!' } });
    assert.equal(registered.statusCode, 201, registered.body);
    const verified = await app.inject({ method: 'POST', url: '/api/auth/email/verify', headers: baseHeaders, payload: { email, code: verificationTokens.at(-1) } });
    assert.equal(verified.statusCode, 200, verified.body);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: baseHeaders, payload: { email, password: 'Passw0rd!' } });
    assert.equal(login.statusCode, 200, login.body);
    const body = login.json() as { user: { id: string }; tokens: { accessToken: string } };
    return { id: body.user.id, token: body.tokens.accessToken };
  };
  const userA = await register('members-a@example.com', 'A');
  const userB = await register('members-b@example.com', 'B');
  const userC = await register('members-c@example.com', 'C');
  handle = openDatabase(dbPath);
  const membership = handle.sqlite.prepare(
    'insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, ?, ?, ?)',
  );
  const at = new Date().toISOString();
  membership.run('ta', userA.id, 'admin', at, at);
  membership.run('tb', userB.id, 'viewer', at, at);
  membership.run('tc', userC.id, 'admin', at, at);
  closeDatabase(handle);

  const as = (user: { token: string }, team?: string, write = false): Record<string, string> => ({
    authorization: `Bearer ${user.token}`,
    ...(team ? { 'x-daex-team': team } : {}),
    ...(write ? { 'x-daex-token': 'dev-token' } : {}),
  });

  const initial = await app.inject({ method: 'GET', url: '/api/projects/shared/members', headers: as(userA, 'ta') });
  assert.equal(initial.statusCode, 200, initial.body);
  const initialBody = initial.json() as { items: unknown[]; candidates: Array<{ userId: string }> };
  assert.deepEqual(initialBody.items, [], '未保存时不是团队全员');
  assert.deepEqual(initialBody.candidates.map((item) => item.userId).sort(), [userA.id, userB.id].sort());

  const saved = await app.inject({
    method: 'PUT', url: '/api/projects/shared/members', headers: as(userA, 'ta', true),
    payload: { memberIds: [userA.id, userB.id], leadId: userA.id },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual((saved.json() as { items: Array<{ userId: string }> }).items.map((item) => item.userId).sort(), [userA.id, userB.id].sort());
  const refreshed = await app.inject({ method: 'GET', url: '/api/projects/shared/members', headers: as(userA, 'ta') });
  assert.equal((refreshed.json() as { leadId: string }).leadId, userA.id, '刷新后负责人回读一致');

  const forbidden = await app.inject({
    method: 'PUT', url: '/api/projects/shared/members', headers: as(userB, 'tb', true),
    payload: { memberIds: [userB.id], leadId: userB.id },
  });
  assert.equal(forbidden.statusCode, 403, forbidden.body);
  const wrongTeam = await app.inject({
    method: 'PUT', url: '/api/projects/shared/members', headers: as(userA, 'ta', true),
    payload: { memberIds: [userC.id], leadId: userC.id },
  });
  assert.equal(wrongTeam.statusCode, 400, wrongTeam.body);
  assert.match(wrongTeam.json().error.message, /项目参与团队/);

  const leadChanged = await app.inject({
    method: 'PATCH', url: '/api/projects/shared/lead', headers: as(userA, 'ta', true),
    payload: { leadId: userB.id },
  });
  assert.equal(leadChanged.statusCode, 200, leadChanged.body);
  assert.equal((leadChanged.json() as { leadId: string }).leadId, userB.id);

  const removed = await app.inject({
    method: 'DELETE', url: `/api/projects/shared/members/${userB.id}`, headers: as(userA, 'ta', true),
  });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal((removed.json() as { leadId: string | null }).leadId, null, '移除负责人后无负责人');

  handle = openDatabase(dbPath);
  handle.sqlite.prepare('delete from memberships where team_id = ? and user_id = ?').run('tb', userB.id);
  closeDatabase(handle);
  const afterLeave = await app.inject({ method: 'GET', url: '/api/projects/shared/members', headers: as(userA, 'ta') });
  assert.equal(afterLeave.statusCode, 200, afterLeave.body);
  const afterLeaveBody = afterLeave.json() as { items: Array<{ userId: string }>; leadId: string | null; candidates: Array<{ userId: string }> };
  assert.deepEqual(afterLeaveBody.items.map((item) => item.userId), [userA.id]);
  assert.equal(afterLeaveBody.leadId, null);
  assert.ok(!afterLeaveBody.candidates.some((item) => item.userId === userB.id), '离队用户不再是候选');
});
