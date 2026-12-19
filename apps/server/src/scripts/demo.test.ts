import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../db/client.ts';
import { migrateDatabase } from '../db/migrate.ts';
import { DEMO_ISSUE_IDS, demoStatus, resetDemo, seedDemo } from './demo.ts';

function tempDb(t: TestContext): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-demo-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return handle;
}

test('seedDemo：写入示例项目 + 8 条 issue，其中至少一条指派给智能体', (t) => {
  const handle = tempDb(t);
  const status = seedDemo(handle);

  assert.equal(status.issueCount, 8, '应有 8 条示例 issue');
  assert.equal(status.seeded, true);
  assert.equal(status.hasAssignedAgent, true, '验收2：示例里至少一条已指派给 agent');
  assert.ok(status.assignedCount >= 1);

  const project = handle.sqlite
    .prepare("SELECT name FROM projects WHERE id = ?")
    .get(status.projectId) as { name: string } | undefined;
  assert.ok(project, '示例项目应存在');

  const ids = (handle.sqlite
    .prepare(`SELECT id FROM issues WHERE id IN (${DEMO_ISSUE_IDS.map(() => '?').join(',')})`)
    .all(...DEMO_ISSUE_IDS) as Array<{ id: string }>).map((row) => row.id);
  assert.equal(ids.length, 8);

  // 幂等：再 seed 一次不重复
  const again = seedDemo(handle);
  assert.equal(again.issueCount, 8);
});

test('resetDemo：删掉示例数据，不影响其它 issue；可再次 seed', (t) => {
  const handle = tempDb(t);
  seedDemo(handle);

  handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id)
       VALUES ('user-1', 'DCL-100', '用户自己的 issue', 'todo', 'medium', 'user', 'u1', 'team-daex')`,
    )
    .run();

  const result = resetDemo(handle);
  assert.equal(result.deletedIssues, 8, '只删 8 条示例 issue');
  assert.equal(result.deletedProject, 1);

  assert.equal(demoStatus(handle).seeded, false);
  const kept = handle.sqlite.prepare("SELECT COUNT(*) AS n FROM issues WHERE id = 'user-1'").get() as {
    n: number;
  };
  assert.equal(kept.n, 1, '用户数据不能被误删');

  const again = seedDemo(handle);
  assert.equal(again.issueCount, 8, '重置后可重新载入示例');
});

import { buildApp } from '../app.ts';

test('POST /api/onboarding/issue：没有团队时提示创建团队，不写入默认团队', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-onboard-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const app = buildApp({
    env: { AUTH_TOKEN: 'test-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放 */
    }
  });
  const headers = { 'x-daex-token': 'test-token', 'content-type': 'application/json' };

  const first = await app.inject({
    method: 'POST',
    url: '/api/onboarding/issue',
    headers,
    payload: { title: '接入后第一个任务' },
  });
  assert.equal(first.statusCode, 400, first.body);
  assert.match(first.json().error.message, /请先创建或加入团队/);

  const teams = handle.sqlite.prepare('SELECT COUNT(*) AS n FROM teams').get() as { n: number };
  assert.equal(teams.n, 0);

  const missing = await app.inject({ method: 'POST', url: '/api/onboarding/issue', headers, payload: {} });
  assert.equal(missing.statusCode, 400);
});

test('POST /api/onboarding/workspace：绝对路径持久化，相对路径 400', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-ws-api-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const wsFile = join(dir, 'workspace.json');
  const previous = process.env['DAEX_WORKSPACE_FILE'];
  process.env['DAEX_WORKSPACE_FILE'] = wsFile;
  t.after(() => {
    if (previous === undefined) delete process.env['DAEX_WORKSPACE_FILE'];
    else process.env['DAEX_WORKSPACE_FILE'] = previous;
  });
  const app = buildApp({
    env: { AUTH_TOKEN: 'test-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放 */
    }
  });
  const headers = { 'x-daex-token': 'test-token', 'content-type': 'application/json' };

  const ok = await app.inject({
    method: 'POST',
    url: '/api/onboarding/workspace',
    headers,
    payload: { path: dir },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  const stored = JSON.parse(readFileSync(wsFile, 'utf8')) as { path: string };
  assert.equal(stored.path, dir);

  const relative = await app.inject({
    method: 'POST',
    url: '/api/onboarding/workspace',
    headers,
    payload: { path: 'relative/path' },
  });
  assert.equal(relative.statusCode, 400, relative.body);
});
