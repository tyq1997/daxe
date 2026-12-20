import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

import { SqliteMemoryBackend } from './sqlite-memory.ts';
import { AppError } from '../../http/errors.ts';

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'daex-t11026-'));
  const path = join(dir, 'test.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  for (const [id, name, key] of [
    ['team-dcl', 'Daxe', 'DCL'],
    ['team-other', 'Other', 'OTH'],
  ] as const) {
    handle.sqlite.prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)').run(id, name, key);
    handle.sqlite
      .prepare(
        "INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, 'local-user', 'owner', datetime('now'), datetime('now'))",
      )
      .run(id);
  }
  const app = buildApp({
    dbHandle: handle,
    env: {
      NODE_ENV: 'test',
      AUTH_TOKEN: 'test-dashboard-token',
      LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_DB_PATH: path,
    },
  });
  const cleanup = async () => {
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  };
  const dashboard = { 'x-daex-token': 'test-dashboard-token' } as Record<string, string>;
  const writes = () => handle.sqlite.prepare("SELECT author FROM memory_entries WHERE author <> 'daxe-official'").all();
  return { app, handle, writes, dashboard, cleanup };
}

test('TAN-11026：添加 Agent 时绑定统一团队记忆，同团队两平台共享、跨团队隔离、断连停止访问', async (t) => {
  const { app, handle, writes, dashboard, cleanup } = await setup();
  t.after(cleanup);
  const post = (url: string, payload = {}, headers = dashboard as Record<string, string>) =>
    app.inject({ method: 'POST', url, headers, payload });
  const get = (url: string, headers = dashboard as Record<string, string>) =>
    app.inject({ method: 'GET', url, headers });

  // 两个平台（MCP 接入 / Daxe REST 代理接入）的同团队 Agent + 一个跨团队 Agent。
  for (const [id, name, teamId] of [
    ['a', 'Coze 平台', 'team-dcl'],
    ['b', 'OpenClaud 平台', 'team-dcl'],
    ['c', '其他团队平台', 'team-other'],
  ] as const) {
    const created = await post('/api/agents', { id, name, teamId, adapterType: 'external' });
    assert.equal(created.statusCode, 201, created.body);
  }

  // 添加时自动绑定：同一 Daxe Memory 服务/工作区，但每个 Agent 的来源身份不同。
  const mA = await get('/api/agents/a/memory');
  const mB = await get('/api/agents/b/memory');
  assert.equal(mA.statusCode, 200, mA.body);
  assert.equal(mB.statusCode, 200, mB.body);
  assert.equal(mA.json().state, 'connected');
  assert.equal(mA.json().workspace, mB.json().workspace, '同团队复用同一工作区映射');
  assert.match(mA.json().workspace, /^sqlite-memory-/);
  assert.notEqual(mA.json().sourceIdentity, mB.json().sourceIdentity, '每个 Agent 独立来源身份');
  assert.ok(!mB.body.includes('apiKey'));

  // 平台标识 + 显式绑定：来源身份包含平台，重绑不改变停用状态。
  handle.sqlite.prepare("UPDATE agents SET platform_id = 'coze' WHERE id = 'a'").run();
  handle.sqlite.prepare("UPDATE agents SET platform_id = 'openclaud' WHERE id = 'b'").run();
  const boundA = await post('/api/agents/a/memory/bind');
  const boundB = await post('/api/agents/b/memory/bind');
  assert.equal(boundA.json().sourceIdentity, 'coze:a');
  assert.equal(boundB.json().sourceIdentity, 'openclaud:b');

  const keyA = await post('/api/agents/a/worker-key');
  const keyB = await post('/api/agents/b/worker-key');
  const keyC = await post('/api/agents/c/worker-key');
  assert.equal(keyA.statusCode, 200, keyA.body);
  assert.equal(keyB.statusCode, 200, keyB.body);
  assert.equal(keyC.statusCode, 200, keyC.body);
  const a = { authorization: `Bearer ${keyA.json().token}` };
  const b = { authorization: `Bearer ${keyB.json().token}` };
  const c = { authorization: `Bearer ${keyC.json().token}` };

  // 平台 A 经 MCP 写入，平台 B 经 Daxe REST 代理读取：共享允许的记忆。
  const mcpHeaders = { ...a, accept: 'application/json, text/event-stream' };
  const mcp = (method: string, params?: object) =>
    post(
      '/api/agent-worker/mcp',
      { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
      mcpHeaders,
    );
  const init = await mcp('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.statusCode, 200, init.body);
  const saved = await mcp('tools/call', {
    name: 'save_team_memory',
    arguments: { content: '同团队共享记忆' },
  });
  assert.equal(saved.json().result.isError, undefined, saved.body);
  const shared = await post('/api/agent-worker/memory/search', { query: '共享' }, b);
  assert.equal(shared.statusCode, 200, shared.body);
  assert.ok(
    shared.json().items.some((item: { content: string }) => item.content === '同团队共享记忆'),
  );

  // 平台 B 也写入：两次写入来自不同 peer，身份可追溯。
  const savedByB = await post(
    '/api/agent-worker/memory/remember',
    { content: '另一平台的交接摘要' },
    b,
  );
  assert.equal(savedByB.statusCode, 200, savedByB.body);
  assert.equal(new Set((writes() as {author:string}[]).map(r => r.author)).size, 2, '同团队共享工作区但保留独立来源身份');

  // 跨团队隔离：另一个团队的 Agent 查不到允许的记忆。
  const separate = await post('/api/agent-worker/memory/search', { query: '共享' }, c);
  assert.equal(separate.statusCode, 200, separate.body);
  assert.deepEqual(separate.json().items, []);
  const mC = await get('/api/agents/c/memory');
  assert.notEqual(mC.json().workspace, mA.json().workspace, '跨团队工作区不同');

  // 停用后停止访问：REST 403、MCP isError，且不再向 Daxe Memory 发请求。
  const before = writes().length;
  const off = await post('/api/agents/a/memory/disconnect');
  assert.equal(off.json().state, 'disconnected');
  const denied = await post('/api/agent-worker/memory/search', { query: '共享' }, a);
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(denied.json().error.details.kind, 'disconnected');
  const deniedMcp = await mcp('tools/call', {
    name: 'save_team_memory',
    arguments: { content: '停用后不应写入' },
  });
  assert.equal(deniedMcp.json().result.isError, true);
  assert.match(deniedMcp.json().result.content[0].text, /停用/);
  assert.equal(writes().length, before, '断连后不再访问 Daxe Memory');
  assert.equal(
    (await post('/api/agent-worker/memory/search', { query: '共享' }, b)).statusCode,
    200,
    '停用只影响该 Agent，不影响同团队其他 Agent',
  );

  // 重连后恢复访问。
  const on = await post('/api/agents/a/memory/reconnect');
  assert.equal(on.json().state, 'connected');
  const restored = await post('/api/agent-worker/memory/search', { query: '共享' }, a);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.ok(
    restored.json().items.some((item: { content: string }) => item.content === '同团队共享记忆'),
  );

  // 团队漂移后旧绑定失效，避免跨团队放行。
  handle.sqlite.prepare("UPDATE agents SET team_id = 'team-other' WHERE id = 'a'").run();
  const drifted = await post('/api/agent-worker/memory/search', { query: '共享' }, a);
  assert.equal(drifted.statusCode, 403, drifted.body);
  assert.equal(drifted.json().error.details.kind, 'team-mismatch', '团队漂移后旧绑定失效');
  const driftedReconnect = await post('/api/agents/a/memory/reconnect');
  assert.equal(driftedReconnect.statusCode, 403, driftedReconnect.body);
  assert.equal(driftedReconnect.json().error.details.kind, 'team-mismatch');
});

test('TAN-11026：检测可区分成功、权限与超时，并落库检测结论', async (t) => {
  const { app, dashboard, cleanup } = await setup();
  t.after(cleanup);
  const post = (url: string, payload = {}) =>
    app.inject({ method: 'POST', url, headers: dashboard, payload });
  const get = (url: string) => app.inject({ method: 'GET', url, headers: dashboard });
  const created = await post('/api/agents', {
    id: 'probe',
    name: '探测 Agent',
    teamId: 'team-dcl',
    adapterType: 'external',
  });
  assert.equal(created.statusCode, 201, created.body);

  const ok = await post('/api/agents/probe/memory/check');
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().ok, true);
  assert.equal(ok.json().connection.lastCheck.status, 'ok');

  const check = t.mock.method(SqliteMemoryBackend.prototype, 'check', async () => { throw new AppError('FORBIDDEN', '拒绝访问', 403, { kind: 'permission' }); });
  const permission = await post('/api/agents/probe/memory/check');
  assert.equal(permission.statusCode, 403, permission.body);
  assert.equal(permission.json().error.code, 'FORBIDDEN');
  assert.equal(permission.json().error.details.kind, 'permission');
  assert.equal((await get('/api/agents/probe/memory')).json().lastCheck.status, 'permission');

  check.mock.mockImplementation(async () => { throw new AppError('INTERNAL', '查询超时', 504, { kind: 'timeout' }); });
  const timeout = await post('/api/agents/probe/memory/check');
  assert.equal(timeout.statusCode, 504, timeout.body);
  assert.equal(timeout.json().error.details.kind, 'timeout');
  assert.equal((await get('/api/agents/probe/memory')).json().lastCheck.status, 'timeout');

  assert.notEqual(permission.json().error.message, timeout.json().error.message);
  assert.notEqual(permission.statusCode, timeout.statusCode, '权限与超时可被平台区分');
});
