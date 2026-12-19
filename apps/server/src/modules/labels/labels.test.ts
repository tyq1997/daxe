import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { teams } from '../../db/schema.ts';

const AUTH = 'test-token';
const headers = { 'x-daex-token': AUTH };

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-labels-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.db.insert(teams).values({ id: 'team-dcl', name: 'Daex', key: 'DCL' }).run();
  // 本地静态 token 模式：标签路由同样按成员角色鉴权，local-user 需为本团队 owner。
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite
    .prepare(
      `INSERT OR IGNORE INTO users (id, email, name, password_hash, created_at, updated_at)
       VALUES ('local-user','local@example.com','Local','x',?,?)`,
    )
    .run(now, now);
  handle.sqlite
    .prepare(
      `INSERT OR IGNORE INTO memberships (team_id, user_id, role, created_at, updated_at)
       VALUES ('team-dcl','local-user','owner',?,?)`,
    )
    .run(now, now);
  handle.sqlite
    .prepare("UPDATE memberships SET role = 'owner' WHERE team_id = 'team-dcl' AND user_id = 'local-user'")
    .run();
  closeDatabase(handle);
  return path;
}

function appWith(path: string) {
  return buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
}

async function createIssue(app: ReturnType<typeof appWith>, title: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers,
    payload: { teamId: 'team-dcl', title },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().id as string;
}

test('标签 CRUD：新建即可选（列表包含），颜色校验与乐观锁', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/labels',
      headers,
      payload: { name: 'bug', color: '#EB5757', description: '缺陷', teamId: 'team-dcl' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const label = created.json();
    assert.equal(label.color, '#EB5757');
    assert.equal(label.issueCount, 0);

    // 新建后立刻出现在列表，issue 可直接选择
    const list = await app.inject({ method: 'GET', url: '/api/labels', headers });
    assert.equal(
      (list.json().items as Array<{ id: string }>).some((item) => item.id === label.id),
      true,
    );

    const badColor = await app.inject({
      method: 'POST',
      url: '/api/labels',
      headers,
      payload: { name: 'x', color: 'red' },
    });
    assert.equal(badColor.statusCode, 400);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/labels/${label.id}`,
      headers,
      payload: { version: 1, name: 'defect' },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json().name, 'defect');
    assert.equal(patched.json().version, 2);

    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/labels/${label.id}`,
      headers,
      payload: { version: 1, name: 'again' },
    });
    assert.equal(stale.statusCode, 409);
  } finally {
    await app.close();
  }
});

test('issue 多选标签：PUT 整组覆盖、GET 回读、未知 labelId 400', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const issueId = await createIssue(app, '带标签的 issue');
    const a = (
      await app.inject({
        method: 'POST',
        url: '/api/labels',
        headers,
        payload: { name: 'frontend', teamId: 'team-dcl' },
      })
    ).json();
    const b = (
      await app.inject({
        method: 'POST',
        url: '/api/labels',
        headers,
        payload: { name: 'urgent-fix', teamId: 'team-dcl' },
      })
    ).json();

    const set = await app.inject({
      method: 'PUT',
      url: `/api/issues/${issueId}/labels`,
      headers,
      payload: { labelIds: [a.id, b.id] },
    });
    assert.equal(set.statusCode, 200, set.body);
    assert.equal((set.json().items as unknown[]).length, 2);

    const read = await app.inject({ method: 'GET', url: `/api/issues/${issueId}/labels`, headers });
    assert.deepEqual(
      (read.json().items as Array<{ name: string }>).map((item) => item.name).sort(),
      ['frontend', 'urgent-fix'],
    );

    // 整组覆盖：只留一个
    await app.inject({
      method: 'PUT',
      url: `/api/issues/${issueId}/labels`,
      headers,
      payload: { labelIds: [a.id] },
    });
    const after = await app.inject({
      method: 'GET',
      url: `/api/issues/${issueId}/labels`,
      headers,
    });
    assert.deepEqual(
      (after.json().items as Array<{ id: string }>).map((item) => item.id),
      [a.id],
    );

    const unknown = await app.inject({
      method: 'PUT',
      url: `/api/issues/${issueId}/labels`,
      headers,
      payload: { labelIds: ['label-missing'] },
    });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().error.code, 'VALIDATION_ERROR');
  } finally {
    await app.close();
  }
});

test('删除标签：解除关联但不删 issue', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const issueId = await createIssue(app, 'issue 不能被标签删除带走');
    const label = (
      await app.inject({
        method: 'POST',
        url: '/api/labels',
        headers,
        payload: { name: 'temp', teamId: 'team-dcl' },
      })
    ).json();
    await app.inject({
      method: 'PUT',
      url: `/api/issues/${issueId}/labels`,
      headers,
      payload: { labelIds: [label.id] },
    });

    const removed = await app.inject({ method: 'DELETE', url: `/api/labels/${label.id}`, headers });
    assert.equal(removed.statusCode, 204);

    const issue = await app.inject({ method: 'GET', url: `/api/issues/${issueId}`, headers });
    assert.equal(issue.statusCode, 200, 'issue 必须还在');

    const links = await app.inject({
      method: 'GET',
      url: `/api/issues/${issueId}/labels`,
      headers,
    });
    assert.deepEqual(links.json().items, []);

    const labels = await app.inject({ method: 'GET', url: '/api/labels', headers });
    assert.equal(
      (labels.json().items as Array<{ id: string }>).some((item) => item.id === label.id),
      false,
    );
  } finally {
    await app.close();
  }
});

test('合并标签：关联搬到 target、源标签消失、issue 保留', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const issueA = await createIssue(app, 'A');
    const issueB = await createIssue(app, 'B');
    const source = (
      await app.inject({
        method: 'POST',
        url: '/api/labels',
        headers,
        payload: { name: 'dupe', teamId: 'team-dcl' },
      })
    ).json();
    const target = (
      await app.inject({
        method: 'POST',
        url: '/api/labels',
        headers,
        payload: { name: 'canonical', teamId: 'team-dcl' },
      })
    ).json();

    await app.inject({
      method: 'PUT',
      url: `/api/issues/${issueA}/labels`,
      headers,
      payload: { labelIds: [source.id] },
    });
    await app.inject({
      method: 'PUT',
      url: `/api/issues/${issueB}/labels`,
      headers,
      payload: { labelIds: [source.id, target.id] },
    });

    const merged = await app.inject({
      method: 'POST',
      url: `/api/labels/${source.id}/merge`,
      headers,
      payload: { targetId: target.id },
    });
    assert.equal(merged.statusCode, 200, merged.body);
    assert.deepEqual(merged.json(), { sourceId: source.id, targetId: target.id, moved: 1 });

    const a = await app.inject({ method: 'GET', url: `/api/issues/${issueA}/labels`, headers });
    assert.deepEqual(
      (a.json().items as Array<{ id: string }>).map((item) => item.id),
      [target.id],
    );
    const b = await app.inject({ method: 'GET', url: `/api/issues/${issueB}/labels`, headers });
    assert.deepEqual(
      (b.json().items as Array<{ id: string }>).map((item) => item.id),
      [target.id],
    );

    const gone = await app.inject({ method: 'GET', url: `/api/labels/${source.id}`, headers });
    assert.equal(gone.statusCode, 404);

    const self = await app.inject({
      method: 'POST',
      url: `/api/labels/${target.id}/merge`,
      headers,
      payload: { targetId: target.id },
    });
    assert.equal(self.statusCode, 400);
  } finally {
    await app.close();
  }
});

test('全局同名标签（无 teamId）也 409；不同团队可同名', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const first = await app.inject({
      method: 'POST',
      url: '/api/labels',
      headers,
      payload: { name: 'bug' },
    });
    assert.equal(first.statusCode, 201, first.body);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/labels',
      headers,
      payload: { name: 'bug' },
    });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    assert.equal(duplicate.json().error.code, 'CONFLICT');

    // 带团队的同名标签不算全局冲突
    const teamScoped = await app.inject({
      method: 'POST',
      url: '/api/labels',
      headers,
      payload: { name: 'bug', teamId: 'team-dcl' },
    });
    assert.equal(teamScoped.statusCode, 201, teamScoped.body);
  } finally {
    await app.close();
  }
});

test('update 用 affectedRows 判乐观锁：并发写后第二次 409', async (t) => {
  const path = tempDb(t);
  const app = appWith(path);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/labels',
      headers,
      payload: { name: 'rename-me', teamId: 'team-dcl' },
    });
    const id = created.json().id as string;

    // 模拟并发：另一个请求先把 version 改成 2
    const first = await app.inject({
      method: 'PATCH',
      url: `/api/labels/${id}`,
      headers,
      payload: { version: 1, name: 'first-writer' },
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().version, 2);

    // 陈旧 version=1 再来一次：内存/DB 都不匹配 → 409（不能静默成功）
    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/labels/${id}`,
      headers,
      payload: { version: 1, name: 'stale-writer' },
    });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'CONFLICT');
    assert.equal(stale.json().error.details.expectedVersion, 2);

    const current = await app.inject({ method: 'GET', url: `/api/labels/${id}`, headers });
    assert.equal(current.json().name, 'first-writer', '陈旧写入不能覆盖');
  } finally {
    await app.close();
  }
});
