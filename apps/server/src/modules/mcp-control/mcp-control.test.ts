import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { registerMcpControlRoutes } from './routes.ts';
import { McpControlStore } from './store.ts';

const AUTH = 'mcp-token';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-mcp-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* Windows WAL 句柄未释放时忽略 */ } });
  return dir;
}

test('MCP 审计：POST 写 mcp_audit_log，GET 可按 runId 查询', async (t) => {
  const dir = tempDir(t);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: join(dir, 'daex.db') },
  });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const created = await app.inject({
    method: 'POST',
    url: '/api/audit',
    headers,
    payload: {
      runId: 'run-1',
      tool: 'start_run',
      decision: 'allowed',
      actor: 'mcp-test',
      detail: { issueId: 'i1' },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().tool, 'start_run');

  const listed = await app.inject({
    method: 'GET',
    url: '/api/audit?runId=run-1',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().items.length, 1);
  assert.equal(listed.json().items[0].actor, 'mcp-test');
  assert.deepEqual(listed.json().items[0].detail, { issueId: 'i1' });
});

test('幂等缓存超过 TTL 后允许重新执行（不永久去重）', (t) => {
  const dir = tempDir(t);
  const handle = openDatabase(join(dir, 'daex.db'));
  t.after(() => closeDatabase(handle));
  migrateDatabase(handle);
  const store = new McpControlStore(handle);
  assert.equal(store.beginIdempotency('k-ttl', 'POST', '/api/issues'), null);
  store.completeIdempotency('k-ttl', 201, '{"id":"i1"}');
  assert.deepEqual(store.beginIdempotency('k-ttl', 'POST', '/api/issues'), {
    status: 201,
    body: '{"id":"i1"}',
  });
  handle.sqlite
    .prepare('update idempotency_keys set created_at = ? where key = ?')
    .run(new Date(Date.now() - McpControlStore.COMPLETED_TTL_MS - 1_000).toISOString(), 'k-ttl');
  assert.equal(store.beginIdempotency('k-ttl', 'POST', '/api/issues'), null);
});

test('Idempotency-Key：重复写请求回放首次响应，不重复写审计', async (t) => {
  const dir = tempDir(t);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: join(dir, 'daex.db') },
  });
  t.after(async () => app.close());
  const headers = {
    'x-daex-token': AUTH,
    'content-type': 'application/json',
    'idempotency-key': 'idem-mcp-1',
  };
  const payload = { tool: 'create_issue', decision: 'allowed', actor: 'mcp-test' };

  const first = await app.inject({ method: 'POST', url: '/api/audit', headers, payload });
  const second = await app.inject({ method: 'POST', url: '/api/audit', headers, payload });
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.json().id, first.json().id, '应回放首次响应');

  const listed = await app.inject({
    method: 'GET',
    url: '/api/audit?limit=10',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(listed.json().items.length, 1, '幂等重试不应写第二条');
});

test('幂等键：handler 抛 5xx 后占位被清理，同 key 重试能真正执行', async (t) => {
  const dir = tempDir(t);
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  t.after(() => {
    try {
      closeDatabase(handle);
    } catch {
      // 忽略关闭失败
    }
  });
  const app = Fastify({ logger: false });
  registerMcpControlRoutes(app, { db: () => handle, store: () => new McpControlStore(handle) });
  let attempts = 0;
  app.post('/api/boom', async () => {
    attempts += 1;
    throw new Error('boom');
  });
  app.post('/api/ok', async () => ({ ok: true, at: Date.now() }));
  t.after(async () => {
    await app.close();
  });

  const headers = { 'idempotency-key': 'retry-after-500' };
  const first = await app.inject({ method: 'POST', url: '/api/boom', headers, payload: {} });
  assert.equal(first.statusCode, 500, first.body);
  const second = await app.inject({ method: 'POST', url: '/api/boom', headers, payload: {} });
  assert.equal(second.statusCode, 500, second.body);
  assert.equal(attempts, 2, '5xx 后同一 key 必须能重试，而不是 409/回放 500');

  // 成功响应仍会被缓存回放
  const ok1 = await app.inject({
    method: 'POST',
    url: '/api/ok',
    headers: { 'idempotency-key': 'ok-key' },
    payload: {},
  });
  const ok2 = await app.inject({
    method: 'POST',
    url: '/api/ok',
    headers: { 'idempotency-key': 'ok-key' },
    payload: {},
  });
  assert.equal(ok1.statusCode, 200);
  assert.deepEqual(ok1.json(), ok2.json(), '成功后重试用缓存响应');
});
