import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'and8-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
const TEAM = 'team-1';

function setup(t: TestContext): {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  dir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and8-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES (?, 'Daex', 'DCL')").run(TEAM);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  return { app, handle, dir };
}

/** 模拟「已有本地库副本」：独立 SQLite，含团队与待迁移事项。 */
function setupLocalCopy(t: TestContext): {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  dir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'daex-and8-local-'));
  const dbPath = join(dir, 'local.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES (?, 'Daex', 'DCL')").run(TEAM);
  const now = '2026-01-01T00:00:00.000Z';
  const insert = handle.sqlite.prepare(
    `INSERT INTO issues
       (id, identifier, title, description, state, priority, creator_type, creator_id, team_id,
        created_at, updated_at, version)
     VALUES (?, ?, ?, ?, 'todo', 'medium', 'user', 'local-user', ?, ?, ?, ?)`,
  );
  insert.run('local-1', 'DCL-101', '本地第一条', '描述一', TEAM, now, now, 1);
  insert.run('local-2', 'DCL-102', '本地第二条', null, TEAM, now, now, 1);
  insert.run('local-3', 'DCL-103', '本地第三条', '描述三', TEAM, now, now, 1);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  return { app, handle, dir };
}

function count(handle: DbHandle, table: string): number {
  return Number(
    (handle.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
  );
}

async function exportItems(app: ReturnType<typeof buildApp>): Promise<{
  items: Array<{
    entityType: 'issue';
    localId: string;
    localVersion: number;
    fields: Record<string, unknown>;
  }>;
  cursor: number;
}> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/sync/export?team=${TEAM}&limit=500`,
    headers,
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as {
    items: Array<{
      entityType: 'issue';
      localId: string;
      localVersion: number;
      fields: Record<string, unknown>;
    }>;
    cursor: number;
  };
}

test('首次导入可预览；同一份本地库副本导入两次不重复，本地更新只更新一次', async (t) => {
  const cloud = setup(t);
  const local = setupLocalCopy(t);
  const exported = await exportItems(local.app);
  assert.equal(exported.items.length, 3);

  const payload = { clientId: 'pc-clone-a', teamId: TEAM, items: exported.items };
  const preview1 = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/preview',
    headers,
    payload,
  });
  assert.equal(preview1.statusCode, 200, preview1.body);
  const previewBody = preview1.json() as {
    previewToken: string;
    counts: Record<string, number>;
    items: Array<{ action: string; cloudId?: string }>;
  };
  assert.equal(previewBody.counts['create'], 3);
  assert.equal(count(cloud.handle, 'issues'), 0, '预览不得写云端');
  assert.equal(count(cloud.handle, 'sync_id_map'), 0, '预览不得写映射');

  const apply1 = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/apply',
    headers,
    payload: { ...payload, previewToken: previewBody.previewToken },
  });
  assert.equal(apply1.statusCode, 200, apply1.body);
  const applied1 = apply1.json() as {
    created: number;
    results: Array<{ localId: string; cloudId?: string }>;
  };
  assert.equal(applied1.created, 3);
  assert.equal(count(cloud.handle, 'issues'), 3);
  assert.equal(count(cloud.handle, 'sync_id_map'), 3);
  const firstCloudIds = new Map(applied1.results.map((item) => [item.localId, item.cloudId]));
  assert.ok(firstCloudIds.get('local-1'));
  assert.notEqual(firstCloudIds.get('local-1'), 'local-1', '云端 ID 必须由服务端重新分配');

  // 第二次用不同 clientId 重跑：仍按 (team, localId) 命中映射，全部 skip。
  const payload2 = { clientId: 'pc-clone-b', teamId: TEAM, items: exported.items };
  const preview2 = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/preview',
    headers,
    payload: payload2,
  });
  const previewBody2 = preview2.json() as { previewToken: string; counts: Record<string, number> };
  assert.equal(previewBody2.counts['skip'], 3, JSON.stringify(previewBody2.counts));
  const apply2 = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/apply',
    headers,
    payload: { ...payload2, previewToken: previewBody2.previewToken },
  });
  const applied2 = apply2.json() as {
    created: number;
    skipped: number;
    results: Array<{ localId: string; cloudId?: string }>;
  };
  assert.equal(applied2.created, 0);
  assert.equal(applied2.skipped, 3);
  assert.equal(count(cloud.handle, 'issues'), 3, '两次导入不得重复建事项');
  assert.equal(count(cloud.handle, 'sync_id_map'), 3);
  for (const item of applied2.results) {
    assert.equal(item.cloudId, firstCloudIds.get(item.localId), '第二次必须复用首次云端 ID');
  }

  // 本地改一条并推进版本：只更新对应云端事项，不新增。
  local.handle.sqlite
    .prepare(
      "UPDATE issues SET title = '本地第一条（改）', version = 2, updated_at = ? WHERE id = 'local-1'",
    )
    .run('2026-01-02T00:00:00.000Z');
  const changed = await exportItems(local.app);
  const payload3 = { clientId: 'pc-clone-b', teamId: TEAM, items: changed.items };
  const preview3 = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/preview',
    headers,
    payload: payload3,
  });
  const previewBody3 = preview3.json() as { previewToken: string; counts: Record<string, number> };
  assert.equal(previewBody3.counts['update'], 1);
  assert.equal(previewBody3.counts['skip'], 2);
  const apply3 = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/apply',
    headers,
    payload: { ...payload3, previewToken: previewBody3.previewToken },
  });
  assert.equal(apply3.statusCode, 200, apply3.body);
  assert.equal(count(cloud.handle, 'issues'), 3, '更新不得新增事项');
  const updated = cloud.handle.sqlite
    .prepare('SELECT title, version FROM issues WHERE id = ?')
    .get(firstCloudIds.get('local-1')) as { title: string; version: number };
  assert.equal(updated.title, '本地第一条（改）');
  assert.equal(updated.version, 2);
});

test('标识符冲突先预览，选择保留本地时生成唯一编号', async (t) => {
  const cloud = setup(t);
  const now = '2026-01-01T00:00:00.000Z';
  cloud.handle.sqlite
    .prepare(
      `INSERT INTO issues
         (id, identifier, title, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version)
       VALUES ('cloud-exists', 'DCL-1', '云端已有事项', 'todo', 'medium', 'user', 'u1', ?, ?, ?, 1)`,
    )
    .run(TEAM, now, now);

  const item = {
    entityType: 'issue' as const,
    localId: 'local-conflict',
    localVersion: 1,
    fields: {
      teamId: TEAM,
      identifier: 'DCL-1',
      title: '本地同名编号事项',
      state: 'todo',
      priority: 'high',
    },
  };
  const payload = { clientId: 'pc-conflict', teamId: TEAM, items: [item] };
  const preview = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/preview',
    headers,
    payload,
  });
  const previewBody = preview.json() as {
    previewToken: string;
    counts: Record<string, number>;
    items: Array<{ action: string; cloudId?: string }>;
  };
  assert.equal(previewBody.items[0]!.action, 'conflict');
  assert.equal(previewBody.items[0]!.cloudId, 'cloud-exists');

  const skipped = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/apply',
    headers,
    payload: { ...payload, previewToken: previewBody.previewToken },
  });
  const skippedBody = skipped.json() as { conflict: number; created: number };
  assert.equal(skippedBody.conflict, 1);
  assert.equal(skippedBody.created, 0);
  assert.equal(count(cloud.handle, 'issues'), 1);

  const keepLocal = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/import/apply',
    headers,
    payload: {
      ...payload,
      previewToken: previewBody.previewToken,
      resolutions: { 'local-conflict': 'local' },
    },
  });
  const keepLocalBody = keepLocal.json() as {
    created: number;
    results: Array<{ cloudId?: string; identifier?: string }>;
  };
  assert.equal(keepLocalBody.created, 1);
  assert.equal(count(cloud.handle, 'issues'), 2);
  const identifiers = (
    cloud.handle.sqlite
      .prepare('SELECT identifier FROM issues ORDER BY identifier')
      .all() as Array<{
      identifier: string;
    }>
  ).map((row) => row.identifier);
  assert.deepEqual(identifiers, ['DCL-1', 'DCL-1-2']);
});

test('push create 用本地 ID 幂等建单，后续 update 按映射落到云端 ID', async (t) => {
  const cloud = setup(t);
  const create = (id: string) => ({
    id,
    entityType: 'issue',
    entityId: 'local-push-1',
    op: 'create',
    fields: {
      teamId: TEAM,
      identifier: 'DCL-201',
      title: '离线新建',
      state: 'todo',
      priority: 'high',
    },
    baseVersion: 0,
    clientAt: '2026-01-01T00:00:01.000Z',
    deviceId: 'pc',
    clientId: 'pc-push',
  });

  const first = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: { clientId: 'pc-push', deviceId: 'pc', mutations: [create('create-1')] },
  });
  assert.equal(first.statusCode, 200, first.body);
  const firstBody = first.json() as {
    results: Array<{ ok: boolean; entityId: string; version: number }>;
  };
  assert.equal(firstBody.results[0]!.ok, true);
  const cloudId = firstBody.results[0]!.entityId;
  assert.notEqual(cloudId, 'local-push-1');
  assert.equal(count(cloud.handle, 'issues'), 1);

  // 新 mutation id 重放同一本地 ID：命中映射，返回同一云端 ID，不重复建。
  const second = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: { clientId: 'pc-push', deviceId: 'pc', mutations: [create('create-2')] },
  });
  const secondBody = second.json() as { results: Array<{ ok: boolean; entityId: string }> };
  assert.equal(secondBody.results[0]!.ok, true);
  assert.equal(secondBody.results[0]!.entityId, cloudId);
  assert.equal(count(cloud.handle, 'issues'), 1);

  const update = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'pc-push',
      deviceId: 'pc',
      mutations: [
        {
          id: 'update-1',
          entityType: 'issue',
          entityId: 'local-push-1',
          op: 'update',
          fields: { title: '本地更新' },
          baseVersion: 1,
          clientAt: '2026-01-01T00:00:02.000Z',
          deviceId: 'pc',
          clientId: 'pc-push',
        },
      ],
    },
  });
  assert.equal(update.statusCode, 200, update.body);
  const updateBody = update.json() as {
    results: Array<{ ok: boolean; entityId: string; version: number }>;
  };
  assert.equal(updateBody.results[0]!.ok, true);
  assert.equal(updateBody.results[0]!.entityId, cloudId);
  const row = cloud.handle.sqlite
    .prepare('SELECT title, version FROM issues WHERE id = ?')
    .get(cloudId) as {
    title: string;
    version: number;
  };
  assert.equal(row.title, '本地更新');
  assert.equal(row.version, 2);
});

test('手机 push 更新后，PC 列表接口立即返回新标题与版本', async (t) => {
  const cloud = setup(t);
  const now = '2026-01-01T00:00:00.000Z';
  cloud.handle.sqlite
    .prepare(
      `INSERT INTO issues
         (id, identifier, title, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version)
       VALUES ('issue-phone', 'DCL-9', 'PC 旧标题', 'todo', 'medium', 'user', 'u1', ?, ?, ?, 1)`,
    )
    .run(TEAM, now, now);

  const pushed = await cloud.app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'phone-1',
      deviceId: 'phone',
      mutations: [
        {
          id: 'phone-update-1',
          entityType: 'issue',
          entityId: 'issue-phone',
          op: 'update',
          fields: { title: '手机更新后的标题' },
          baseVersion: 1,
          clientAt: '2026-01-02T00:00:00.000Z',
          deviceId: 'phone',
          clientId: 'phone-1',
        },
      ],
    },
  });
  assert.equal(pushed.statusCode, 200, pushed.body);

  const list = await cloud.app.inject({
    method: 'GET',
    url: `/api/issues?teamId=${TEAM}&limit=100`,
    headers,
  });
  assert.equal(list.statusCode, 200, list.body);
  const listBody = list.json() as { items: Array<{ id: string; title: string; version: number }> };
  const row = listBody.items.find((item) => item.id === 'issue-phone');
  assert.ok(row, JSON.stringify(listBody.items));
  assert.equal(row!.title, '手机更新后的标题');
  assert.equal(row!.version, 2);

  const pull = await cloud.app.inject({ method: 'GET', url: '/api/sync/pull?cursor=0', headers });
  const pullBody = pull.json() as {
    changes: Array<{
      entityType: string;
      entityId: string;
      fields: Record<string, unknown>;
      version: number;
    }>;
  };
  const change = pullBody.changes.find((item) => item.entityId === 'issue-phone');
  assert.ok(change);
  assert.equal(change!.fields['title'], '手机更新后的标题');
  assert.equal(change!.version, 2);
});
