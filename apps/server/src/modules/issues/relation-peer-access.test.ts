/**
 * TAN-11008 返修①：历史跨团队关系的读取与删除必须校验两端权限。
 *
 * 旧库里可能存在写入校验上线前留下的跨团队关系。这里直接往 SQLite 插入这类数据，
 * 再用真实 JWT + 团队头验证：无权访问对端的用户既看不到对端编号/标题，也不能
 * 从正向或反向删除；同团队关系继续正常显示和删除。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';

const AUTH = 'peer-access-token';
const SECRET = 'p'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';

interface Ctx {
  app: ReturnType<typeof buildApp>;
  token: Record<'alice' | 'bob', string>;
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-peer-access-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const sql = handle.sqlite;

  sql.prepare("INSERT INTO teams (id,name,key) VALUES ('team-a','A','AAA'),('team-b','B','BBB')").run();
  for (const [id, team] of [
    ['a1', 'team-a'],
    ['a2', 'team-a'],
    ['b1', 'team-b'],
    ['b2', 'team-b'],
  ] as const) {
    sql
      .prepare(
        `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,created_at,updated_at,version)
         VALUES (?,?,?, 'todo','medium','user','u-system',?,?,?,1)`,
      )
      .run(id, id.toUpperCase(), `issue ${id}`, team, NOW, NOW);
  }
  // 模拟旧库：绕过服务层同团队校验，直接写入跨团队关系。
  for (const [id, type, source, target] of [
    ['r1', 'blocks', 'a1', 'b1'],
    ['r2', 'blocked_by', 'b1', 'a1'],
    ['r3', 'blocks', 'a1', 'a2'],
    ['r4', 'blocks', 'b1', 'b2'],
  ] as const) {
    sql
      .prepare(
        `INSERT INTO issue_relations (id,type,issue_id,related_issue_id,created_by_type,created_by_id,created_at)
         VALUES (?,?,?,?,'user','u-system',?)`,
      )
      .run(id, type, source, target, NOW);
  }

  const auth = new AuthService(handle, { secret: SECRET });
  const token = {} as Ctx['token'];
  for (const [label, team] of [
    ['alice', 'team-a'],
    ['bob', 'team-b'],
  ] as const) {
    const registered = await auth.register({
      email: `${label}@example.com`,
      password: 'password-123',
      name: label,
    });
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    sql
      .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run(team, registered.user.id, 'member', NOW, NOW);
    token[label] = (await auth.login({ email: `${label}@example.com`, password: 'password-123' })).tokens
      .accessToken;
  }

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
    auth: { secret: SECRET },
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
  return { app, token };
}

function authHeaders(token: string, team: string): Record<string, string> {
  return {
    'x-daex-token': AUTH,
    authorization: `Bearer ${token}`,
    'x-daex-team': team,
  };
}

interface RelationItem {
  id: string;
  relatedIdentifier: string;
  relatedTitle: string;
}

test('TAN-11008 返修①：跨团队历史关系在正向/反向列表隐藏对端，删除被拒；同团队正常', async (t) => {
  const { app, token } = await setup(t);
  const alice = authHeaders(token.alice, 'team-a');
  const bob = authHeaders(token.bob, 'team-b');

  const forward = await app.inject({ method: 'GET', url: '/api/issues/a1/relations', headers: alice });
  assert.equal(forward.statusCode, 200, forward.body);
  const forwardItems = (forward.json() as { items: RelationItem[] }).items;
  assert.deepEqual(
    forwardItems.map((item) => item.id),
    ['r3'],
    '正向列表不能泄露跨团队对端 b1 的编号/标题',
  );
  assert.ok(!forward.body.includes('B1'), '响应正文不应出现对端编号');
  assert.ok(!forward.body.includes('issue b1'), '响应正文不应出现对端标题');

  const reverse = await app.inject({
    method: 'GET',
    url: '/api/issues/a1/relations?includeReverse=true',
    headers: alice,
  });
  assert.equal(reverse.statusCode, 200, reverse.body);
  const reverseItems = (reverse.json() as { items: RelationItem[] }).items;
  assert.deepEqual(
    reverseItems.map((item) => item.id),
    ['r3'],
    '反向列表也不能把跨团队对端 b1 带出来',
  );

  const crossForward = await app.inject({
    method: 'DELETE',
    url: '/api/issues/a1/relations/r1',
    headers: alice,
  });
  assert.ok([403, 404].includes(crossForward.statusCode), crossForward.body);
  const crossReverse = await app.inject({
    method: 'DELETE',
    url: '/api/issues/a1/relations/r2',
    headers: alice,
  });
  assert.ok([403, 404].includes(crossReverse.statusCode), crossReverse.body);

  const sameTeam = await app.inject({
    method: 'DELETE',
    url: '/api/issues/a1/relations/r3',
    headers: alice,
  });
  assert.equal(sameTeam.statusCode, 204, '同团队关系仍可正常删除');

  const bobForward = await app.inject({ method: 'GET', url: '/api/issues/b1/relations', headers: bob });
  assert.equal(bobForward.statusCode, 200, bobForward.body);
  assert.deepEqual(
    (bobForward.json() as { items: RelationItem[] }).items.map((item) => item.id),
    ['r4'],
    'B 团队成员也只能看到本团队对端',
  );
  const bobCross = await app.inject({ method: 'DELETE', url: '/api/issues/b1/relations/r2', headers: bob });
  assert.ok([403, 404].includes(bobCross.statusCode), bobCross.body);
  const bobSame = await app.inject({ method: 'DELETE', url: '/api/issues/b1/relations/r4', headers: bob });
  assert.equal(bobSame.statusCode, 204, 'B 团队同团队关系仍可正常删除');
});
