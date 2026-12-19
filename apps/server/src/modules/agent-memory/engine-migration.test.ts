import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp, type BuildAppOptions } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import {
  COMMON_MEMORY_WORKSPACE,
  memoryDigest,
  memorySessionId,
  personalMemoryWorkspace,
} from './backend.ts';
import type {
  HonchoMigrationSource,
  HonchoMigrationSourceFactory,
  HonchoSourceMessage,
  HonchoSourceSession,
} from './migrate.ts';
import { createHonchoSdkSourceFactory } from './migrate.ts';
import { SqliteMemoryBackend } from './sqlite-memory.ts';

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

/** 最小 Honcho SDK mock：只处理 peer/session addMessages 与 search。 */
async function startHonchoMock() {
  const requests: string[] = [];
  const stored = new Map<string, unknown[]>();
  const server = createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url ?? ''}`);
    if (request.method === 'GET' && request.url?.includes('/health')) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
      messages?: Array<{ content: string; peer_id?: string; peerId?: string }>;
      [key: string]: unknown;
    };
    const parts = request.url?.split(/[/?]/) ?? [];
    const resource = parts.at(-1);
    let output: unknown = { id: body.id ?? 'mock-id' };
    if (resource === 'messages') {
      output = (body.messages ?? []).map((message) => ({
        id: 'honcho-memory-1',
        session_id: parts[5],
        workspace_id: parts[3],
        content: message.content,
        peer_id: message.peer_id ?? message.peerId ?? 'mock-peer',
        created_at: new Date().toISOString(),
        token_count: 5,
        metadata: {},
      }));
      const workspace = parts[3] ?? '';
      stored.set(workspace, [...(stored.get(workspace) ?? []), ...(output as unknown[])]);
    } else if (resource === 'search') {
      output = stored.get(parts[3] ?? '') ?? [];
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(output));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    stored,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

test('TAN-11226 默认 builtin：无任何 Honcho 进程即可执行 MCP save/search，健康检查显示内置引擎在线', async (t) => {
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
  const content = 'TAN-11226 内置记忆无需 Honcho 进程即可写入';
  const saved = await mcp.call('save_team_memory', { content });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().result.isError, undefined, saved.body);
  const savedPayload = JSON.parse(saved.json().result.content[0].text) as { session: string };
  assert.ok(savedPayload.session.startsWith('daxe-'));

  const found = await mcp.call('search_team_memory', { query: '内置记忆 Honcho' });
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

test('TAN-11226 配置切换 builtin ↔ honcho 正常生效且密钥只返回掩码', async (t) => {
  const fixture = await setup(t);
  const { handle, get, put, post } = fixture;
  const honcho = await startHonchoMock();
  t.after(honcho.close);
  const worker = await createWorker(fixture);
  const mcp = mcpCall(fixture, worker);
  assert.equal((await mcp.initialize()).statusCode, 200);

  // 默认 builtin 写入一条记忆。
  assert.equal((await mcp.call('save_team_memory', { content: '内置路径的基础记忆' })).statusCode, 200);

  const secretKey = 'sk-honcho-secret-12345678';
  const embedKey = 'sk-embed-secret-aaaa4321';
  const switched = await put('/api/agent-memory/engine-config', {
    teamId,
    backend: 'honcho',
    honcho: { baseUrl: honcho.url, apiKey: secretKey },
    embedding: { baseUrl: 'https://embed.example.test/v1', model: 'text-embedding-test', apiKey: embedKey },
    deriver: { enabled: false, batchThreshold: 7, cooldownMs: 120_000 },
  });
  assert.equal(switched.statusCode, 200, switched.body);
  assert.equal(switched.json().backend, 'honcho');
  assert.equal(switched.json().stored, true);
  assert.equal(switched.json().honcho.apiKey.configured, true);
  assert.match(switched.json().honcho.apiKey.masked, /5678$/);
  assert.equal(switched.json().embedding.model, 'text-embedding-test');
  assert.equal(switched.json().deriver.enabled, false);
  assert.equal(switched.json().deriver.batchThreshold, 7);
  assert.equal(switched.json().deriver.cooldownMs, 120_000);
  assert.ok(!switched.body.includes(secretKey), 'GET/PUT 不回传 Honcho 明文密钥');
  assert.ok(!switched.body.includes(embedKey), 'GET/PUT 不回传 Embedding 明文密钥');

  const statusHoncho = await get(`/api/agent-memory/status?teamId=${teamId}`);
  assert.equal(statusHoncho.json().engine, 'honcho');
  assert.equal(statusHoncho.json().configured, true);

  // honcho 模式下 REST 记忆请求确实发往外置 Honcho。
  const remembered = await post('/api/agent-memory/remember', { teamId, content: '外置 Honcho 路径的记忆' });
  assert.equal(remembered.statusCode, 201, remembered.body);
  assert.ok(honcho.requests.some((line) => line.includes('/messages')), 'Honcho 收到写入请求');
  assert.ok(!(handle.sqlite.prepare('SELECT 1 FROM memory_entries WHERE content = ?').get('外置 Honcho 路径的记忆')));
  const foundHoncho = await post('/api/agent-memory/search', { teamId, query: '外置 Honcho' });
  assert.equal(foundHoncho.statusCode, 200, foundHoncho.body);
  assert.ok(foundHoncho.json().items.some((item: { content: string }) => item.content === '外置 Honcho 路径的记忆'));

  // 切回 builtin：MCP 立即走 SQLite，且不再向 Honcho 发请求。
  const before = honcho.requests.length;
  const back = await put('/api/agent-memory/engine-config', { teamId, backend: 'builtin' });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal(back.json().backend, 'builtin');
  assert.equal(back.json().honcho.apiKey.configured, true, '切换模式不清空已保存的外置 Honcho 配置');
  const statusBuiltin = await get(`/api/agent-memory/status?teamId=${teamId}`);
  assert.equal(statusBuiltin.json().engine, 'sqlite-fts5');
  assert.equal(statusBuiltin.json().message, '内置轻量记忆引擎 · 在线');

  const saved = await mcp.call('save_team_memory', { content: '切回内置后的 SQLite 记忆' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().result.isError, undefined, saved.body);
  const found = await mcp.call('search_team_memory', { query: '切回内置 SQLite' });
  const payload = JSON.parse(found.json().result.content[0].text) as { items: Array<{ content: string }> };
  assert.ok(payload.items.some((item) => item.content === '切回内置后的 SQLite 记忆'));
  assert.equal(honcho.requests.length, before, 'builtin 模式不再访问 Honcho');

  const persisted = await get(`/api/agent-memory/engine-config?teamId=${teamId}`);
  assert.equal(persisted.json().backend, 'builtin');
  assert.equal(persisted.json().deriver.enabled, false);
});

function mockMigrationSource(): HonchoMigrationSourceFactory {
  const teamShared = memorySessionId({ teamId, userId: 'local-user', shared: true });
  const teamProject = memorySessionId({ teamId, userId: 'local-user', projectId, shared: true });
  const personalWorkspace = personalMemoryWorkspace('local-user');
  assert.equal(personalWorkspace, COMMON_MEMORY_WORKSPACE);
  const personalDefault = memorySessionId({ teamId: personalWorkspace, userId: 'local-user' });

  const data = new Map<string, Array<{ session: HonchoSourceSession; messages: HonchoSourceMessage[] }>>();
  data.set(teamId, [
    {
      session: { id: teamShared },
      messages: [
        { id: 'm1', content: '团队共享 alpha 协议', createdAt: '2026-01-01T00:00:00.000Z', peerId: 'agent:a' },
        {
          id: 'm2', content: '团队共享 beta 交接', createdAt: '2026-01-02T00:00:00.000Z', peerId: 'agent:b',
          metadata: { fileName: 'handoff.md' },
        },
      ],
    },
    {
      session: { id: teamProject },
      messages: [{ id: 'p1', content: '项目专属 gamma 设计', createdAt: '2026-01-03T00:00:00.000Z', peerId: 'agent:a' }],
    },
    {
      session: { id: 'daxe-shared-memory' },
      messages: [{ id: 'legacy-1', content: '旧版共享 legacy 记忆', createdAt: '2025-12-01T00:00:00.000Z' }],
    },
    {
      session: { id: 'import-old-1' },
      messages: [{
        id: 'imp-1', content: '旧导入文档 delta', createdAt: '2026-01-04T00:00:00.000Z',
        metadata: { daxeImportScope: teamShared, importKey: 'doc-1', importRevision: 'rev1', fileName: 'old-doc.md' },
      }],
    },
  ]);
  data.set(personalWorkspace, [
    {
      session: { id: personalDefault },
      messages: [{ id: 'u1', content: '个人私有 epsilon 偏好', createdAt: '2026-01-05T00:00:00.000Z', peerId: 'user:local-user' }],
    },
  ]);
  const factory: HonchoMigrationSourceFactory = (workspaceKey: string): HonchoMigrationSource => {
    const sessions = data.get(workspaceKey) ?? [];
    return {
      listSessions: async () => sessions.map((item) => item.session),
      listMessages: async (sessionId: string) =>
        sessions.find((item) => item.session.id === sessionId)?.messages ?? [],
    };
  };
  return factory;
}

test('TAN-11226 migrateHonchoToSqlite 全量导入、搜索可查，重复执行幂等且成功切回 builtin', async (t) => {
  const fixture = await setup(t, { memoryEngine: { honchoSource: mockMigrationSource() } });
  const { handle, get, put, post } = fixture;

  // 迁移前处于 honcho 模式。
  const before = await put('/api/agent-memory/engine-config', { teamId, backend: 'honcho' });
  assert.equal(before.statusCode, 200, before.body);
  assert.equal((await get(`/api/agent-memory/status?teamId=${teamId}`)).json().engine, 'honcho');

  const first = await post('/api/agent-memory/migrate-from-honcho', { teamId });
  assert.equal(first.statusCode, 200, first.body);
  const stats = first.json() as {
    ok: boolean; switchedToBuiltin: boolean; workspacesScanned: number; sessionsScanned: number;
    sessionsMigrated: number; messagesScanned: number; messagesMigrated: number;
    duplicatesSkipped: number; unmappedSessions: number; durationMs: number;
  };
  assert.equal(stats.ok, true);
  assert.equal(stats.switchedToBuiltin, true);
  assert.equal(stats.workspacesScanned, 2);
  assert.equal(stats.sessionsScanned, 5);
  assert.equal(stats.sessionsMigrated, 5);
  assert.equal(stats.messagesScanned, 6);
  assert.equal(stats.messagesMigrated, 6);
  assert.equal(stats.duplicatesSkipped, 0);
  assert.equal(stats.unmappedSessions, 0);
  assert.ok(stats.durationMs >= 0);
  const after = await get(`/api/agent-memory/engine-config?teamId=${teamId}`);
  assert.equal(after.json().backend, 'builtin', '迁移成功后自动切回 builtin');

  const countOf = (table: 'memory_entries' | 'memory_fts') =>
    (handle.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
  assert.equal(countOf('memory_entries'), 6);
  assert.equal(countOf('memory_fts'), 6);

  // 用真实 SqliteMemoryBackend 按作用域检索导入结果。
  const backend = new SqliteMemoryBackend(handle);
  t.after(() => backend.close());
  const sharedScope = { teamId, userId: 'local-user', shared: true };
  const teamHits = await backend.search(teamId, 'alpha', 10, sharedScope);
  assert.ok(teamHits.some((hit) => hit.content === '团队共享 alpha 协议'));
  const legacyHits = await backend.search(teamId, 'legacy', 10, sharedScope);
  assert.ok(legacyHits.some((hit) => hit.content === '旧版共享 legacy 记忆'), 'legacy session 归并到团队共享作用域可查');
  const importHits = await backend.search(teamId, 'delta', 10, sharedScope);
  assert.ok(importHits.some((hit) => hit.content === '旧导入文档 delta'), 'import session 通过 daxeImportScope 可查');
  const projectHits = await backend.search(teamId, 'gamma', 10, { ...sharedScope, projectId });
  assert.ok(projectHits.some((hit) => hit.content === '项目专属 gamma 设计'));
  const personalHits = await backend.search(COMMON_MEMORY_WORKSPACE, 'epsilon', 10, {
    teamId: COMMON_MEMORY_WORKSPACE, userId: 'local-user',
  });
  assert.ok(personalHits.some((hit) => hit.content === '个人私有 epsilon 偏好'));

  const meta = handle.sqlite
    .prepare("SELECT metadata_json AS metadata FROM memory_entries WHERE content = ?")
    .get('团队共享 alpha 协议') as { metadata: string };
  const parsedMeta = JSON.parse(meta.metadata) as Record<string, unknown>;
  assert.equal(parsedMeta.migratedFrom, 'honcho');
  assert.equal(parsedMeta.honchoSessionId, memorySessionId({ teamId, userId: 'local-user', shared: true }));

  // 二次迁移：不新增任何行，重复项全部跳过。
  const second = await post('/api/agent-memory/migrate-from-honcho', { teamId });
  assert.equal(second.statusCode, 200, second.body);
  const again = second.json() as typeof stats;
  assert.equal(again.switchedToBuiltin, true);
  assert.equal(again.messagesScanned, 6);
  assert.equal(again.messagesMigrated, 0);
  assert.equal(again.duplicatesSkipped, 6);
  assert.equal(again.sessionsMigrated, 5);
  assert.equal(countOf('memory_entries'), 6, '重复执行不产生重复记录');
  assert.equal(countOf('memory_fts'), 6, '重复执行不产生重复 FTS 行');

  // 迁移切回 builtin 后，MCP 工具照常工作。
  const worker = await createWorker(fixture);
  const mcp = mcpCall(fixture, worker);
  assert.equal((await mcp.initialize()).statusCode, 200);
  const saved = await mcp.call('save_team_memory', { content: '迁移后的新增 SQLite 记忆' });
  assert.equal(saved.json().result.isError, undefined, saved.body);
  const found = await mcp.call('search_team_memory', { query: '迁移后 SQLite' });
  const payload = JSON.parse(found.json().result.content[0].text) as { items: Array<{ content: string }> };
  assert.ok(payload.items.some((item) => item.content === '迁移后的新增 SQLite 记忆'));
});

test('TAN-11226 真实 Honcho SDK 迁移源分页读取 sessions 与 messages', async (t) => {
  const workspaceId = `daxe-${memoryDigest(teamId)}`;
  // SDK 实际走 POST /sessions/list 与 /sessions/{id}/messages/list。
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: string };
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    let output: unknown = { id: body.id ?? 'mock', workspace_id: workspaceId, is_active: true,
      metadata: {}, configuration: {}, created_at: '2026-01-01T00:00:00.000Z' };
    if (path.endsWith('/sessions/list')) {
      output = {
        items: [
          { id: 'session-1', workspace_id: workspaceId, is_active: true, metadata: {}, configuration: {},
            created_at: '2026-01-01T00:00:00.000Z' },
          { id: 'session-2', workspace_id: workspaceId, is_active: true, metadata: {}, configuration: {},
            created_at: '2026-01-02T00:00:00.000Z' },
        ],
        page: 1, size: 100, total: 2, pages: 1,
      };
    } else if (/\/sessions\/[^/]+\/messages\/list$/.test(path)) {
      const sessionId = path.split('/')[5] ?? '';
      output = {
        items: sessionId === 'session-1'
          ? [
              { id: 'sdkm-1', content: 'SDK 迁移消息 一', peer_id: 'agent:a', session_id: sessionId,
                workspace_id: workspaceId, metadata: { fileName: 'one.md' }, created_at: '2026-01-01T00:00:00.000Z',
                token_count: 3 },
              { id: 'sdkm-2', content: 'SDK 迁移消息 二', peer_id: 'agent:b', session_id: sessionId,
                workspace_id: workspaceId, metadata: {}, created_at: '2026-01-02T00:00:00.000Z',
                token_count: 3 },
            ]
          : [],
        page: 1, size: 100, total: sessionId === 'session-1' ? 2 : 0, pages: 1,
      };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(output));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const factory = createHonchoSdkSourceFactory({
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: 'mock-key',
    workspacePrefix: 'daxe',
    timeoutMs: 5000,
  });
  const source = factory(teamId);
  const sessions = await source.listSessions();
  assert.deepEqual(sessions.map((session) => session.id), ['session-1', 'session-2']);
  const messages = await source.listMessages('session-1');
  assert.deepEqual(messages.map((message) => message.content), ['SDK 迁移消息 一', 'SDK 迁移消息 二']);
  assert.equal(messages[0]?.metadata?.['fileName'], 'one.md');
  assert.equal(messages[0]?.peerId, 'agent:a');
  assert.equal(messages[0]?.createdAt, '2026-01-01T00:00:00.000Z');
});
