import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp, type BuildAppOptions } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const teamId = 'team-dcl';
const projectId = 'project-e03';
const dashboard = { 'x-daex-token': 'test-dashboard-token' } as Record<string, string>;

interface Fixture {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  dir: string;
  post: (url: string, payload?: object, headers?: Record<string, string>) => Promise<InjectResult>;
  get: (url: string, headers?: Record<string, string>) => Promise<InjectResult>;
  put: (url: string, payload?: object, headers?: Record<string, string>) => Promise<InjectResult>;
  cleanup: () => Promise<void>;
}

type InjectResult = Awaited<ReturnType<ReturnType<typeof buildApp>['inject']>>;

async function setup(t: TestContext, extra: Partial<BuildAppOptions> = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-t11226-'));
  const path = join(dir, 'test.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  const now = new Date().toISOString();
  handle.sqlite.prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)').run(teamId, 'Daxe', 'DCL');
  handle.sqlite.prepare(
    "INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, 'local-user', 'owner', ?, ?)",
  ).run(teamId, now, now);
  handle.sqlite
    .prepare('INSERT INTO projects (id, name, slug, team_id) VALUES (?, ?, ?, ?)')
    .run(projectId, 'Engine', 'engine', teamId);
  const app = buildApp({
    dbHandle: handle,
    ...extra,
    env: {
      NODE_ENV: 'test',
      AUTH_TOKEN: 'test-dashboard-token',
      LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_DB_PATH: path,
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
    },
  });
  const post = (url: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'POST', url, headers, payload });
  const get = (url: string, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'GET', url, headers });
  const put = (url: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'PUT', url, headers, payload });
  const cleanup = async () => {
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  };
  t.after(cleanup);
  return { app, handle, dir, post, get, put, cleanup };
}

async function createWorker(fixture: Fixture, id = 'a'): Promise<Record<string, string>> {
  const created = await fixture.post('/api/agents', { id, name: `Agent ${id}`, teamId, adapterType: 'external' });
  assert.equal(created.statusCode, 201, created.body);
  const key = await fixture.post(`/api/agents/${id}/worker-key`);
  assert.equal(key.statusCode, 200, key.body);
  return { authorization: `Bearer ${key.json().token}`, accept: 'application/json, text/event-stream' };
}

function mcpCall(fixture: Fixture, headers: Record<string, string>) {
  const request = (method: string, params?: object) =>
    fixture.post('/api/agent-worker/mcp', {
      jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}),
    }, headers);
  return {
    initialize: () => request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    }),
    call: (name: string, args: object) => request('tools/call', { name, arguments: args }),
  };
}

test('TAN-11226 默认 builtin：执行 MCP save/search，健康检查显示内置引擎在线', async (t) => {
  const fixture = await setup(t);
  const { app, handle, get, post } = fixture;

  const config = await get(`/api/agent-memory/engine-config?teamId=${teamId}`);
  assert.equal(config.statusCode, 200, config.body);
  assert.equal(config.json().backend, 'builtin');
  assert.equal(config.json().stored, false);
  assert.equal(config.json().deriver.enabled, true);

  const status = await get(`/api/agent-memory/status?teamId=${teamId}`);
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().configured, true);
  assert.equal(status.json().engine, 'sqlite-fts5');
  assert.equal(status.json().message, '内置轻量记忆引擎 · 在线');

  const worker = await createWorker(fixture);
  const check = await post('/api/agents/a/memory/check');
  assert.equal(check.statusCode, 200, check.body);
  assert.equal(check.json().ok, true);
  assert.equal(check.json().engine, 'sqlite-fts5');
  assert.equal(check.json().message, '内置轻量记忆引擎 · 在线');
  assert.equal(check.json().connection.lastCheck.detail, '内置轻量记忆引擎 · 在线');

  const mcp = mcpCall(fixture, worker);
  const init = await mcp.initialize();
  assert.equal(init.statusCode, 200, init.body);
  const content = 'TAN-11226 内置记忆直接写入';
  const saved = await mcp.call('save_team_memory', { content });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().result.isError, undefined, saved.body);
  const savedPayload = JSON.parse(saved.json().result.content[0].text) as { session: string };
  assert.ok(savedPayload.session.startsWith('daxe-'));

  const found = await mcp.call('search_team_memory', { query: '内置记忆' });
  assert.equal(found.statusCode, 200, found.body);
  assert.equal(found.json().result.isError, undefined, found.body);
  const foundPayload = JSON.parse(found.json().result.content[0].text) as {
    items: Array<{ content: string }>;
  };
  assert.ok(foundPayload.items.some((item) => item.content === content), found.body);

  const entries = (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_entries').get() as { count: number }).count;
  const fts = (handle.sqlite.prepare('SELECT COUNT(*) AS count FROM memory_fts').get() as { count: number }).count;
  assert.ok(entries >= 1);
  assert.equal(fts, entries, '每条记忆同时写入 FTS5 索引');
  await app.close();
});

test('内置引擎只接受本地后端，更新配置保留记忆和 FTS 条目', async t => {
  const { put, get, handle } = await setup(t);
  const url = '/api/agent-memory/engine-config';
  const before = (handle.sqlite.prepare('SELECT count(*) AS n FROM memory_entries').get() as { n: number }).n;
  const updated = await put(url, { teamId, backend: 'builtin', deriver: { enabled: false }, embedding: { model: 'demo' } });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().backend, 'builtin');
  assert.equal(updated.json().embedding.model, 'demo');
  assert.equal((await put(url, { teamId, backend: 'external' })).statusCode, 400);
  assert.equal((await get(url + '?teamId=' + teamId)).json().deriver.enabled, false);
  assert.equal((handle.sqlite.prepare('SELECT count(*) AS n FROM memory_entries').get() as { n: number }).n, before);
});

test('引擎忽略旧环境变量，不访问旧服务，不为已移除的后端提供迁移接口', async t => {
  const { app, handle, post, put } = await setup(t);
  const { MemoryEngine } = await import('./memory-engine.ts');
  let calls = 0;
  const engine = new MemoryEngine({
    db: () => handle,
    env: { DAEX_HONCHO_BASE_URL: 'http://127.0.0.1:1', DAEX_HONCHO_API_KEY: 'dummy',
      DAEX_HONCHO_INJECT_CONTEXT: '1', DAEX_MEMORY_ENGINE: 'honcho' },
    fetchImpl: async () => { calls++; throw Error('Unexpected network request'); },
  });
  try {
    assert.equal(engine.status(teamId).engine, 'sqlite-fts5');
    assert.equal(engine.status(teamId).injectContext, false);
    await engine.remember(teamId, 'test', '本地检索');
    assert.ok((await engine.search(teamId, '本地检索')).length > 0);
    assert.equal(calls, 0);
    assert.equal((await put('/api/agent-memory/engine-config', { teamId, honcho: {} })).statusCode, 400);
    assert.equal((await post('/api/agent-memory/migrate-from-honcho', { teamId })).statusCode, 404);
  } finally {
    engine.close();
    await app.close();
  }
});
