import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { issueLabels, labels, teams } from '../../db/schema.ts';
import { signToken } from '../auth/tokens.ts';

const AUTH = 'test-token';
const SECRET = 'label-groups-test-secret-0123456789-abcdef';
const NOW = '2025-01-01T00:00:00.000Z';

type TeamId = 'team-a' | 'team-b';
type User = 'owner-a' | 'admin-a' | 'member-a' | 'viewer-a' | 'owner-b' | 'admin-b' | 'viewer-b' | 'out';
type App = ReturnType<typeof buildApp>;

interface Fixture {
  app: App;
  handle: DbHandle;
  token: (user: User) => string;
  /** 身份头：JWT + 当前团队；用 as('admin-a','team-b') 模拟跨团队尝试。 */
  as: (user: User, team?: TeamId | 'none') => Record<string, string>;
  /** 无 body 的请求头（DELETE/GET 带 content-type 会被 Fastify 400）。 */
  asNoBody: (user: User, team?: TeamId | 'none') => Record<string, string>;
}

function setup(t: TestContext): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'daex-label-groups-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.db.insert(teams).values([
    { id: 'team-a', name: 'Team A', key: 'TA' },
    { id: 'team-b', name: 'Team B', key: 'TB' },
  ]).run();

  const users: Array<[User, string]> = [
    ['owner-a', 'owner-a@example.com'],
    ['admin-a', 'admin-a@example.com'],
    ['member-a', 'member-a@example.com'],
    ['viewer-a', 'viewer-a@example.com'],
    ['owner-b', 'owner-b@example.com'],
    ['admin-b', 'admin-b@example.com'],
    ['viewer-b', 'viewer-b@example.com'],
    ['out', 'out@example.com'],
  ];
  for (const [id, email] of users) {
    handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, 'x', ?, ?)`,
      )
      .run(id, email, id, NOW, NOW);
  }
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES
         ('team-a','owner-a','owner',?,?),
         ('team-a','admin-a','admin',?,?),
         ('team-a','member-a','member',?,?),
         ('team-a','viewer-a','viewer',?,?),
         ('team-b','owner-b','owner',?,?),
         ('team-b','admin-b','admin',?,?),
         ('team-b','viewer-b','viewer',?,?)`,
    )
    .run(...Array(7).fill([NOW, NOW]).flat());

  const token = (user: User): string => {
    const sessionId = `sess-${user}-${randomUUID()}`;
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, user, `hash-${sessionId}`, NOW, NOW, '2030-01-01T00:00:00.000Z');
    return signToken({ userId: user, sessionId, type: 'access', ttlSeconds: 3600 }, SECRET);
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
      /* Windows 句柄可能延迟释放 */
    }
  });
  const authHeaders = (user: User, team: TeamId | 'none' = 'team-a') => ({
    'x-daex-token': AUTH,
    authorization: `Bearer ${token(user)}`,
    ...(team === 'none' ? {} : { 'x-daex-team': team }),
  });
  return {
    app,
    handle,
    token,
    as: (user, team = 'team-a') => ({ ...authHeaders(user, team), 'content-type': 'application/json' }),
    asNoBody: authHeaders,
  };
}

async function createGroup(
  fx: Fixture,
  name: string,
  user: User,
  options: { teamId?: TeamId | null; isExclusive?: boolean } = {},
) {
  const res = await fx.app.inject({
    method: 'POST',
    url: '/api/label-groups',
    headers: fx.as(user, options.teamId ?? 'team-a'),
    payload: {
      name,
      ...(options.teamId ? { teamId: options.teamId } : {}),
      ...(options.isExclusive === undefined ? {} : { isExclusive: options.isExclusive }),
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as {
    id: string;
    name: string;
    teamId: string | null;
    position: number;
    isExclusive: boolean;
    isActive: boolean;
    version: number;
    source: string;
  };
}

async function createLabel(
  fx: Fixture,
  name: string,
  user: User,
  options: { teamId?: TeamId | null; groupId?: string } = {},
) {
  const res = await fx.app.inject({
    method: 'POST',
    url: '/api/labels',
    headers: fx.as(user, options.teamId ?? 'team-a'),
    payload: {
      name,
      ...(options.teamId ? { teamId: options.teamId } : {}),
      ...(options.groupId ? { groupId: options.groupId } : {}),
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as {
    id: string;
    name: string;
    teamId: string | null;
    groupId: string | null;
    version: number;
  };
}

async function createIssue(fx: Fixture, title: string, labelIds: string[] = []) {
  const res = await fx.app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: fx.as('owner-a'),
    payload: { teamId: 'team-a', title, labelIds },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as { id: string; labelIds: string[] };
}

function setIssueLabels(fx: Fixture, issueId: string, labelIds: string[], user: User = 'owner-a') {
  return fx.app.inject({
    method: 'PUT',
    url: `/api/issues/${issueId}/labels`,
    headers: fx.as(user),
    payload: { labelIds },
  });
}

test('标签组读写按角色门禁：viewer/member 只读，admin/owner 可写', async (t) => {
  const fx = setup(t);
  const group = await createGroup(fx, '团队组', 'admin-a', { teamId: 'team-a' });

  const readViewer = await fx.app.inject({
    method: 'GET',
    url: '/api/label-groups',
    headers: fx.as('viewer-a'),
  });
  assert.equal(readViewer.statusCode, 200, readViewer.body);
  const readMember = await fx.app.inject({
    method: 'GET',
    url: `/api/label-groups/${group.id}`,
    headers: fx.as('member-a'),
  });
  assert.equal(readMember.statusCode, 200, readMember.body);

  for (const user of ['viewer-a', 'member-a'] as const) {
    const created = await fx.app.inject({
      method: 'POST',
      url: '/api/label-groups',
      headers: fx.as(user),
      payload: { name: `无权-${user}`, teamId: 'team-a' },
    });
    assert.equal(created.statusCode, 403, `${user} 不应能新建：${created.body}`);
    const renamed = await fx.app.inject({
      method: 'PATCH',
      url: `/api/label-groups/${group.id}`,
      headers: fx.as(user),
      payload: { version: group.version, name: '越权改名' },
    });
    assert.equal(renamed.statusCode, 403, `${user} 不应能修改：${renamed.body}`);
    const deleted = await fx.app.inject({
      method: 'DELETE',
      url: `/api/label-groups/${group.id}`,
      headers: fx.asNoBody(user),
    });
    assert.equal(deleted.statusCode, 403, `${user} 不应能删除：${deleted.body}`);
  }

  const renamedByAdmin = await fx.app.inject({
    method: 'PATCH',
    url: `/api/label-groups/${group.id}`,
    headers: fx.as('admin-a'),
    payload: { version: group.version, name: '管理员改名' },
  });
  assert.equal(renamedByAdmin.statusCode, 200, renamedByAdmin.body);
  assert.equal((renamedByAdmin.json() as { version: number }).version, 2);

  const stale = await fx.app.inject({
    method: 'PATCH',
    url: `/api/label-groups/${group.id}`,
    headers: fx.as('owner-a'),
    payload: { version: group.version, name: '过期' },
  });
  assert.equal(stale.statusCode, 409);
});

test('跨团队读写一律 404，请求体/查询里的 teamId 不能提权', async (t) => {
  const fx = setup(t);
  const groupA = await createGroup(fx, 'A 组', 'admin-a', { teamId: 'team-a' });
  const groupB = await createGroup(fx, 'B 组', 'admin-b', { teamId: 'team-b' });

  // 读：列表按当前团队隔离；直接按 ID 读他团队资源返回 404。
  const listB = await fx.app.inject({
    method: 'GET',
    url: '/api/label-groups',
    headers: fx.as('admin-b', 'team-b'),
  });
  assert.equal(listB.statusCode, 200, listB.body);
  assert.equal(
    (listB.json().items as Array<{ id: string }>).some((item) => item.id === groupA.id),
    false,
    'B 团队列表不应包含 A 团队的组',
  );
  const readA = await fx.app.inject({
    method: 'GET',
    url: `/api/label-groups/${groupA.id}`,
    headers: fx.as('admin-b', 'team-b'),
  });
  assert.equal(readA.statusCode, 404, readA.body);
  // 查询参数伪造团队：以 x-daex-team 为准，不一致即 404。
  for (const url of ['/api/label-groups?teamId=team-b', '/api/labels?teamId=team-b']) {
    const res = await fx.app.inject({ method: 'GET', url, headers: fx.as('admin-a') });
    assert.equal(res.statusCode, 404, `${url} 不应越权：${res.body}`);
  }
  // 请求体伪造团队。
  const spoofed = await fx.app.inject({
    method: 'POST',
    url: '/api/label-groups',
    headers: fx.as('admin-a'),
    payload: { name: '伪装到 B', teamId: 'team-b' },
  });
  assert.equal(spoofed.statusCode, 404, spoofed.body);

  // 写：源组是 A、目标组是 B，目标组门禁必须拦下。
  const crossMerge = await fx.app.inject({
    method: 'POST',
    url: `/api/label-groups/${groupA.id}/merge`,
    headers: fx.as('admin-a'),
    payload: { targetId: groupB.id },
  });
  assert.equal(crossMerge.statusCode, 404, crossMerge.body);

  // 反向：B 成员改 A 组，源组门禁拦下。
  const crossPatch = await fx.app.inject({
    method: 'PATCH',
    url: `/api/label-groups/${groupA.id}`,
    headers: fx.as('owner-b', 'team-b'),
    payload: { version: groupA.version, name: 'B 改 A' },
  });
  assert.equal(crossPatch.statusCode, 404, crossPatch.body);
  const crossDelete = await fx.app.inject({
    method: 'DELETE',
    url: `/api/label-groups/${groupA.id}`,
    headers: fx.asNoBody('admin-b', 'team-b'),
  });
  assert.equal(crossDelete.statusCode, 404, crossDelete.body);

  // 停用替换目标跨团队也必须拦下。
  const crossDeactivate = await fx.app.inject({
    method: 'PATCH',
    url: `/api/label-groups/${groupA.id}`,
    headers: fx.as('admin-a'),
    payload: { version: groupA.version, isActive: false, replacesGroupId: groupB.id },
  });
  assert.equal(crossDeactivate.statusCode, 404, crossDeactivate.body);

  // 无身份 / 无团队头 / 无成员关系。
  const noJwt = await fx.app.inject({
    method: 'GET',
    url: '/api/label-groups',
    headers: { 'x-daex-token': AUTH, 'x-daex-team': 'team-a' },
  });
  assert.equal(noJwt.statusCode, 401, noJwt.body);
  const noTeam = await fx.app.inject({
    method: 'GET',
    url: '/api/label-groups',
    headers: fx.as('admin-a', 'none'),
  });
  assert.equal(noTeam.statusCode, 400, noTeam.body);
  const outsider = await fx.app.inject({
    method: 'GET',
    url: '/api/label-groups',
    headers: fx.as('out'),
  });
  assert.equal(outsider.statusCode, 403, outsider.body);
});

test('标签移动分别校验标签、原组与目标组；跨团队拒绝', async (t) => {
  const fx = setup(t);
  const groupA = await createGroup(fx, 'A 组', 'admin-a', { teamId: 'team-a' });
  const groupA2 = await createGroup(fx, 'A 组 2', 'admin-a', { teamId: 'team-a' });
  const groupB = await createGroup(fx, 'B 组', 'admin-b', { teamId: 'team-b' });
  const labelA = await createLabel(fx, 'A 标签', 'admin-a', { teamId: 'team-a', groupId: groupA.id });
  const labelB = await createLabel(fx, 'B 标签', 'admin-b', { teamId: 'team-b', groupId: groupB.id });

  const move = (labelId: string, groupId: string, user: User, team: TeamId = 'team-a') =>
    fx.app.inject({
      method: 'POST',
      url: `/api/labels/${labelId}/move`,
      headers: fx.as(user, team),
      payload: { groupId },
    });

  const ok = await move(labelA.id, groupA2.id, 'admin-a');
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((ok.json() as { groupId: string }).groupId, groupA2.id);

  const viewerMove = await move(labelA.id, groupA.id, 'viewer-a');
  assert.equal(viewerMove.statusCode, 403, viewerMove.body);
  const across = await move(labelA.id, groupB.id, 'admin-a');
  assert.equal(across.statusCode, 404, across.body);
  const reverse = await move(labelB.id, groupA.id, 'owner-b', 'team-b');
  assert.equal(reverse.statusCode, 404, reverse.body);

  // 标签合并同样分别校验源与目标。
  const crossLabelMerge = await fx.app.inject({
    method: 'POST',
    url: `/api/labels/${labelA.id}/merge`,
    headers: fx.as('admin-a'),
    payload: { targetId: labelB.id },
  });
  assert.equal(crossLabelMerge.statusCode, 404, crossLabelMerge.body);
});

test('全局组/标签可被两团队继承读取，写仅 owner 可改', async (t) => {
  const fx = setup(t);
  const globalGroup = await createGroup(fx, '全局组', 'owner-a', { teamId: null });
  const globalLabel = await createLabel(fx, 'global', 'owner-a', {
    teamId: null,
    groupId: globalGroup.id,
  });
  assert.equal(globalGroup.source, 'global');

  // 两队 viewer 都能读到继承项。
  for (const team of ['team-a', 'team-b'] as const) {
    const groups = await fx.app.inject({
      method: 'GET',
      url: '/api/label-groups?scope=effective',
      headers: fx.as(team === 'team-a' ? 'viewer-a' : 'viewer-b', team),
    });
    assert.equal(groups.statusCode, 200, groups.body);
    assert.equal(
      ((groups.json().items as Array<{ id: string }>).some((item) => item.id === globalGroup.id)),
      true,
      `${team} 应继承全局组`,
    );
    const list = await fx.app.inject({
      method: 'GET',
      url: '/api/labels?scope=effective',
      headers: fx.as(team === 'team-a' ? 'viewer-a' : 'viewer-b', team),
    });
    const inherited = (list.json().items as Array<{ id: string; source: string }>).find(
      (item) => item.id === globalLabel.id,
    );
    assert.equal(inherited?.source, 'inherited');
  }

  // 读全局资源本身允许，但 member/admin 写被拒；owner 可改（全局资源无归属团队）。
  const readGlobal = await fx.app.inject({
    method: 'GET',
    url: `/api/label-groups/${globalGroup.id}`,
    headers: fx.as('viewer-b', 'team-b'),
  });
  assert.equal(readGlobal.statusCode, 200, readGlobal.body);

  for (const user of ['member-a', 'admin-a', 'admin-b', 'viewer-b'] as const) {
    const res = await fx.app.inject({
      method: 'PATCH',
      url: `/api/label-groups/${globalGroup.id}`,
      headers: fx.as(user),
      payload: { version: globalGroup.version, name: '越权改全局' },
    });
    assert.equal(res.statusCode, 403, `${user} 不应改全局组：${res.body}`);
  }
  const ownerEdit = await fx.app.inject({
    method: 'PATCH',
    url: `/api/label-groups/${globalGroup.id}`,
    headers: fx.as('owner-a'),
    payload: { version: globalGroup.version, name: '全局组改名' },
  });
  assert.equal(ownerEdit.statusCode, 200, ownerEdit.body);

  // 团队标签不能塞进全局组，避免把团队数据继承给其它团队。
  const leak = await createLabel(fx, 'leak', 'admin-a', { teamId: 'team-a', groupId: globalGroup.id }).catch(
    () => null,
  );
  assert.equal(leak, null);
  const leakRes = await fx.app.inject({
    method: 'POST',
    url: '/api/labels',
    headers: fx.as('admin-a'),
    payload: { name: 'leak-direct', teamId: 'team-a', groupId: globalGroup.id },
  });
  assert.equal(leakRes.statusCode, 400, leakRes.body);
});

test('互斥替换、停用迁移与组合并保留标签 ID 与历史事项标识', async (t) => {
  const fx = setup(t);
  const exclusive = await createGroup(fx, '状态', 'admin-a', {
    teamId: 'team-a',
    isExclusive: true,
  });
  const plain = await createGroup(fx, '领域', 'admin-a', { teamId: 'team-a' });
  const a = await createLabel(fx, 'A', 'admin-a', { teamId: 'team-a', groupId: exclusive.id });
  const b = await createLabel(fx, 'B', 'admin-a', { teamId: 'team-a', groupId: exclusive.id });
  const other = await createLabel(fx, 'C', 'admin-a', { teamId: 'team-a', groupId: plain.id });
  const issue = await createIssue(fx, '互斥验证', [a.id, other.id]);
  assert.deepEqual(issue.labelIds, [a.id, other.id]);

  const second = await setIssueLabels(fx, issue.id, [b.id, other.id]);
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(
    new Set((second.json().items as Array<{ id: string }>).map((item) => item.id)),
    new Set([b.id, other.id]),
  );
  const created = await createIssue(fx, '创建时互斥', [a.id, b.id]);
  assert.deepEqual(created.labelIds, [b.id]);

  const source = await createGroup(fx, '旧组', 'admin-a', { teamId: 'team-a' });
  const target = await createGroup(fx, '新组', 'admin-a', { teamId: 'team-a' });
  const legacy = await createLabel(fx, 'legacy', 'admin-a', { teamId: 'team-a', groupId: source.id });
  const history = await createIssue(fx, '历史事项', [legacy.id]);

  const deactivated = await fx.app.inject({
    method: 'PATCH',
    url: `/api/label-groups/${source.id}`,
    headers: fx.as('admin-a'),
    payload: { version: source.version, isActive: false, replacesGroupId: target.id },
  });
  assert.equal(deactivated.statusCode, 200, deactivated.body);
  assert.equal((deactivated.json() as { deactivation: { moved: number } }).deactivation.moved, 1);
  const movedLabel = await fx.app.inject({
    method: 'GET',
    url: `/api/labels/${legacy.id}`,
    headers: fx.as('viewer-a'),
  });
  assert.equal((movedLabel.json() as { groupId: string }).groupId, target.id);
  const stillLinked = await fx.app.inject({
    method: 'GET',
    url: `/api/issues/${history.id}`,
    headers: fx.as('viewer-a'),
  });
  assert.deepEqual((stillLinked.json() as { labelIds: string[] }).labelIds, [legacy.id]);

  const finalGroup = await createGroup(fx, '最终组', 'admin-a', { teamId: 'team-a' });
  const merged = await fx.app.inject({
    method: 'POST',
    url: `/api/label-groups/${target.id}/merge`,
    headers: fx.as('admin-a'),
    payload: { targetId: finalGroup.id },
  });
  assert.equal(merged.statusCode, 200, merged.body);
  const afterMerge = await fx.app.inject({
    method: 'GET',
    url: `/api/labels/${legacy.id}`,
    headers: fx.as('viewer-a'),
  });
  assert.equal((afterMerge.json() as { id: string; groupId: string }).groupId, finalGroup.id);
  assert.equal((afterMerge.json() as { id: string }).id, legacy.id);
});

test('事项标签仍拒绝跨团队标签', async (t) => {
  const fx = setup(t);
  const issue = await createIssue(fx, '跨团队校验');
  const foreignGroup = await createGroup(fx, '别的团队', 'admin-b', { teamId: 'team-b' });
  const foreignLabel = await createLabel(fx, 'foreign', 'admin-b', {
    teamId: 'team-b',
    groupId: foreignGroup.id,
  });
  const res = await setIssueLabels(fx, issue.id, [foreignLabel.id]);
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(res.json().error.code, 'VALIDATION_ERROR');
});

test('事项标签用 issue.write：member 可改本团队事项，viewer 被拒，member 仍不能改组配置', async (t) => {
  const fx = setup(t);
  const group = await createGroup(fx, '协作标签组', 'admin-a', { teamId: 'team-a' });
  const label = await createLabel(fx, 'member-label', 'admin-a', {
    teamId: 'team-a',
    groupId: group.id,
  });
  const issue = await createIssue(fx, 'member 打标');

  // member 有 issue.write，即可改本团队事项标签；不要求 settings.update。
  const byMember = await setIssueLabels(fx, issue.id, [label.id], 'member-a');
  assert.equal(byMember.statusCode, 200, byMember.body);
  assert.deepEqual(
    (byMember.json().items as Array<{ id: string }>).map((item) => item.id),
    [label.id],
  );

  // viewer 只有 issue.read，不能打标。
  const byViewer = await setIssueLabels(fx, issue.id, [], 'viewer-a');
  assert.equal(byViewer.statusCode, 403, byViewer.body);

  // 标签组配置仍走设置权限：member 不能新建/改名/删除。
  const createdByMember = await fx.app.inject({
    method: 'POST',
    url: '/api/label-groups',
    headers: fx.as('member-a'),
    payload: { name: 'member 不能建', teamId: 'team-a' },
  });
  assert.equal(createdByMember.statusCode, 403, createdByMember.body);
  const renamedByMember = await fx.app.inject({
    method: 'PATCH',
    url: `/api/label-groups/${group.id}`,
    headers: fx.as('member-a'),
    payload: { version: group.version, name: 'member 不能改' },
  });
  assert.equal(renamedByMember.statusCode, 403, renamedByMember.body);
  const deletedByMember = await fx.app.inject({
    method: 'DELETE',
    url: `/api/label-groups/${group.id}`,
    headers: fx.asNoBody('member-a'),
  });
  assert.equal(deletedByMember.statusCode, 403, deletedByMember.body);

  // 事项实际团队仍以事项归属为准：另一团队 owner 跨团队改标签 404。
  const crossTeam = await fx.app.inject({
    method: 'PUT',
    url: `/api/issues/${issue.id}/labels`,
    headers: fx.as('owner-b', 'team-b'),
    payload: { labelIds: [] },
  });
  assert.equal(crossTeam.statusCode, 404, crossTeam.body);

  // 服务层跨团队标签校验与互斥替换在 member 路径下同样生效。
  const foreignGroup = await createGroup(fx, 'B 组', 'admin-b', { teamId: 'team-b' });
  const foreignLabel = await createLabel(fx, 'foreign', 'admin-b', {
    teamId: 'team-b',
    groupId: foreignGroup.id,
  });
  const foreign = await setIssueLabels(fx, issue.id, [foreignLabel.id], 'member-a');
  assert.equal(foreign.statusCode, 400, foreign.body);
  assert.equal(foreign.json().error.code, 'VALIDATION_ERROR');

  const exclusive = await createGroup(fx, '单选组', 'admin-a', {
    teamId: 'team-a',
    isExclusive: true,
  });
  const first = await createLabel(fx, 'first', 'admin-a', { teamId: 'team-a', groupId: exclusive.id });
  const second = await createLabel(fx, 'second', 'admin-a', { teamId: 'team-a', groupId: exclusive.id });
  const exclusiveRes = await setIssueLabels(fx, issue.id, [label.id, first.id, second.id], 'member-a');
  assert.equal(exclusiveRes.statusCode, 200, exclusiveRes.body);
  assert.deepEqual(
    new Set((exclusiveRes.json().items as Array<{ id: string }>).map((item) => item.id)),
    new Set([label.id, second.id]),
  );
});

test('标签读取凭据兼容：桌面静态令牌无团队头可读，云端必须带真实团队', async (t) => {
  const fx = setup(t);
  await createGroup(fx, '桌面组', 'admin-a', { teamId: 'team-a' });
  const label = await createLabel(fx, 'desktop-label', 'admin-a', { teamId: 'team-a' });
  const desktopHeaders = { 'x-daex-token': AUTH };

  // 现有静态令牌入口（无 x-daex-team）：保持旧版 200 + 全部可见。
  const desktop = await fx.app.inject({ method: 'GET', url: '/api/labels', headers: desktopHeaders });
  assert.equal(desktop.statusCode, 200, desktop.body);
  assert.ok(
    (desktop.json().items as Array<{ id: string }>).some((item) => item.id === label.id),
    '静态令牌无团队头应能看到标签',
  );

  // 云端 Bearer：缺少团队头 400；非成员 404；真实团队成员 200。
  const noTeam = await fx.app.inject({
    method: 'GET',
    url: '/api/labels',
    headers: { authorization: `Bearer ${fx.token('member-a')}` },
  });
  assert.equal(noTeam.statusCode, 400, noTeam.body);

  const outsider = await fx.app.inject({
    method: 'GET',
    url: '/api/labels',
    headers: fx.as('out', 'team-a'),
  });
  // 全局 ACL 先拦非成员（403），标签门禁自身对跨团队成员仍返回 404。
  assert.equal(outsider.statusCode, 403, outsider.body);

  const member = await fx.app.inject({
    method: 'GET',
    url: '/api/labels',
    headers: fx.as('member-a', 'team-a'),
  });
  assert.equal(member.statusCode, 200, member.body);
  assert.ok((member.json().items as Array<{ id: string }>).some((item) => item.id === label.id));
});

test('旧库迁移：旧标签沿用原 ID 并挂到团队通用组，issue 关联不变', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-label-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'daex.db');
  const realDir = join(import.meta.dirname, '../../../drizzle');
  const oldDir = join(dir, 'old-migrations');
  mkdirSync(oldDir);
  for (const file of readdirSync(realDir)) {
    if (file === '0040_label_groups.sql' || !file.endsWith('.sql')) continue;
    copyFileSync(join(realDir, file), join(oldDir, file));
  }

  const before = openDatabase(dbPath);
  migrateDatabase(before, oldDir);
  before.db.insert(teams).values([{ id: 'team-a', name: 'Team A', key: 'TA' }]).run();
  before.sqlite
    .prepare('INSERT INTO labels (id, name, team_id, color) VALUES (?, ?, ?, ?)')
    .run('label-legacy-1', 'legacy', 'team-a', '#5E6AD2');
  before.sqlite
    .prepare(
      'INSERT INTO issues (id, identifier, title, creator_type, creator_id, team_id) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('issue-legacy-1', 'TAA-1', '历史事项', 'user', 'owner-a', 'team-a');
  before.sqlite.prepare('INSERT INTO issue_labels (issue_id, label_id) VALUES (?, ?)').run(
    'issue-legacy-1',
    'label-legacy-1',
  );
  closeDatabase(before);

  const after = openDatabase(dbPath);
  const ran = migrateDatabase(after, realDir);
  assert.ok(ran.includes('0040_label_groups.sql'), '应执行标签组迁移');
  const label = after.db
    .select()
    .from(labels)
    .where(eq(labels.id, 'label-legacy-1'))
    .get() as { id: string; groupId: string | null };
  assert.equal(label.id, 'label-legacy-1');
  assert.equal(label.groupId, 'lgrp-team-a-general');
  const linked = after.db
    .select()
    .from(issueLabels)
    .where(eq(issueLabels.issueId, 'issue-legacy-1'))
    .all();
  assert.deepEqual(
    linked.map((row) => row.labelId),
    ['label-legacy-1'],
  );
  closeDatabase(after);
});
