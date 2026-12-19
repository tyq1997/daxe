import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'wizard-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

function setup(t: TestContext): { app: ReturnType<typeof buildApp>; handle: DbHandle } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-wizard-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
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

test('本机探测：GET /api/agents/probe 返回 7 类状态（missing/ok 均明确）', async (t) => {
  const { app } = setup(t);
  const res = await app.inject({ method: 'GET', url: '/api/agents/probe', headers });
  assert.equal(res.statusCode, 200, res.body);
  const items = (res.json() as { items: Array<{ kind: string; status: string }> }).items;
  assert.equal(items.length, 7);
  assert.ok(items.some((item) => item.kind === 'antigravity'), '应包含 antigravity 探针');
  assert.ok(items.every((item) => ['ok', 'missing', 'logged-out', 'timeout', 'error'].includes(item.status)));
});

test('真实创建：向导载荷（command/args 或 coze env）被 POST /api/agents 接受', async (t) => {
  const { app } = setup(t);
  const dsh = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers,
    payload: { name: '本机 DSH', adapterType: 'dsh', command: 'dsh', args: [], enabled: true },
  });
  assert.equal(dsh.statusCode, 201, dsh.body);
  assert.equal((dsh.json() as { command: string }).command, 'dsh');

});
