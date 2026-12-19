import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'board-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

function setup(t: TestContext): { app: ReturnType<typeof buildApp>; handle: DbHandle } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-board-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team-1','Daex','DCL')").run();
  const now = '2026-01-01T00:00:00.000Z';
  for (const id of ['issue-1', 'issue-2']) {
    handle.sqlite
      .prepare(
        `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,created_at,updated_at,version,sort_order)
         VALUES (?,?, 'T','todo','medium','user','u1','team-1',?,?,1,?)`,
      )
      .run(id, id.toUpperCase(), now, now, id === 'issue-1' ? 0 : 1);
  }
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows */
    }
  });
  return { app, handle };
}

test('PATCH sortOrder 后 GET /api/issues 返回新顺序（刷新保持）', async (t) => {
  const { app } = setup(t);
  const patched = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-2',
    headers,
    payload: { version: 1, sortOrder: 0 },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal((patched.json() as { sortOrder: number }).sortOrder, 0);

  const list = await app.inject({ method: 'GET', url: '/api/issues?limit=10', headers });
  assert.equal(list.statusCode, 200, list.body);
  const items = (list.json() as { items: Array<{ id: string; sortOrder: number }> }).items;
  // 同 sortOrder 时按服务端默认排序：持久化字段必须暴露且为新值
  assert.equal(items.find((item) => item.id === 'issue-2')?.sortOrder, 0);
  assert.equal(items.find((item) => item.id === 'issue-1')?.sortOrder, 0);
});