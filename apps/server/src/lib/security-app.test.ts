import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../app.ts';
import { closeDatabase, openDatabase } from '../db/client.ts';
import { migrateDatabase } from '../db/migrate.ts';
import { createAgentExecutor } from '../modules/runs/executor.ts';
import { SecurityError } from './security.ts';

const AUTH = 'sec-token';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'daex-sec-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id, name, key) values ('team-s','S','DCL')").run();
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: join(dir, 'daex.db') } });
  return { handle, app, dir };
}

test('app 级：所有响应带 CSP/frame-ancestors 安全头', async () => {
  const { handle, app, dir } = setup();
  try {
    const response = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-security-policy'] as string, /default-src 'self'/);
    assert.match(response.headers['content-security-policy'] as string, /frame-ancestors 'none'/);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
  } finally {
    await app.close();
    closeDatabase(handle);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows 句柄延迟 */ }
  }
});

test('app 级：跨站写请求 403（Origin/CSRF 校验真正挂载）', async () => {
  const { handle, app, dir } = setup();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: {
        'x-daex-token': AUTH,
        'content-type': 'application/json',
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      payload: { teamId: 'team-s', title: 'csrf' },
    });
    assert.equal(response.statusCode, 403);
    assert.equal((response.json() as { error?: { code?: string } }).error?.code, 'CSRF_ORIGIN');
  } finally {
    await app.close();
    closeDatabase(handle);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows 句柄延迟 */ }
  }
});

test('真实执行器：命令含 shell 元字符时拒绝执行（safeCommandSpec 已接入）', async () => {
  const { handle, dir } = setup();
  try {
    handle.sqlite
      .prepare(
        "insert into agents (id, name, status, capabilities, scope_project_ids, max_concurrent_runs, adapter_type, command) values ('a1','A','offline','[]','[]',1,'claude','claude\nrm -rf /')",
      )
      .run();
    const executor = createAgentExecutor(handle);
    await assert.rejects(
      () =>
        executor({
          runId: 'r1',
          agentId: 'a1',
          prompt: 'x',
          workdir: dir,
          emit: () => undefined,
          heartbeat: () => undefined,
          signal: new AbortController().signal,
        } as never),
      (error: unknown) => error instanceof SecurityError,
    );
  } finally {
    closeDatabase(handle);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows 句柄延迟 */ }
  }
});