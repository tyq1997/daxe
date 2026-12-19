import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';

const AUTH = 'and7-token';
const SECRET = 'a'.repeat(48);
const PASSWORD = 'password-123';
const NOW = '2026-12-20T00:00:00.000Z';

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  token: Record<'alice' | 'bob' | 'carol' | 'viewer', string>;
  userId: Record<'alice' | 'bob' | 'carol' | 'viewer', string>;
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and7-'));
  const dbPath = join(dir, 'and7.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const sql = handle.sqlite;
  sql
    .prepare(
      "INSERT INTO teams (id,name,key,created_at,updated_at,version) VALUES ('team-a','A','TA',?,?,1),('team-b','B','TB',?,?,1)",
    )
    .run(NOW, NOW, NOW, NOW);

  const auth = new AuthService(handle, { secret: SECRET });
  const token: Record<string, string> = {};
  const userId: Record<string, string> = {};
  for (const [name, team, role] of [
    ['alice', 'team-a', 'owner'],
    ['bob', 'team-b', 'owner'],
    ['carol', 'team-a', 'member'],
    ['viewer', 'team-a', 'viewer'],
  ] as const) {
    const registered = await auth.register({
      email: `${name}@and7.example.com`,
      password: PASSWORD,
      name,
    });
    userId[name] = registered.user.id;
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    token[name] = (
      await auth.login({ email: `${name}@and7.example.com`, password: PASSWORD })
    ).tokens.accessToken;
    sql
      .prepare(
        'INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)',
      )
      .run(team, registered.user.id, role, NOW, NOW);
  }

  for (const [id, team, title] of [
    ['issue-a1', 'team-a', 'A 事项一'],
    ['issue-a2', 'team-a', 'A 事项二'],
    ['issue-b1', 'team-b', 'B 事项一'],
  ] as const) {
    sql
      .prepare(
        `INSERT INTO issues
           (id, identifier, title, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version)
         VALUES (?, ?, ?, 'todo', 'medium', 'user', 'u1', ?, ?, ?, 1)`,
      )
      .run(id, id.toUpperCase(), title, team, NOW, NOW);
  }
  sql
    .prepare(
      "INSERT INTO projects (id,name,slug,team_id,created_at,updated_at,version) VALUES ('project-a','P A','p-a','team-a',?,?,1),('project-b','P B','p-b','team-b',?,?,1)",
    )
    .run(NOW, NOW, NOW, NOW);
  sql
    .prepare(
      "INSERT INTO milestones (id,project_id,name,created_at,updated_at,version) VALUES ('ms-a','project-a','M A',?,?,1),('ms-b','project-b','M B',?,?,1)",
    )
    .run(NOW, NOW, NOW, NOW);
  sql
    .prepare(
      `INSERT INTO comments (id,issue_id,author_type,author_id,body,created_at,updated_at,version)
       VALUES ('comment-a','issue-a1','user','alice','A 评论',?,?,1),
              ('comment-b','issue-b1','user','bob','B 评论',?,?,1)`,
    )
    .run(NOW, NOW, NOW, NOW);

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
  return { app, handle, token: token as Ctx['token'], userId: userId as Ctx['userId'] };
}

function jwt(token: string, team?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...(team ? { 'x-daex-team': team } : {}),
  };
}

function mutation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entityType: 'issue',
    entityId: 'issue-a1',
    op: 'update',
    fields: { title: '新标题' },
    baseVersion: 1,
    clientAt: '2026-12-20T00:00:01.000Z',
    deviceId: 'dev-a',
    clientId: 'client-a',
    id: 'm-1',
    ...overrides,
  };
}

async function push(
  app: ReturnType<typeof buildApp>,
  token: string,
  mutations: Array<Record<string, unknown>>,
  team?: string,
) {
  return app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers: jwt(token, team),
    payload: { clientId: 'client-a', deviceId: 'dev-a', mutations },
  });
}

test('AND-7 push 幂等：同一 mutation 连发三次只落一条事件/一次版本', async (t) => {
  const { app, handle, token } = await setup(t);
  const payload = [
    mutation({
      id: 'same-op',
      fields: { title: '只落一次' },
      clientAt: '2026-12-20T00:00:03.000Z',
    }),
  ];
  const first = await push(app, token.alice, payload);
  const second = await push(app, token.alice, payload);
  const third = await push(app, token.alice, payload);
  for (const response of [first, second, third]) {
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json() as { results: Array<{ ok: boolean; version: number }> };
    assert.equal(body.results[0]?.ok, true);
    assert.equal(body.results[0]?.version, 2);
  }
  assert.equal(
    (
      handle.sqlite
        .prepare("SELECT COUNT(*) AS n FROM sync_changes WHERE entity_id = 'issue-a1'")
        .get() as { n: number }
    ).n,
    1,
  );
  assert.equal(
    (
      handle.sqlite
        .prepare("SELECT COUNT(*) AS n FROM sync_mutations WHERE id = 'same-op'")
        .get() as { n: number }
    ).n,
    1,
  );
  const row = handle.sqlite
    .prepare("SELECT title, version FROM issues WHERE id = 'issue-a1'")
    .get() as {
    title: string;
    version: number;
  };
  assert.equal(row.title, '只落一次');
  assert.equal(row.version, 2);
});

test('AND-7 同一批内重复 mutation id 也只落一条', async (t) => {
  const { app, handle, token } = await setup(t);
  const same = mutation({ id: 'batch-dup', fields: { title: '批内只一次' } });
  const response = await push(app, token.alice, [same, same, same]);
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json() as { applied: number; results: Array<{ ok: boolean }> };
  assert.equal(body.applied, 1);
  assert.equal(body.results.length, 3);
  assert.ok(body.results.every((item) => item.ok));
  assert.equal(
    (
      handle.sqlite
        .prepare("SELECT COUNT(*) AS n FROM sync_changes WHERE entity_id = 'issue-a1'")
        .get() as { n: number }
    ).n,
    1,
  );
  assert.equal(
    (
      handle.sqlite.prepare("SELECT version FROM issues WHERE id = 'issue-a1'").get() as {
        version: number;
      }
    ).version,
    2,
  );
});

test('AND-7 REST 在线编辑桥接为 pull 增量事件', async (t) => {
  const { app, token } = await setup(t);
  const update = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-a1',
    headers: {
      authorization: `Bearer ${token.alice}`,
      'x-daex-team': 'team-a',
      'x-daex-token': AUTH,
      'content-type': 'application/json',
    },
    payload: { version: 1, title: '在线编辑也要能增量补偿' },
  });
  assert.equal(update.statusCode, 200, update.body);

  const pull = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0&team=team-a',
    headers: jwt(token.alice),
  });
  assert.equal(pull.statusCode, 200, pull.body);
  const changes = (
    pull.json() as {
      changes: Array<{
        entityType: string;
        entityId: string;
        op: string;
        fields: Record<string, unknown>;
      }>;
    }
  ).changes;
  const event = changes.find((change) => change.entityId === 'issue-a1');
  assert.ok(event, '在线 PATCH 必须写 sync_changes');
  assert.equal(event?.entityType, 'issue');
  assert.equal(event?.op, 'update');
  assert.equal(event?.fields['title'], '在线编辑也要能增量补偿');
});

test('AND-7 强制团队范围：JWT 无 team 只返回成员团队，伪造外团队 403', async (t) => {
  const { app, token } = await setup(t);
  assert.equal(
    (await push(app, token.alice, [mutation({ id: 'a-m', fields: { title: 'A 改' } })])).statusCode,
    200,
  );
  assert.equal(
    (
      await push(app, token.bob, [
        mutation({ id: 'b-m', entityId: 'issue-b1', fields: { title: 'B 改' } }),
      ])
    ).statusCode,
    200,
  );

  const alice = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0',
    headers: jwt(token.alice),
  });
  assert.equal(alice.statusCode, 200, alice.body);
  const aliceBody = alice.json() as {
    changes: Array<{ entityId: string }>;
    range: { min: number; max: number };
  };
  assert.deepEqual(
    aliceBody.changes.map((change) => change.entityId),
    ['issue-a1'],
  );
  assert.equal(aliceBody.range.min, 1);
  assert.equal(aliceBody.range.max, 1);

  const forged = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0&team=team-b',
    headers: jwt(token.alice),
  });
  assert.equal(forged.statusCode, 403, forged.body);
  assert.equal((forged.json() as { error: { code: string } }).error.code, 'FORBIDDEN');
  assert.ok(!forged.body.includes('issue-b1'), '跨团队错误不得带出目标团队数据');

  const snapshot = await app.inject({
    method: 'GET',
    url: '/api/sync/snapshot?team=team-b',
    headers: jwt(token.alice),
  });
  assert.equal(snapshot.statusCode, 403, snapshot.body);
});

test('AND-7 跨团队游标不泄露：他队 cursor 只能看到本队事件/范围', async (t) => {
  const { app, token } = await setup(t);
  await push(app, token.alice, [mutation({ id: 'a1', fields: { title: 'A1' } })]);
  await push(app, token.bob, [
    mutation({ id: 'b1', entityId: 'issue-b1', fields: { title: 'B1' }, clientId: 'client-b' }),
  ]);
  const alicePull = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0',
    headers: jwt(token.alice),
  });
  const aliceCursor = (alicePull.json() as { nextCursor: number }).nextCursor;

  // bob 用 alice 的 cursor（seq 来自另一团队）拉取：只能看到 team-b 的事件。
  const bob = await app.inject({
    method: 'GET',
    url: `/api/sync/pull?cursor=${aliceCursor}`,
    headers: jwt(token.bob),
  });
  assert.equal(bob.statusCode, 200, bob.body);
  const body = bob.json() as {
    changes: Array<{ entityId: string }>;
    range: { min: number; max: number };
  };
  assert.deepEqual(
    body.changes.map((change) => change.entityId),
    ['issue-b1'],
  );
  assert.equal(body.range.min, 2);
  assert.equal(body.range.max, 2);
  assert.ok(!bob.body.includes('issue-a1'));

  // 超出本范围最大 seq 的游标必须重建快照，而不是静默空增量。
  const expired = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=9999&team=team-b',
    headers: jwt(token.bob),
  });
  assert.equal(expired.statusCode, 410, expired.body);
  const error = expired.json() as {
    error: {
      code: string;
      details: { snapshotUrl: string; earliestCursor: number; latestCursor: number };
    };
  };
  assert.equal(error.error.code, 'CURSOR_EXPIRED');
  assert.equal(error.error.details.snapshotUrl, '/api/sync/snapshot?team=team-b');
  assert.equal(error.error.details.latestCursor, 2);
});

test('AND-7 缺失游标可全量重建：保留窗口外 410，快照分页排除墓碑', async (t) => {
  const { app, handle, token } = await setup(t);
  await push(app, token.alice, [mutation({ id: 'a1', fields: { title: 'A1' } })]);
  await push(app, token.alice, [
    mutation({
      id: 'a2',
      entityId: 'issue-a2',
      fields: { title: 'A2' },
      clientAt: '2026-12-20T00:00:02.000Z',
    }),
  ]);
  // 模拟保留窗口：只保留最后一条事件。
  handle.sqlite
    .prepare('DELETE FROM sync_changes WHERE seq < (SELECT MAX(seq) FROM sync_changes)')
    .run();

  const expired = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0&team=team-a',
    headers: jwt(token.alice),
  });
  assert.equal(expired.statusCode, 410, expired.body);
  const error = expired.json() as {
    error: {
      code: string;
      details: { requestedCursor: number; earliestCursor: number; snapshotUrl: string };
    };
  };
  assert.equal(error.error.code, 'CURSOR_EXPIRED');
  assert.equal(error.error.details.requestedCursor, 0);
  assert.equal(error.error.details.snapshotUrl, '/api/sync/snapshot?team=team-a');

  // 快照分页：team-a 有 2 issues + 1 project + 1 milestone + 1 comment = 5 项。
  const page0 = await app.inject({
    method: 'GET',
    url: '/api/sync/snapshot?team=team-a&page=0&limit=2',
    headers: jwt(token.alice),
  });
  assert.equal(page0.statusCode, 200, page0.body);
  const first = page0.json() as {
    teamId: string;
    cursor: number;
    hasMore: boolean;
    items: Array<{
      entityType: string;
      entityId: string;
      version: number;
      fields: Record<string, unknown>;
    }>;
  };
  assert.equal(first.teamId, 'team-a');
  assert.equal(first.hasMore, true);
  assert.equal(first.items.length, 2);
  assert.equal(first.cursor, 2);

  const page1 = await app.inject({
    method: 'GET',
    url: '/api/sync/snapshot?team=team-a&page=1&limit=2',
    headers: jwt(token.alice),
  });
  const second = page1.json() as typeof first;
  assert.equal(second.hasMore, true);
  const page2 = await app.inject({
    method: 'GET',
    url: '/api/sync/snapshot?team=team-a&page=2&limit=2',
    headers: jwt(token.alice),
  });
  const third = page2.json() as typeof first;
  assert.equal(third.hasMore, false);
  const ids = [...first.items, ...second.items, ...third.items].map((item) => item.entityId);
  assert.deepEqual([...ids].sort(), ['comment-a', 'issue-a1', 'issue-a2', 'ms-a', 'project-a']);
  assert.ok(!ids.includes('issue-b1'), '快照不能带出其它团队');
});

test('AND-7 墓碑：删除后重放旧更新/旧快照不会复活已删事项', async (t) => {
  const { app, handle, token } = await setup(t);
  await push(app, token.alice, [mutation({ id: 'before-delete', fields: { title: '删除前' } })]);
  const deleted = await push(app, token.alice, [
    mutation({
      id: 'delete-1',
      op: 'delete',
      fields: {},
      clientAt: '2026-12-20T00:00:04.000Z',
    }),
  ]);
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal((deleted.json() as { results: Array<{ ok: boolean }> }).results[0]?.ok, true);
  assert.equal(
    (
      handle.sqlite.prepare("SELECT COUNT(*) AS n FROM issues WHERE id = 'issue-a1'").get() as {
        n: number;
      }
    ).n,
    0,
  );
  const tombstone = handle.sqlite
    .prepare(
      "SELECT version, team_id FROM sync_tombstones WHERE entity_type = 'issue' AND entity_id = 'issue-a1'",
    )
    .get() as { version: number; team_id: string };
  assert.equal(tombstone.version, 3);
  assert.equal(tombstone.team_id, 'team-a');

  // 旧客户端带新 mutation id 重放 update：必须拒绝，且不能重建 issue。
  const replay = await push(app, token.alice, [
    mutation({
      id: 'stale-after-delete',
      fields: { title: '复活尝试' },
      clientAt: '2026-12-20T00:00:03.000Z',
    }),
  ]);
  assert.equal(replay.statusCode, 200, replay.body);
  const replayBody = replay.json() as {
    applied: number;
    results: Array<{ ok: boolean; error?: string }>;
  };
  assert.equal(replayBody.applied, 0);
  assert.equal(replayBody.results[0]?.ok, false);
  assert.match(replayBody.results[0]?.error ?? '', /已删除/);
  assert.equal(
    (
      handle.sqlite.prepare("SELECT COUNT(*) AS n FROM issues WHERE id = 'issue-a1'").get() as {
        n: number;
      }
    ).n,
    0,
  );

  // pull 必须能看到删除墓碑事件；快照必须排除已删事项。
  const pull = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0&team=team-a',
    headers: jwt(token.alice),
  });
  const changes = (
    pull.json() as {
      changes: Array<{ entityId: string; op: string; fields: Record<string, unknown> }>;
    }
  ).changes;
  const deleteEvent = changes.find((change) => change.op === 'delete');
  assert.ok(deleteEvent, 'pull 必须包含 delete 墓碑');
  assert.equal(deleteEvent?.entityId, 'issue-a1');
  assert.equal(deleteEvent?.fields['deleted'], true);

  const snapshot = await app.inject({
    method: 'GET',
    url: '/api/sync/snapshot?team=team-a',
    headers: jwt(token.alice),
  });
  const ids = (snapshot.json() as { items: Array<{ entityId: string }> }).items.map(
    (item) => item.entityId,
  );
  assert.ok(!ids.includes('issue-a1'));
  assert.ok(ids.includes('issue-a2'));
});

test('AND-7 REST 删除也写墓碑/事件；成员移除后同步访问立即撤回', async (t) => {
  const { app, handle, token, userId } = await setup(t);
  // REST 删除走 AND-6 账本桥接，pull 同样必须看到 delete 事件。
  const restDelete = await app.inject({
    method: 'DELETE',
    url: '/api/issues/issue-a2',
    headers: {
      authorization: `Bearer ${token.alice}`,
      'x-daex-team': 'team-a',
      'x-daex-token': AUTH,
    },
  });
  assert.equal(restDelete.statusCode, 204, restDelete.body);
  const event = handle.sqlite
    .prepare("SELECT op, team_id FROM sync_changes WHERE entity_id = 'issue-a2' AND op = 'delete'")
    .get() as { op: string; team_id: string } | undefined;
  assert.equal(event?.op, 'delete');
  assert.equal(event?.team_id, 'team-a');
  assert.ok(
    handle.sqlite
      .prepare("SELECT 1 FROM sync_tombstones WHERE entity_type='issue' AND entity_id='issue-a2'")
      .get(),
  );

  // carol 是成员：可以同步写。
  const before = await push(app, token.carol, [
    mutation({ id: 'carol-before', fields: { title: 'carol 改' } }),
  ]);
  assert.equal(before.statusCode, 200, before.body);

  // 通过真实团队接口移除成员（同时写审计/账本）。
  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/teams/team-a/members/${userId.carol}`,
    headers: {
      authorization: `Bearer ${token.alice}`,
      'x-daex-team': 'team-a',
      'x-daex-token': AUTH,
    },
  });
  assert.equal(removed.statusCode, 200, removed.body);

  const pull = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0&team=team-a',
    headers: jwt(token.carol),
  });
  assert.equal(pull.statusCode, 403, pull.body);
  const snapshot = await app.inject({
    method: 'GET',
    url: '/api/sync/snapshot?team=team-a',
    headers: jwt(token.carol),
  });
  assert.equal(snapshot.statusCode, 403, snapshot.body);
  const write = await push(app, token.carol, [
    mutation({ id: 'carol-after', fields: { title: '不应生效' } }),
  ]);
  assert.equal(write.statusCode, 403, write.body);
  assert.ok(!write.body.includes('issue-a1'), '拒绝响应不得带出团队数据');

  // 不带 team 的 pull 也只能看到移除后仍可访问的范围（这里为空）。
  const all = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0',
    headers: jwt(token.carol),
  });
  assert.equal(all.statusCode, 200, all.body);
  assert.deepEqual((all.json() as { changes: unknown[] }).changes, []);
});

test('AND-7 viewer 可拉取但不可 push；同团队写权限即时生效', async (t) => {
  const { app, token } = await setup(t);
  const read = await app.inject({
    method: 'GET',
    url: '/api/sync/pull?cursor=0',
    headers: jwt(token.viewer),
  });
  assert.equal(read.statusCode, 200, read.body);
  const write = await push(app, token.viewer, [
    mutation({ id: 'viewer-1', fields: { title: 'viewer 改' } }),
  ]);
  assert.equal(write.statusCode, 403, write.body);
  const snapshot = await app.inject({
    method: 'GET',
    url: '/api/sync/snapshot?team=team-a',
    headers: jwt(token.viewer),
  });
  assert.equal(snapshot.statusCode, 200, snapshot.body);
});
