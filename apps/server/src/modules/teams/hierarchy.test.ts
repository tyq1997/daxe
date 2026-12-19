import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { LabelService } from '../labels/service.ts';
import { CycleService } from '../cycles/service.ts';
import { WorkflowStateService } from '../workflow-states/service.ts';
import { signToken } from '../auth/tokens.ts';

const AUTH = 'teams-hierarchy-token';
const SECRET = 'teams-hierarchy-secret-0123456789-ab';

interface Setup {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  token: (userId: string) => string;
}

function setup(t: TestContext): Setup {
  const dir = mkdtempSync(join(tmpdir(), 'daex-hierarchy-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite
    .prepare(
      `INSERT INTO teams (id, name, key, timezone, cycle_length_days) VALUES
         ('team-root','Root','ROOT','Asia/Shanghai',7),
         ('team-child','Child','CHILD','Asia/Shanghai',14),
         ('team-grand','Grand','GRAND','Asia/Shanghai',14),
         ('team-other','Other','OTHER','Asia/Shanghai',14)`,
    )
    .run();
  const users = [
    ['u-owner', 'owner@example.com'],
    ['u-member', 'member@example.com'],
    ['u-other', 'other@example.com'],
  ] as const;
  for (const [id, email] of users) {
    handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, 'x', ?, ?)`,
      )
      .run(id, email, id, now, now);
  }
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES
         ('team-root','u-owner','owner',?,?),
         ('team-child','u-owner','owner',?,?),
         ('team-grand','u-owner','owner',?,?),
         ('team-child','u-member','member',?,?),
         ('team-other','u-other','owner',?,?)`,
    )
    .run(now, now, now, now, now, now, now, now, now, now);

  const token = (userId: string): string => {
    const sessionId = `sess-${userId}-${randomUUID()}`;
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, userId, `hash-${sessionId}`, now, now, '2030-01-01T00:00:00.000Z');
    return signToken({ userId, sessionId, type: 'access', ttlSeconds: 3600 }, SECRET);
  };

  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_AUTH_SECRET: SECRET,
    },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  return { app, handle, token };
}

const as = (token: string, teamId?: string) => ({
  'x-daex-token': AUTH,
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  ...(teamId ? { 'x-daex-team': teamId } : {}),
});

/** 无 body 的请求：带 content-type: application/json 会被 Fastify 判为非法空 JSON。 */
const asNoBody = (token: string, teamId?: string) => ({
  'x-daex-token': AUTH,
  authorization: `Bearer ${token}`,
  ...(teamId ? { 'x-daex-team': teamId } : {}),
});

function insertTeam(handle: DbHandle, id: string, parentId: string | null): void {
  handle.sqlite
    .prepare('INSERT INTO teams (id, name, key, parent_team_id) VALUES (?, ?, ?, ?)')
    .run(id, id, id.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8), parentId);
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at)
       VALUES (?, 'u-owner', 'owner', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
    )
    .run(id);
}

// ---------------------------------------------------------------- 继承生效链路

test('验收：父团队状态更新只传递给开启继承的子团队', async (t) => {
  const { app, handle, token } = setup(t);
  const states = new WorkflowStateService(handle);

  const linked = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-owner')),
    payload: { parentTeamId: 'team-root' },
  });
  assert.equal(linked.statusCode, 200, linked.body);
  const view = linked.json() as { parent: { id: string }; settings: { inheritStates: boolean } };
  assert.equal(view.parent.id, 'team-root');
  // 挂上父团队但默认不继承：升级前后行为一致。
  assert.equal(view.settings.inheritStates, false);

  const inherited = await app.inject({
    method: 'PATCH',
    url: '/api/teams/team-child/inheritance',
    headers: as(token('u-owner')),
    payload: { inheritStates: true },
  });
  assert.equal(inherited.statusCode, 200, inherited.body);
  assert.equal((inherited.json() as { settings: { inheritStates: boolean } }).settings.inheritStates, true);

  // 父团队新增状态：开启继承的子团队读得到，未继承的团队读不到。
  states.create({ teamId: 'team-root', key: 'qa', name: 'QA 待验证', category: 'unstarted', position: 9, color: '#123456' });

  const childStates = states.list('team-child').map((item) => item.key);
  assert.ok(childStates.includes('qa'), `子团队应看到父团队新增状态：${childStates.join(',')}`);
  const grandStates = states.list('team-grand').map((item) => item.key);
  assert.equal(grandStates.includes('qa'), false, '未开启继承的团队不应看到父团队状态');

  const source = states.statesSource('team-child');
  assert.equal(source?.inherited, true);
  assert.equal(source?.from?.id, 'team-root');
  assert.equal(states.statesSource('team-grand')?.inherited, false);
});

test('验收：覆盖（关闭继承）后行为独立', async (t) => {
  const { app, handle, token } = setup(t);
  const states = new WorkflowStateService(handle);
  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-owner')),
    payload: { parentTeamId: 'team-root', inheritStates: true },
  });
  states.create({ teamId: 'team-root', key: 'qa', name: 'QA', category: 'unstarted', position: 9 });
  assert.ok(states.list('team-child').some((item) => item.key === 'qa'));

  const overridden = await app.inject({
    method: 'PATCH',
    url: '/api/teams/team-child/inheritance',
    headers: as(token('u-owner')),
    payload: { inheritStates: false },
  });
  assert.equal(overridden.statusCode, 200, overridden.body);

  const afterOverride = states.list('team-child').map((item) => item.key);
  assert.equal(afterOverride.includes('qa'), false, '关闭继承后不应再跟随父团队');
  // 覆盖后可以有自己的配置，且互不影响父团队。
  states.create({ teamId: 'team-child', key: 'child-only', name: '子团队专属', category: 'started', position: 10 });
  assert.ok(states.list('team-child').some((item) => item.key === 'child-only'));
  assert.equal(states.list('team-root').some((item) => item.key === 'child-only'), false);
});

test('继承来的状态在子团队侧只读（HTTP 409）', async (t) => {
  const { app, handle, token } = setup(t);
  const states = new WorkflowStateService(handle);
  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-owner')),
    payload: { parentTeamId: 'team-root', inheritStates: true },
  });
  const rootState = states.create({ teamId: 'team-root', key: 'qa', name: 'QA', category: 'unstarted', position: 9 });

  const blockedCreate = await app.inject({
    method: 'POST',
    url: '/api/workflow-states',
    headers: as(token('u-owner'), 'team-child'),
    payload: { teamId: 'team-child', key: 'nope', name: 'Nope', category: 'unstarted', position: 11 },
  });
  assert.equal(blockedCreate.statusCode, 409, blockedCreate.body);
  assert.match((blockedCreate.json() as { error: { message: string } }).error.message, /继承/);

  const blockedUpdate = await app.inject({
    method: 'PATCH',
    url: `/api/workflow-states/${rootState.id}`,
    headers: as(token('u-owner'), 'team-root'),
    payload: { name: '改名' },
  });
  // 状态本身属于父团队，父团队 owner 可以改；子团队视角仍读父团队配置。
  assert.equal(blockedUpdate.statusCode, 200, blockedUpdate.body);
});

// ---------------------------------------------------------------- 循环 / 越权

test('验收：循环挂靠被拒绝（自己 / 直接下级 / 隔代下级）', async (t) => {
  const { app, token } = setup(t);
  const headers = as(token('u-owner'));

  const self = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-root/parent',
    headers,
    payload: { parentTeamId: 'team-root' },
  });
  assert.equal(self.statusCode, 409, self.body);
  assert.equal((self.json() as { error: { code: string } }).error.code, 'CYCLE');

  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers,
    payload: { parentTeamId: 'team-root' },
  });
  const reverse = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-root/parent',
    headers,
    payload: { parentTeamId: 'team-child' },
  });
  assert.equal(reverse.statusCode, 409, reverse.body);
  assert.equal((reverse.json() as { error: { code: string } }).error.code, 'CYCLE');

  // 隔代：root → child → grand，再把 root 挂到 grand 下。
  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-grand/parent',
    headers,
    payload: { parentTeamId: 'team-child' },
  });
  const deep = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-root/parent',
    headers,
    payload: { parentTeamId: 'team-grand' },
  });
  assert.equal(deep.statusCode, 409, deep.body);
  assert.equal((deep.json() as { error: { code: string } }).error.code, 'CYCLE');
});

test('验收：越权挂靠被拒绝，且不泄露不可见团队', async (t) => {
  const { app, token } = setup(t);

  // 普通 member 没有 settings.update。
  const byMember = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-member')),
    payload: { parentTeamId: 'team-root' },
  });
  assert.equal(byMember.statusCode, 403, byMember.body);

  // u-owner 是 team-child 的 owner，但不是 team-other 的成员 —— 无权限挂靠。
  const crossTeam = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-owner')),
    payload: { parentTeamId: 'team-other' },
  });
  assert.equal(crossTeam.statusCode, 403, crossTeam.body);
  assert.match((crossTeam.json() as { error: { message: string } }).error.message, /不是团队/);

  // 非成员连目标团队是否存在都拿不到（404）。
  const outsider = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-other')),
    payload: { parentTeamId: 'team-root' },
  });
  assert.equal(outsider.statusCode, 404, outsider.body);
});

test('层级候选只列可见团队，并标出不可选原因', async (t) => {
  const { app, token } = setup(t);
  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-owner')),
    payload: { parentTeamId: 'team-root' },
  });
  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-grand/parent',
    headers: as(token('u-owner')),
    payload: { parentTeamId: 'team-child' },
  });

  const response = await app.inject({
    method: 'GET',
    url: '/api/teams/team-child/hierarchy',
    headers: as(token('u-owner')),
  });
  assert.equal(response.statusCode, 200, response.body);
  const view = response.json() as {
    depth: number;
    ancestors: Array<{ id: string }>;
    children: Array<{ id: string }>;
    candidates: Array<{ id: string; eligible: boolean; reason: string }>;
    permissions: { canEditSettings: boolean };
  };
  assert.equal(view.depth, 1);
  assert.deepEqual(view.ancestors.map((item) => item.id), ['team-root']);
  assert.deepEqual(view.children.map((item) => item.id), ['team-grand']);
  assert.equal(view.permissions.canEditSettings, true);
  const self = view.candidates.find((item) => item.id === 'team-child');
  assert.equal(self?.eligible, false);
  assert.equal(self?.reason, 'self');
  const descendant = view.candidates.find((item) => item.id === 'team-grand');
  assert.equal(descendant?.reason, 'descendant');
  // u-owner 不是 team-other 成员，候选里不应出现它。
  assert.equal(view.candidates.some((item) => item.id === 'team-other'), false);
});

// ---------------------------------------------------------------- 既有权限

test('验收：现有团队权限保持有效', async (t) => {
  const { app, token } = setup(t);
  // member 仍可读成员与层级，但不能移除成员、不能看别的团队。
  const members = await app.inject({
    method: 'GET',
    url: '/api/teams/team-child/members',
    headers: as(token('u-member')),
  });
  assert.equal(members.statusCode, 200, members.body);

  const remove = await app.inject({
    method: 'DELETE',
    url: '/api/teams/team-child/members/u-owner',
    headers: asNoBody(token('u-member')),
  });
  assert.equal(remove.statusCode, 403, remove.body);

  const hierarchy = await app.inject({
    method: 'GET',
    url: '/api/teams/team-child/hierarchy',
    headers: as(token('u-member')),
  });
  assert.equal(hierarchy.statusCode, 200, hierarchy.body);
  assert.equal((hierarchy.json() as { permissions: { canEditSettings: boolean } }).permissions.canEditSettings, false);

  const otherTeam = await app.inject({
    method: 'GET',
    url: '/api/teams/team-other/hierarchy',
    headers: as(token('u-member')),
  });
  assert.equal(otherTeam.statusCode, 404, otherTeam.body);

  // 未登录（无 Bearer）仍被拒。
  const anonymous = await app.inject({
    method: 'GET',
    url: '/api/teams/team-child/hierarchy',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(anonymous.statusCode, 401, anonymous.body);
});

// ---------------------------------------------------------------- 边界与副作用

test('没有父团队时不能开启继承；断开父团队会关闭继承', async (t) => {
  const { app, handle, token } = setup(t);
  const headers = as(token('u-owner'));

  const premature = await app.inject({
    method: 'PATCH',
    url: '/api/teams/team-child/inheritance',
    headers,
    payload: { inheritLabels: true },
  });
  assert.equal(premature.statusCode, 400, premature.body);

  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers,
    payload: { parentTeamId: 'team-root', inheritStates: true, inheritCycles: true, inheritLabels: true },
  });
  const detached = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers,
    payload: { parentTeamId: null },
  });
  assert.equal(detached.statusCode, 200, detached.body);
  const view = detached.json() as {
    parent: unknown;
    depth: number;
    settings: { inheritStates: boolean; inheritCycles: boolean; inheritLabels: boolean };
  };
  assert.equal(view.parent, null);
  assert.equal(view.depth, 0);
  // 不留「开了继承但没有父团队」的悬空状态。
  assert.deepEqual(view.settings, { inheritStates: false, inheritCycles: false, inheritLabels: false });

  const row = handle.sqlite.prepare('SELECT parent_team_id FROM teams WHERE id = ?').get('team-child') as {
    parent_team_id: string | null;
  };
  assert.equal(row.parent_team_id, null);
});

test('层级深度上限：超过 8 层被拒绝', async (t) => {
  const { app, handle, token } = setup(t);
  const headers = as(token('u-owner'));
  // root(0) → d1..d8（深度 8）
  let parent: string | null = 'team-root';
  for (let index = 1; index <= 8; index += 1) {
    const id = `deep-${index}`;
    insertTeam(handle, id, parent);
    parent = id;
  }
  const refused = await app.inject({
    method: 'PUT',
    url: '/api/teams/team-grand/parent',
    headers,
    payload: { parentTeamId: 'deep-8' },
  });
  assert.equal(refused.statusCode, 400, refused.body);
  assert.match((refused.json() as { error: { message: string } }).error.message, /层/);
});

test('层级变更写入团队审计', async (t) => {
  const { app, token } = setup(t);
  const headers = as(token('u-owner'));
  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers,
    payload: { parentTeamId: 'team-root' },
  });
  await app.inject({
    method: 'PATCH',
    url: '/api/teams/team-child/inheritance',
    headers,
    payload: { inheritStates: true },
  });
  const audit = await app.inject({
    method: 'GET',
    url: '/api/teams/team-child/audit?limit=20',
    headers,
  });
  assert.equal(audit.statusCode, 200, audit.body);
  const actions = (audit.json() as { items: Array<{ action: string }> }).items.map((item) => item.action);
  assert.ok(actions.includes('team.parent_set'), actions.join(','));
  assert.ok(actions.includes('team.inheritance_updated'), actions.join(','));
});

// ---------------------------------------------------------------- 其它领域

test('标签：生效视图包含父团队标签，且子团队不能再往里加', async (t) => {
  const { app, handle, token } = setup(t);
  const labels = new LabelService(handle);
  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-owner')),
    payload: { parentTeamId: 'team-root', inheritLabels: true },
  });
  const rootLabel = labels.create({ name: '后端', teamId: 'team-root' });

  const effective = labels.list({ teamId: 'team-child', scope: 'effective' });
  const inheritedLabel = effective.find((item) => item.id === rootLabel.id);
  assert.ok(inheritedLabel, '生效视图应包含父团队标签');
  assert.equal(inheritedLabel?.source, 'inherited');

  assert.throws(
    () => labels.create({ name: '子团队标签', teamId: 'team-child' }),
    /继承/,
  );

  // 关闭继承后子团队可以有自己的标签，父团队不受影响。
  await app.inject({
    method: 'PATCH',
    url: '/api/teams/team-child/inheritance',
    headers: as(token('u-owner')),
    payload: { inheritLabels: false },
  });
  const own = labels.create({ name: '子团队标签', teamId: 'team-child' });
  assert.equal(own.source, 'team');
  assert.equal(labels.list({ teamId: 'team-child', scope: 'effective' }).some((item) => item.id === rootLabel.id), false);
  assert.ok(labels.list({ teamId: 'team-root' }).some((item) => item.id === rootLabel.id));
});

test('周期：排期配置继承父团队（周期记录仍各自独立）', async (t) => {
  const { app, handle, token } = setup(t);
  await app.inject({
    method: 'PUT',
    url: '/api/teams/team-child/parent',
    headers: as(token('u-owner')),
    payload: { parentTeamId: 'team-root', inheritCycles: true },
  });
  const cycles = new CycleService(handle, { now: () => new Date('2025-03-03T04:00:00.000Z') });
  const childCycle = cycles.create({ teamId: 'team-child' });
  const spanDays = Math.round((Date.parse(childCycle.endsAt) - Date.parse(childCycle.startsAt)) / 86_400_000);
  assert.equal(spanDays, 7, '应继承父团队的 7 天周期长度');

  const otherCycle = cycles.create({ teamId: 'team-other' });
  const otherSpan = Math.round((Date.parse(otherCycle.endsAt) - Date.parse(otherCycle.startsAt)) / 86_400_000);
  assert.equal(otherSpan, 14, '未继承的团队仍按自己的 14 天');
  // 周期行留在他自己的团队里。
  const row = handle.sqlite.prepare('SELECT team_id FROM cycles WHERE id = ?').get(childCycle.id) as { team_id: string };
  assert.equal(row.team_id, 'team-child');
});
