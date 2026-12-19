import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { seedDatabase } from '../../scripts/seed.ts';
import { agents, teams } from '../../db/schema.ts';

const AUTH = 'test-token';

/** 直接查一行，用于断言活动/审计这类不适合走 API 的细节。 */
function handleRow(path: string, sql: string, params: unknown[] = []): Record<string, unknown> {
  const handle = openDatabase(path);
  try {
    return handle.sqlite.prepare(sql).get(...params) as Record<string, unknown>;
  } finally {
    closeDatabase(handle);
  }
}

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-issues-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'daex.db');
}

/** 建库 + 默认团队（key=DCL，编号即 DCL-N）。 */
function seedTeam(path: string, key = 'DCL'): DbHandle {
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.db.insert(teams).values({ id: 'team-dcl', name: 'Daex CLI', key }).run();
  // M1-10：指派给智能体时服务端会校验存在/启用/在线，这里准备测试用 agent。
  handle.db
    .insert(agents)
    .values([
      { id: 'agent-w3', name: 'W3', enabled: true, status: 'online' },
      { id: 'a1', name: 'A1', enabled: true, status: 'online' },
      { id: 'a2', name: 'A2', enabled: true, status: 'online' },
    ])
    .run();
  return handle;
}

function appWith(path: string) {
  return buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
}

test('连续创建 100 条：编号唯一且递增 DCL-1..DCL-100', async (t) => {
  const path = tempDb(t);
  const handle = seedTeam(path);
  closeDatabase(handle);
  const app = appWith(path);
  try {
    const identifiers: string[] = [];
    for (let index = 0; index < 100; index += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/issues',
        headers: { 'x-daex-token': AUTH },
        payload: { teamId: 'team-dcl', title: `issue ${index}` },
      });
      assert.equal(res.statusCode, 201, res.body);
      identifiers.push(res.json().identifier as string);
    }
    assert.equal(new Set(identifiers).size, 100, '编号必须唯一');
    assert.deepEqual(identifiers.slice(0, 3), ['DCL-1', 'DCL-2', 'DCL-3']);
    assert.equal(identifiers[99], 'DCL-100');
  } finally {
    await app.close();
  }
});

test('create → get → patch → delete 全链路 200/201/204，并写活动日志', async (t) => {
  const path = tempDb(t);
  closeDatabase(seedTeam(path));
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: {
        'x-daex-token': AUTH,
        'x-daex-actor-type': 'agent',
        'x-daex-actor-id': 'agent-w3',
      },
      payload: { teamId: 'team-dcl', title: '第一条', priority: 'medium' },
    });
    assert.equal(created.statusCode, 201);
    const issue = created.json();
    assert.equal(issue.identifier, 'DCL-1');
    assert.equal(issue.state, 'backlog');
    assert.equal(issue.version, 1);

    const fetched = await app.inject({ method: 'GET', url: `/api/issues/${issue.id}` });
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.json().title, '第一条');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${issue.id}`,
      headers: {
        'x-daex-token': AUTH,
        'x-daex-actor-type': 'agent',
        'x-daex-actor-id': 'agent-w3',
      },
      payload: { version: 1, state: 'in_progress', assigneeType: 'agent', assigneeId: 'agent-w3' },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json().state, 'in_progress');
    assert.equal(patched.json().version, 2);
    assert.equal(patched.json().assigneeType, 'agent');

    const activities = await app.inject({
      method: 'GET',
      url: `/api/issues/${issue.id}/activities`,
    });
    assert.equal(activities.statusCode, 200);
    const kinds = (activities.json().items as Array<{ kind: string }>)
      .map((item) => item.kind)
      .sort();
    assert.deepEqual(kinds, ['issue.assignee_changed', 'issue.created', 'issue.state_changed']);
    assert.equal(
      (activities.json().items as Array<{ actorId: string }>).every(
        (item) => item.actorId === 'agent-w3',
      ),
      true,
    );

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/issues/${issue.id}`,
      headers: { 'x-daex-token': AUTH },
    });
    assert.equal(removed.statusCode, 204);
    const gone = await app.inject({ method: 'GET', url: `/api/issues/${issue.id}` });
    assert.equal(gone.statusCode, 404);
    assert.equal(gone.json().error.code, 'NOT_FOUND');
  } finally {
    await app.close();
  }
});

test('并发 PATCH 同 version：后到者 409 并返回当前版本', async (t) => {
  const path = tempDb(t);
  closeDatabase(seedTeam(path));
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: { teamId: 'team-dcl', title: '并发' },
    });
    const id = created.json().id as string;

    const [first, second] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/issues/${id}`,
        headers: { 'x-daex-token': AUTH },
        payload: { version: 1, title: 'A' },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/issues/${id}`,
        headers: { 'x-daex-token': AUTH },
        payload: { version: 1, title: 'B' },
      }),
    ]);

    const statuses = [first.statusCode, second.statusCode].sort();
    assert.deepEqual(statuses, [200, 409]);
    const conflict = first.statusCode === 409 ? first : second;
    assert.equal(conflict.json().error.code, 'CONFLICT');
    assert.equal(conflict.json().error.details.expectedVersion, 2);
  } finally {
    await app.close();
  }
});

test('TAN-11088：仅改标签也推进 version；旧 version 再写 409 且不覆盖已存标签', async (t) => {
  const path = tempDb(t);
  const handle = seedTeam(path);
  const stamp = '2026-12-06T00:00:00.000Z';
  const insertLabel = handle.sqlite.prepare(
    `INSERT OR IGNORE INTO labels
       (id, name, color, description, team_id, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  insertLabel.run('label-a', '缺陷', '#EB5757', '缺陷', 'team-dcl', stamp, stamp);
  insertLabel.run('label-b', '前端', '#5E6AD2', '前端', 'team-dcl', stamp, stamp);
  closeDatabase(handle);
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: { teamId: 'team-dcl', title: '标签版本验收' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id as string;
    const patch = (version: number, labelIds: string[]) =>
      app.inject({
        method: 'PATCH',
        url: `/api/issues/${id}`,
        headers: { 'x-daex-token': AUTH },
        payload: { version, labelIds },
      });

    const first = await patch(1, ['label-a']);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().version, 2, '标签写入应推进 version');
    assert.deepEqual(first.json().labelIds, ['label-a']);

    const stale = await patch(1, ['label-b']);
    assert.equal(stale.statusCode, 409, '旧 version 不得覆盖他人标签更新');
    assert.equal(stale.json().error.code, 'CONFLICT');
    assert.equal(stale.json().error.details.expectedVersion, 2);

    const after = await app.inject({ method: 'GET', url: `/api/issues/${id}` });
    assert.deepEqual(after.json().labelIds, ['label-a']);
    assert.equal(after.json().version, 2);

    const cleared = await patch(2, []);
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json().version, 3);
    assert.deepEqual(cleared.json().labelIds, [], '空数组应清空标签');
  } finally {
    await app.close();
  }
});

test('activity 记录 priority_changed 与 updated；归档不删除', async (t) => {
  const path = tempDb(t);
  closeDatabase(seedTeam(path));
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: { teamId: 'team-dcl', title: '审计' },
    });
    const id = created.json().id as string;

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${id}`,
      headers: { 'x-daex-token': AUTH },
      payload: { version: 1, priority: 'urgent', description: '补充描述' },
    });
    assert.equal(patched.statusCode, 200);

    const kinds = (await app.inject({ method: 'GET', url: `/api/issues/${id}/activities` }))
      .json()
      .items.map((item: { kind: string }) => item.kind);
    assert.ok(kinds.includes('issue.priority_changed'));
    assert.ok(kinds.includes('issue.updated'));

    const archived = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${id}`,
      headers: { 'x-daex-token': AUTH },
      payload: { version: 2, archived: true },
    });
    assert.equal(archived.statusCode, 200);
    assert.notEqual(archived.json().archivedAt, null);

    const visible = await app.inject({ method: 'GET', url: '/api/issues' });
    assert.equal(
      visible.json().items.some((item: { id: string }) => item.id === id),
      false,
      '默认列表不含归档',
    );
    const withArchived = await app.inject({
      method: 'GET',
      url: '/api/issues?includeArchived=true',
    });
    assert.equal(
      withArchived.json().items.some((item: { id: string }) => item.id === id),
      true,
    );
  } finally {
    await app.close();
  }
});

test('cursor 分页：limit=3 翻页不重不漏', async (t) => {
  const path = tempDb(t);
  closeDatabase(seedTeam(path));
  const app = appWith(path);
  try {
    for (let index = 0; index < 7; index += 1) {
      await app.inject({
        method: 'POST',
        url: '/api/issues',
        headers: { 'x-daex-token': AUTH },
        payload: { teamId: 'team-dcl', title: `page-${index}` },
      });
    }

    const collected: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page += 1) {
      const url: string = `/api/issues?limit=3${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json() as { items: Array<{ id: string }>; nextCursor: string | null };
      collected.push(...body.items.map((item) => item.id));
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    assert.equal(collected.length, 7);
    assert.equal(new Set(collected).size, 7);
  } finally {
    await app.close();
  }
});

test('seed 真实路径：团队 key=DCL，新 issue 接着种子编号继续（DCL-9）', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  migrateDatabase(handle);
  seedDatabase(handle);
  const team = handle.sqlite.prepare('select key from teams where id = ?').get('team-daex') as {
    key: string;
  };
  assert.equal(team.key, 'DCL');
  closeDatabase(handle);

  const app = appWith(path);
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: { teamId: 'team-daex', title: 'seed 之后新建' },
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().identifier, 'DCL-9');
  } finally {
    await app.close();
  }
});

test('assignee 字段必须成对：只传 assigneeType → 400；两者都置 null → 200 取消指派', async (t) => {
  const path = tempDb(t);
  closeDatabase(seedTeam(path));
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: {
        teamId: 'team-dcl',
        title: 'assignee 校验',
        assigneeType: 'agent',
        assigneeId: 'a1',
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id as string;

    const partial = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${id}`,
      headers: { 'x-daex-token': AUTH },
      payload: { version: 1, assigneeType: 'agent' },
    });
    assert.equal(partial.statusCode, 400, partial.body);
    assert.equal(partial.json().error.code, 'VALIDATION_ERROR');

    const partialId = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${id}`,
      headers: { 'x-daex-token': AUTH },
      payload: { version: 1, assigneeId: 'a2' },
    });
    assert.equal(partialId.statusCode, 400);

    const unassigned = await app.inject({
      method: 'PATCH',
      url: `/api/issues/${id}`,
      headers: { 'x-daex-token': AUTH },
      payload: { version: 1, assigneeType: null, assigneeId: null },
    });
    assert.equal(unassigned.statusCode, 200, unassigned.body);
    assert.equal(unassigned.json().assigneeType, null);
    assert.equal(unassigned.json().assigneeId, null);
  } finally {
    await app.close();
  }
});

test('删除后审计仍可追溯：issue.deleted 的 metadata 保留原 issueId/identifier', async (t) => {
  const path = tempDb(t);
  closeDatabase(seedTeam(path));
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: { teamId: 'team-dcl', title: '待删除' },
    });
    const id = created.json().id as string;
    const identifier = created.json().identifier as string;

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/issues/${id}`,
      headers: { 'x-daex-token': AUTH },
    });
    assert.equal(removed.statusCode, 204);

    const row = handleRow(path, 'select metadata, issue_id from activities where kind = ?', [
      'issue.deleted',
    ]);
    const metadata = JSON.parse(row.metadata as string) as { issueId: string; identifier: string };
    assert.equal(metadata.issueId, id);
    assert.equal(metadata.identifier, identifier);
    assert.equal(row.issue_id, null, 'FK 会把 issue_id 置空，靠 metadata 追溯');
  } finally {
    await app.close();
  }
});

test('参数校验：缺 title / 未知字段 / 非法 cursor 都返回 400', async (t) => {
  const path = tempDb(t);
  closeDatabase(seedTeam(path));
  const app = appWith(path);
  try {
    const missing = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: { teamId: 'team-dcl' },
    });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error.code, 'VALIDATION_ERROR');

    const extra = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: { teamId: 'team-dcl', title: 'x', hacker: true },
    });
    assert.equal(extra.statusCode, 400);

    const badCursor = await app.inject({ method: 'GET', url: '/api/issues?cursor=not-a-cursor' });
    assert.equal(badCursor.statusCode, 400);
    assert.equal(badCursor.json().error.code, 'VALIDATION_ERROR');

    const unknownTeam = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { 'x-daex-token': AUTH },
      payload: { teamId: 'nope', title: 'x' },
    });
    assert.equal(unknownTeam.statusCode, 400);
  } finally {
    await app.close();
  }
});

test('列表契约：limit=100 合法且可翻页；limit 超上限 400（前端按 100 分页的依据）', async (t) => {
  const path = tempDb(t);
  closeDatabase(seedTeam(path));
  const app = appWith(path);
  const headers = { 'x-daex-token': AUTH };
  try {
    for (let i = 0; i < 150; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/issues',
        headers,
        payload: { teamId: 'team-dcl', title: `分页 ${i}` },
      });
      assert.equal(res.statusCode, 201, res.body);
    }

    const first = await app.inject({ method: 'GET', url: '/api/issues?limit=100', headers });
    assert.equal(first.statusCode, 200, first.body);
    const firstBody = first.json() as { items: Array<{ identifier: string }>; nextCursor: string | null };
    assert.equal(firstBody.items.length, 100);
    assert.ok(firstBody.nextCursor, '第一页之后应还有数据');

    const second = await app.inject({
      method: 'GET',
      url: `/api/issues?limit=100&cursor=${encodeURIComponent(firstBody.nextCursor ?? '')}`,
      headers,
    });
    assert.equal(second.statusCode, 200, second.body);
    const secondBody = second.json() as { items: Array<{ identifier: string }>; nextCursor: string | null };
    assert.equal(secondBody.items.length, 50);
    assert.equal(secondBody.nextCursor, null);

    // 10000 超过 ListIssuesQuerySchema 的 max(100) → 400，这正是前端必须用 100 的原因
    const tooBig = await app.inject({ method: 'GET', url: '/api/issues?limit=10000', headers });
    assert.equal(tooBig.statusCode, 400, tooBig.body);
    assert.equal(tooBig.json().error.code, 'VALIDATION_ERROR');
  } finally {
    await app.close();
  }
});

test('关系：新增/列表/重复 409/自关联 400/删除 204；评论：新增与列表', async (t) => {
  // Windows 上 SQLite 句柄偶尔让 rmSync 报 EPERM，这里单独建目录并容错清理。
  const dir = mkdtempSync(join(tmpdir(), 'daex-rel-'));
  const path = join(dir, 'daex.db');
  const handle = seedTeam(path);
  closeDatabase(handle);
  const app = appWith(path);
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄未释放时忽略，系统临时目录会回收 */
    }
  });
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const create = async (title: string): Promise<{ id: string; identifier: string }> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers,
      payload: { teamId: 'team-dcl', title },
    });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { id: string; identifier: string };
  };

  const a = await create('阻塞方');
  const b = await create('被阻塞方');

  const added = await app.inject({
    method: 'POST',
    url: `/api/issues/${a.id}/relations`,
    headers,
    payload: { type: 'blocks', relatedIssueId: b.id },
  });
  assert.equal(added.statusCode, 201, added.body);
  const relation = added.json() as { id: string; relatedIdentifier: string };
  assert.equal(relation.relatedIdentifier, b.identifier);

  const duplicate = await app.inject({
    method: 'POST',
    url: `/api/issues/${a.id}/relations`,
    headers,
    payload: { type: 'blocks', relatedIssueId: b.id },
  });
  assert.equal(duplicate.statusCode, 409);

  const self = await app.inject({
    method: 'POST',
    url: `/api/issues/${a.id}/relations`,
    headers,
    payload: { type: 'related', relatedIssueId: a.id },
  });
  assert.equal(self.statusCode, 400);

  const listed = await app.inject({ method: 'GET', url: `/api/issues/${a.id}/relations`, headers });
  assert.equal(listed.statusCode, 200);
  assert.equal((listed.json() as { items: unknown[] }).items.length, 1);

  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/issues/${a.id}/relations/${relation.id}`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(removed.statusCode, 204);
  const empty = await app.inject({ method: 'GET', url: `/api/issues/${a.id}/relations`, headers });
  assert.equal((empty.json() as { items: unknown[] }).items.length, 0);

  const comment = await app.inject({
    method: 'POST',
    url: `/api/issues/${a.id}/comments`,
    headers,
    payload: { body: '第一条评论' },
  });
  assert.equal(comment.statusCode, 201, comment.body);
  const comments = await app.inject({ method: 'GET', url: `/api/issues/${a.id}/comments`, headers });
  assert.equal((comments.json() as { items: Array<{ body: string }> }).items[0]?.body, '第一条评论');
});

test('列表 parentId 过滤：只返回子 issue，>100 条可用游标翻完', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-parent-'));
  const path = join(dir, 'daex.db');
  const handle = seedTeam(path);
  closeDatabase(handle);
  const app = appWith(path);
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄未释放时忽略 */
    }
  });
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const parent = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers,
    payload: { teamId: 'team-dcl', title: '父 issue' },
  });
  const parentId = (parent.json() as { id: string }).id;

  // 105 个子 issue + 1 个无关 issue
  for (let i = 0; i < 105; i += 1) {
    await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers,
      payload: { teamId: 'team-dcl', title: `子 ${i}`, parentId },
    });
  }
  await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers,
    payload: { teamId: 'team-dcl', title: '无关 issue' },
  });

  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/issues?parentId=${parentId}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      headers: { 'x-daex-token': AUTH },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { items: Array<{ id: string; parentId: string | null }>; nextCursor: string | null };
    for (const item of body.items) {
      assert.equal(item.parentId, parentId, '只允许子 issue');
      seen.push(item.id);
    }
    if (!body.nextCursor) break;
    cursor = body.nextCursor;
  }

  assert.equal(seen.length, 105, '游标翻页必须拿全 105 条');
  assert.equal(new Set(seen).size, 105);
});

/** TAN-11008 共用测试脚手架：创建/读取/更新 issue，返回最新 version。 */
function issueHelpers(app: ReturnType<typeof appWith>) {
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
  const create = async (title: string, teamId = 'team-dcl', extra: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers,
      payload: { teamId, title, ...extra },
    });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { id: string; identifier: string; version: number; parentId: string | null };
  };
  const get = async (id: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/issues/${id}`, headers });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { id: string; identifier: string; version: number; parentId: string | null; archivedAt: string | null };
  };
  const patch = async (id: string, input: Record<string, unknown>, version?: number) => {
    const current = await get(id);
    return app.inject({
      method: 'PATCH',
      url: `/api/issues/${id}`,
      headers,
      payload: { ...input, version: version ?? current.version },
    });
  };
  return { headers, create, get, patch };
}

test('TAN-11008 选择器：编号/标题搜索大小写不敏感，归档项可按需包含', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11008-search-'));
  const path = join(dir, 'daex.db');
  const handle = seedTeam(path);
  closeDatabase(handle);
  const app = appWith(path);
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄释放后系统回收 */
    }
  });
  const { create, patch } = issueHelpers(app);

  const issue = await create('修复登录失败');
  await patch(issue.id, { archived: true });

  const byTitle = await app.inject({
    method: 'GET',
    url: '/api/issues?search=%E7%99%BB%E5%BD%95',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(byTitle.statusCode, 200, byTitle.body);
  assert.deepEqual(
    (byTitle.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
    [],
    '默认列表不包含归档项',
  );

  const archived = await app.inject({
    method: 'GET',
    url: '/api/issues?search=%E7%99%BB%E5%BD%95&includeArchived=true',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(
    (archived.json() as { items: Array<{ id: string }> }).items[0]?.id,
    issue.id,
    '选择器应能找到归档事项',
  );

  const byIdentifier = await app.inject({
    method: 'GET',
    url: `/api/issues?search=${issue.identifier.toLowerCase()}&includeArchived=true`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(
    (byIdentifier.json() as { items: Array<{ id: string }> }).items[0]?.id,
    issue.id,
  );
});

test('TAN-11008 子事项：挂接/解除/新建/循环与跨团队归档校验', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11008-parent-'));
  const path = join(dir, 'daex.db');
  const handle = seedTeam(path);
  handle.db.insert(teams).values({ id: 'team-oth', name: 'Other', key: 'OTH' }).run();
  closeDatabase(handle);
  const app = appWith(path);
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄释放后系统回收 */
    }
  });
  const { create, patch } = issueHelpers(app);

  const parent = await create('父事项');
  const child = await create('子事项');
  const grandchild = await create('孙事项');
  const otherTeam = await create('跨团队事项', 'team-oth');
  const archived = await create('已归档父事项');

  const attached = await patch(child.id, { parentId: parent.id });
  assert.equal(attached.statusCode, 200, attached.body);
  assert.equal((await app.inject({ method: 'GET', url: `/api/issues?parentId=${parent.id}`, headers: { 'x-daex-token': AUTH } })).statusCode, 200);

  const grandchildAttached = await patch(grandchild.id, { parentId: child.id });
  assert.equal(grandchildAttached.statusCode, 200, grandchildAttached.body);

  const cycle = await patch(parent.id, { parentId: grandchild.id });
  assert.equal(cycle.statusCode, 400, '父 → 子 → 孙 → 父会形成循环');
  assert.match(cycle.json().error.message, /循环/);

  const selfParent = await patch(parent.id, { parentId: parent.id });
  assert.equal(selfParent.statusCode, 400);

  const crossTeam = await patch(child.id, { parentId: otherTeam.id });
  assert.equal(crossTeam.statusCode, 400);
  assert.match(crossTeam.json().error.message, /跨团队/);

  await patch(archived.id, { archived: true });
  const archivedParent = await patch(child.id, { parentId: archived.id });
  assert.equal(archivedParent.statusCode, 400);
  assert.match(archivedParent.json().error.message, /归档/);

  const createdChild = await create('新建子事项', 'team-dcl', { parentId: parent.id });
  assert.equal(createdChild.parentId, parent.id);

  const detached = await patch(child.id, { parentId: null });
  assert.equal(detached.statusCode, 200, detached.body);
  assert.equal((await (await app.inject({ method: 'GET', url: `/api/issues/${child.id}`, headers: { 'x-daex-token': AUTH } })).json() as { parentId: string | null }).parentId, null);
});

test('TAN-11008 关系：反向展示、反向去重、阻塞循环、跨团队与归档校验', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11008-rel-'));
  const path = join(dir, 'daex.db');
  const handle = seedTeam(path);
  handle.db.insert(teams).values({ id: 'team-oth', name: 'Other', key: 'OTH' }).run();
  closeDatabase(handle);
  const app = appWith(path);
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄释放后系统回收 */
    }
  });
  const { headers, create, patch } = issueHelpers(app);

  const a = await create('阻塞方');
  const b = await create('被阻塞方');
  const otherTeam = await create('跨团队事项', 'team-oth');
  const archived = await create('归档目标');

  const added = await app.inject({
    method: 'POST',
    url: `/api/issues/${a.id}/relations`,
    headers,
    payload: { type: 'blocks', relatedIssueId: b.id },
  });
  assert.equal(added.statusCode, 201, added.body);
  const relationId = (added.json() as { id: string }).id;

  const reverse = await app.inject({
    method: 'GET',
    url: `/api/issues/${b.id}/relations?includeReverse=true`,
    headers,
  });
  assert.equal(reverse.statusCode, 200, reverse.body);
  const reverseItems = (reverse.json() as {
    items: Array<{ id: string; type: string; direction: string; relatedIdentifier: string }>;
  }).items;
  assert.equal(reverseItems.length, 1);
  assert.equal(reverseItems[0]?.type, 'blocked_by');
  assert.equal(reverseItems[0]?.direction, 'incoming');
  assert.equal(reverseItems[0]?.relatedIdentifier, a.identifier);

  const defaultList = await app.inject({ method: 'GET', url: `/api/issues/${b.id}/relations`, headers });
  assert.equal((defaultList.json() as { items: unknown[] }).items.length, 0, '默认仍只列出本方发出的关系');

  const inverseDuplicate = await app.inject({
    method: 'POST',
    url: `/api/issues/${b.id}/relations`,
    headers,
    payload: { type: 'blocked_by', relatedIssueId: a.id },
  });
  assert.equal(inverseDuplicate.statusCode, 409, '反向等价关系也应去重');

  const cycle = await app.inject({
    method: 'POST',
    url: `/api/issues/${b.id}/relations`,
    headers,
    payload: { type: 'blocks', relatedIssueId: a.id },
  });
  assert.equal(cycle.statusCode, 400, '阻塞循环应被拒绝');
  assert.match(cycle.json().error.message, /循环/);

  const crossTeam = await app.inject({
    method: 'POST',
    url: `/api/issues/${a.id}/relations`,
    headers,
    payload: { type: 'related', relatedIssueId: otherTeam.id },
  });
  assert.equal(crossTeam.statusCode, 400);
  assert.match(crossTeam.json().error.message, /跨团队/);

  await patch(archived.id, { archived: true });
  const archivedTarget = await app.inject({
    method: 'POST',
    url: `/api/issues/${a.id}/relations`,
    headers,
    payload: { type: 'related', relatedIssueId: archived.id },
  });
  assert.equal(archivedTarget.statusCode, 400);
  assert.match(archivedTarget.json().error.message, /归档/);

  const removedFromReverse = await app.inject({
    method: 'DELETE',
    url: `/api/issues/${b.id}/relations/${relationId}`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(removedFromReverse.statusCode, 204, '反方向也应能解除同一条关系');
  const after = await app.inject({ method: 'GET', url: `/api/issues/${a.id}/relations`, headers });
  assert.equal((after.json() as { items: unknown[] }).items.length, 0, '两端应一致');
});
