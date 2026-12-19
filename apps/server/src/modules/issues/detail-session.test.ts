/**
 * TAN-11008 返修③：事项详情的新操作必须走登录会话（Bearer + 事项归属团队头）。
 *
 * 用真实 /api/auth/register → /api/auth/login 拿 access token，再用详情抽屉实际
 * 发出的请求形态（authorization + x-daex-team）验证搜索、新建子事项、挂接、解除、
 * 新增关系都可用；无团队成员关系的账号与错误团队上下文一律被拒。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'detail-session-token';
const SECRET = 'd'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';

interface Ctx {
  app: ReturnType<typeof buildApp>;
  token: Record<'member' | 'outsider', string>;
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-detail-session-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const sql = handle.sqlite;
  sql.prepare("INSERT INTO teams (id,name,key) VALUES ('team-a','A','AAA'),('team-b','B','BBB')").run();
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
    auth: { secret: SECRET },
  });

  const baseHeaders = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
  const token = {} as Ctx['token'];
  for (const [label, team] of [
    ['member', 'team-a'],
    ['outsider', 'team-b'],
  ] as const) {
    const email = `${label}@example.com`;
    const registered = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: baseHeaders,
      payload: { email, name: label, password: 'password-123' },
    });
    assert.equal(registered.statusCode, 201, registered.body);
    const userId = (registered.json() as { user: { id: string } }).user.id;
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(userId);
    sql
      .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run(team, userId, 'member', NOW, NOW);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: baseHeaders,
      payload: { email, password: 'password-123' },
    });
    assert.equal(login.statusCode, 200, login.body);
    token[label] = (login.json() as { tokens: { accessToken: string } }).tokens.accessToken;
  }

  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  return { app, token };
}

/** 模拟详情抽屉会话客户端发出的请求头。 */
function sessionHeaders(token: string, teamId: string): Record<string, string> {
  return {
    'x-daex-token': AUTH,
    authorization: `Bearer ${token}`,
    'x-daex-team': teamId,
    'content-type': 'application/json',
  };
}

test('TAN-11008 返修③：登录后详情的搜索/子事项/挂接/解除/关系写入都成功，无权账号被拒', async (t) => {
  const { app, token } = await setup(t);
  const member = sessionHeaders(token.member, 'team-a');
  const create = async (title: string, teamId = 'team-a') => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: member,
      payload: { teamId, title },
    });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { id: string; identifier: string; version: number };
  };

  const parent = await create('父事项');
  const target = await create('待挂接事项');

  // 搜索选择器：按编号/标题搜索，带事项归属团队头。
  const search = await app.inject({
    method: 'GET',
    url: `/api/issues?teamId=team-a&search=${parent.identifier}&limit=100&includeArchived=true`,
    headers: member,
  });
  assert.equal(search.statusCode, 200, search.body);
  assert.ok(
    (search.json() as { items: Array<{ id: string }> }).items.some((issue) => issue.id === parent.id),
    '登录会话应能搜到本团队事项',
  );

  // 新建子事项。
  const created = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: member,
    payload: { teamId: 'team-a', title: '子事项', parentId: parent.id },
  });
  assert.equal(created.statusCode, 201, created.body);
  const childId = (created.json() as { id: string }).id;

  // 挂接已有事项：PATCH 目标事项的 parentId。
  const attach = await app.inject({
    method: 'PATCH',
    url: `/api/issues/${target.id}`,
    headers: member,
    payload: { parentId: parent.id, version: target.version },
  });
  assert.equal(attach.statusCode, 200, attach.body);

  // 解除归属。
  const detach = await app.inject({
    method: 'PATCH',
    url: `/api/issues/${childId}`,
    headers: member,
    payload: { parentId: null, version: 1 },
  });
  assert.equal(detach.statusCode, 200, detach.body);

  // 新增关系（界面默认 blocks）。
  const relation = await app.inject({
    method: 'POST',
    url: `/api/issues/${parent.id}/relations`,
    headers: member,
    payload: { type: 'blocks', relatedIssueId: target.id },
  });
  assert.equal(relation.statusCode, 201, relation.body);

  // 反向列表读取与删除也走同一会话。
  const listed = await app.inject({
    method: 'GET',
    url: `/api/issues/${target.id}/relations?includeReverse=true`,
    headers: member,
  });
  assert.equal(listed.statusCode, 200, listed.body);
  const relationId = (listed.json() as { items: Array<{ id: string }> }).items[0]?.id;
  assert.ok(relationId);
  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/issues/${target.id}/relations/${relationId}`,
    headers: { 'x-daex-token': AUTH, authorization: `Bearer ${token.member}`, 'x-daex-team': 'team-a' },
  });
  assert.equal(removed.statusCode, 204, removed.body);

  // 无权账号：既不能用别的团队头访问本团队详情/搜索，也不能写关系。
  const outsider = sessionHeaders(token.outsider, 'team-a');
  const deniedDetail = await app.inject({
    method: 'GET',
    url: `/api/issues/${parent.id}`,
    headers: outsider,
  });
  assert.ok([403, 404].includes(deniedDetail.statusCode), deniedDetail.body);
  const deniedSearch = await app.inject({
    method: 'GET',
    url: '/api/issues?teamId=team-a&limit=100',
    headers: outsider,
  });
  // 集合读取允许 200 + 按成员关系过滤为空；显式跨团队也可能是 403/404。
  assert.ok([200, 403, 404].includes(deniedSearch.statusCode), deniedSearch.body);
  if (deniedSearch.statusCode === 200) {
    assert.deepEqual((deniedSearch.json() as { items: unknown[] }).items, []);
  }
  const deniedWrite = await app.inject({
    method: 'POST',
    url: `/api/issues/${parent.id}/relations`,
    headers: outsider,
    payload: { type: 'blocks', relatedIssueId: target.id },
  });
  assert.ok([403, 404].includes(deniedWrite.statusCode), deniedWrite.body);
});
