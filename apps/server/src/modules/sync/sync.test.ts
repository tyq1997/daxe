import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'sync-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

function setup(t: TestContext): { app: ReturnType<typeof buildApp>; handle: DbHandle } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-sync-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-1','Daex','DCL')").run();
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
  return { app, handle };
}

function addIssue(handle: DbHandle, id: string): void {
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version)
       VALUES (?, ?, '初始标题', 'todo', 'medium', 'user', 'u1', 'team-1', ?, ?, 1)`,
    )
    .run(id, id.toUpperCase(), now, now);
}

function mutation(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    entityType: 'issue',
    entityId: 'issue-1',
    op: 'update',
    fields: {},
    baseVersion: 1,
    clientAt: '2026-01-01T00:00:00.000Z',
    deviceId: 'dev-a',
    clientId: 'client-a',
    ...overrides,
  };
}

test('两客户端离线改同一 issue：不同字段合并、同字段 LWW + audit，结果确定', async (t) => {
  const { app, handle } = setup(t);
  addIssue(handle, 'issue-1');

  const push = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'c1',
      deviceId: 'd1',
      mutations: [
        mutation({ id: 'a-1', fields: { title: 'A 的标题', priority: 'high' }, clientAt: '2026-01-01T00:00:02.000Z', deviceId: 'dev-a' }),
        mutation({ id: 'b-1', fields: { title: 'B 的标题', description: 'B 的描述' }, clientAt: '2026-01-01T00:00:01.000Z', deviceId: 'dev-b' }),
      ],
    },
  });
  assert.equal(push.statusCode, 200, push.body);
  const body = push.json() as {
    applied: number;
    cursor: number;
    results: Array<{ conflicts: Array<{ field: string }> }>;
  };
  assert.equal(body.applied, 2);
  const row = handle.sqlite.prepare('SELECT title, description, priority, version FROM issues WHERE id = ?').get('issue-1') as {
    title: string;
    description: string;
    priority: string;
    version: number;
  };
  assert.equal(row.title, 'A 的标题', '同字段 LWW 取更晚的 clientAt');
  assert.equal(row.description, 'B 的描述', '不同字段合并保留');
  assert.equal(row.priority, 'high');
  assert.ok(body.results.some((item) => item.conflicts.some((conflict) => conflict.field === 'title')));

  const audit = handle.sqlite
    .prepare("SELECT COUNT(*) AS n FROM activities WHERE issue_id = 'issue-1' AND kind = 'issue.synced'")
    .get() as { n: number };
  assert.ok(audit.n >= 1);

  const pull = await app.inject({ method: 'GET', url: '/api/sync/pull?cursor=0', headers });
  const pulled = pull.json() as { changes: Array<{ seq: number; entityId: string }>; nextCursor: number };
  assert.equal(pulled.changes.length, 2);
  assert.equal(pulled.nextCursor, 2);
});

test('push 幂等：同一 mutation id 重放不重复写入/审计', async (t) => {
  const { app, handle } = setup(t);
  addIssue(handle, 'issue-1');
  const payload = {
    clientId: 'c1',
    deviceId: 'd1',
    mutations: [mutation({ id: 'same-1', fields: { title: '只写一次' }, clientAt: '2026-01-01T00:00:03.000Z' })],
  };
  const first = await app.inject({ method: 'POST', url: '/api/sync/push', headers, payload });
  const second = await app.inject({ method: 'POST', url: '/api/sync/push', headers, payload });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  const changes = handle.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_changes').get() as { n: number };
  assert.equal(changes.n, 1);
  const version = handle.sqlite.prepare('SELECT version FROM issues WHERE id = ?').get('issue-1') as { version: number };
  assert.equal(version.version, 2);
});

test('pull 增量：cursor 推进后只返回新变更', async (t) => {
  const { app, handle } = setup(t);
  addIssue(handle, 'issue-1');
  addIssue(handle, 'issue-2');
  const first = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: { clientId: 'c1', deviceId: 'd1', mutations: [mutation({ id: 'm1', fields: { title: '一' } })] },
  });
  const cursor = (first.json() as { cursor: number }).cursor;
  const second = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: { clientId: 'c1', deviceId: 'd1', mutations: [mutation({ id: 'm2', entityId: 'issue-2', fields: { title: '二' } })] },
  });
  assert.equal((second.json() as { cursor: number }).cursor, cursor + 1);

  const pull = await app.inject({ method: 'GET', url: `/api/sync/pull?cursor=${cursor}`, headers });
  const changes = (pull.json() as { changes: Array<{ entityId: string }> }).changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.entityId, 'issue-2');
});

/**
 * 1k mutations 的耗时上限：这个用例只验证「同步是批量的、不会退化成逐条往返」，
 * 不承担性能回归的兜底职责（那种基准另有 scripts/verify.mjs 的独立基准档）。
 *
 * 实测：本机空闲 3.3–17.5s（冷/热缓存与 Node 版本差异）；Daxe 自己并行跑 3–9 份
 * verify 时 9.5s。因此上限设为 30s —— 仍有 2 倍以上余量，而真正退化成逐条提交
 * （O(n) 往返）会到分钟级，仍会稳定失败。
 */
const BULK_SYNC_BUDGET_MS = 30_000;

test('1k mutations 批量同步不退化为逐条往返', async (t) => {
  const { app, handle } = setup(t);
  for (let i = 0; i < 1000; i += 1) addIssue(handle, `issue-${i}`);
  const mutations = Array.from({ length: 1000 }, (_, i) =>
    mutation({
      id: `bulk-${i}`,
      entityId: `issue-${i}`,
      fields: { title: `批量 ${i}` },
      clientAt: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      deviceId: `dev-${i % 10}`,
    }),
  );
  const started = performance.now();
  const push = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: { clientId: 'bulk', deviceId: 'dev-0', mutations },
  });
  const elapsed = performance.now() - started;
  assert.equal(push.statusCode, 200, push.body);
  assert.equal((push.json() as { applied: number }).applied, 1000);
  assert.ok(elapsed < BULK_SYNC_BUDGET_MS,
    `1k mutations 耗时 ${elapsed.toFixed(0)}ms（上限 ${BULK_SYNC_BUDGET_MS}ms）`);
});

test('在线改 A 后离线旧值到达：基线阻止覆盖，记 field 冲突', async (t) => {
  const { app, handle } = setup(t);
  addIssue(handle, 'issue-1');
  // 模拟在线编辑（走 IssueService，会写 activities；无 sync_field_versions 行）。
  const online = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-1',
    headers,
    payload: { version: 1, title: '在线新标题' },
  });
  assert.equal(online.statusCode, 200, online.body);

  const push = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'offline-client',
      deviceId: 'dev-old',
      mutations: [
        mutation({
          id: 'stale-1',
          fields: { title: '离线旧标题' },
          clientAt: '2026-01-01T00:00:00.000Z',
          deviceId: 'dev-old',
          clientId: 'offline-client',
        }),
      ],
    },
  });
  assert.equal(push.statusCode, 200, push.body);
  const body = push.json() as {
    results: Array<{ ok: boolean; accepted: string[]; conflicts: Array<{ field: string; winner: string }> }>;
  };
  assert.equal(body.results[0]?.ok, true);
  assert.deepEqual(body.results[0]?.accepted, []);
  assert.equal(body.results[0]?.conflicts[0]?.field, 'title');
  assert.equal(body.results[0]?.conflicts[0]?.winner, 'existing');
  const row = handle.sqlite.prepare('SELECT title FROM issues WHERE id = ?').get('issue-1') as { title: string };
  assert.equal(row.title, '在线新标题', '旧离线值不能覆盖在线新值');
});

test('mutation id 按 client 作用域：两个客户端同 id 不同实体各自生效', async (t) => {
  const { app, handle } = setup(t);
  addIssue(handle, 'issue-1');
  addIssue(handle, 'issue-2');

  const first = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'client-a',
      deviceId: 'd1',
      mutations: [mutation({ id: 'same-id', entityId: 'issue-1', fields: { title: 'A 写' }, clientId: 'client-a' })],
    },
  });
  const second = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'client-b',
      deviceId: 'd2',
      mutations: [mutation({ id: 'same-id', entityId: 'issue-2', fields: { title: 'B 写' }, clientId: 'client-b' })],
    },
  });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal((first.json() as { applied: number }).applied, 1);
  assert.equal((second.json() as { applied: number }).applied, 1, '不能复用另一个 client 的缓存');
  const t1 = handle.sqlite.prepare('SELECT title FROM issues WHERE id = ?').get('issue-1') as { title: string };
  const t2 = handle.sqlite.prepare('SELECT title FROM issues WHERE id = ?').get('issue-2') as { title: string };
  assert.equal(t1.title, 'A 写');
  assert.equal(t2.title, 'B 写');
});

test('单条 mutation 事务：中途中止时 issue/版本/变更日志全部回滚，重放成功后只生效一次', async (t) => {
  const { app, handle } = setup(t);
  addIssue(handle, 'issue-1');
  handle.sqlite
    .prepare(
      `CREATE TRIGGER fail_sync BEFORE INSERT ON activities
       WHEN NEW.issue_id = 'issue-1' AND NEW.kind = 'issue.synced'
       BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    )
    .run();

  const push = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'c1',
      deviceId: 'd1',
      mutations: [mutation({ id: 'tx-1', fields: { title: '事务标题' }, clientAt: '2026-01-01T00:00:09.000Z' })],
    },
  });
  const body = push.json() as { applied: number; results: Array<{ ok: boolean }> };
  assert.equal(body.results[0]?.ok, false);
  const afterFail = handle.sqlite.prepare('SELECT title, version FROM issues WHERE id = ?').get('issue-1') as {
    title: string;
    version: number;
  };
  assert.equal(afterFail.title, '初始标题', 'update 必须回滚');
  assert.equal(afterFail.version, 1);
  assert.equal((handle.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_changes').get() as { n: number }).n, 0);

  handle.sqlite.prepare("DROP TRIGGER fail_sync").run();
  const retry = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'c1',
      deviceId: 'd1',
      mutations: [mutation({ id: 'tx-1', fields: { title: '事务标题' }, clientAt: '2026-01-01T00:00:09.000Z' })],
    },
  });
  assert.equal((retry.json() as { applied: number }).applied, 1);
  assert.equal((handle.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_changes').get() as { n: number }).n, 1);
  const done = handle.sqlite.prepare('SELECT title, version FROM issues WHERE id = ?').get('issue-1') as {
    title: string;
    version: number;
  };
  assert.equal(done.title, '事务标题');
  assert.equal(done.version, 2);
});

test('camelCase 字段映射：assignee/project/dueAt 写入 snake_case 列并成功返回', async (t) => {
  const { app, handle } = setup(t);
  addIssue(handle, 'issue-1');
  handle.sqlite.prepare("INSERT INTO projects (id,name,slug) VALUES ('project-1','P','p1')").run();
  handle.sqlite.prepare("INSERT INTO milestones (id,project_id,name) VALUES ('milestone-1','project-1','M1')").run();

  const push = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'c1',
      deviceId: 'd1',
      mutations: [
        mutation({
          id: 'camel-1',
          fields: {
            assigneeType: 'agent',
            assigneeId: 'agent-1',
            projectId: 'project-1',
            milestoneId: 'milestone-1',
            parentId: 'issue-1',
            dueAt: '2026-12-01T00:00:00.000Z',
          },
          clientAt: '2026-01-01T00:00:05.000Z',
        }),
      ],
    },
  });
  assert.equal(push.statusCode, 200, push.body);
  const body = push.json() as { applied: number; results: Array<{ ok: boolean; error?: string }> };
  assert.equal(body.applied, 1, JSON.stringify(body.results));
  assert.equal(body.results[0]?.ok, true, body.results[0]?.error);

  const row = handle.sqlite
    .prepare(
      'SELECT assignee_type, assignee_id, project_id, milestone_id, parent_id, due_at FROM issues WHERE id = ?',
    )
    .get('issue-1') as Record<string, string>;
  assert.equal(row['assignee_type'], 'agent');
  assert.equal(row['assignee_id'], 'agent-1');
  assert.equal(row['project_id'], 'project-1');
  assert.equal(row['milestone_id'], 'milestone-1');
  assert.equal(row['parent_id'], 'issue-1');
  assert.equal(row['due_at'], '2026-12-01T00:00:00.000Z');
});

test('pull 支持 team 过滤：多团队时只返回指定 team 的变更', async (t) => {
  const { app, handle } = setup(t);
  addIssue(handle, 'issue-1');
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-2','Other','OTH')").run();
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, created_at, updated_at, version)
       VALUES ('issue-2', 'ISSUE-2', '初始', 'todo', 'medium', 'user', 'u1', 'team-2', ?, ?, 1)`,
    )
    .run(now, now);

  await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers,
    payload: {
      clientId: 'c1',
      deviceId: 'd1',
      mutations: [
        mutation({ id: 'team1-m', entityId: 'issue-1', fields: { title: '团队一' }, clientAt: '2026-01-01T00:00:01.000Z' }),
        mutation({ id: 'team2-m', entityId: 'issue-2', fields: { title: '团队二' }, clientAt: '2026-01-01T00:00:02.000Z' }),
      ],
    },
  });

  const all = await app.inject({ method: 'GET', url: '/api/sync/pull?cursor=0', headers });
  assert.equal((all.json() as { changes: unknown[] }).changes.length, 2);

  const filtered = await app.inject({ method: 'GET', url: '/api/sync/pull?cursor=0&team=team-2', headers });
  const changes = (filtered.json() as { changes: Array<{ entityId: string }> }).changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.entityId, 'issue-2');
});
