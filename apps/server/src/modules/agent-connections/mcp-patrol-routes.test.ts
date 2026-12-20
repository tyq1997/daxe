import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { getActiveMcpPatrol, readManagedMcpConfig } from './mcp-patrol.ts';

const AUTH = 'mcp-patrol-token';

/**
 * TAN-11171 端到端：真实监听端口 + 真实 MCP 令牌，跑一次
 * initialize → notifications/initialized → tools/list，并验证接口分层输出。
 */
function fixture(t: TestContext): { dbPath: string; dshHome: string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-mcp-patrol-routes-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      /* Windows WAL 句柄未释放时忽略 */
    }
  });
  const dbPath = join(dir, 'daex.db');
  const dshHome = join(dir, 'dsh-home');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, status, adapter_type, enabled, scope, owner_user_id, team_id)
       VALUES ('agent-1', '本地 DSH', 'offline', 'dsh', 1, 'local', 'local-user', NULL)`,
    )
    .run();
  handle.sqlite
    .prepare(
      `INSERT INTO agent_connections (id, agent_id, session_key, state, probe_status, mcp_state)
       VALUES ('conn-1', 'agent-1', 'session-key', 'loaded', 'ready', 'unverified')`,
    )
    .run();
  closeDatabase(handle);
  return { dbPath, dshHome };
}

test('TAN-11171：接口输出分层健康，客户端回报后才转为正常，且不回传令牌', async (t) => {
  const { dbPath, dshHome } = fixture(t);
  const app = buildApp({
    env: {
      DAEX_DB_PATH: dbPath,
      AUTH_TOKEN: AUTH,
      NODE_ENV: 'development',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_ENABLE_LOCAL_MCP: '1',
      DSH_HOME: dshHome,
      LOG_LEVEL: 'silent',
    },
    // 真实握手；只把时钟/重试参数调短，避免测试等 5 分钟。
    mcpPatrol: { enabled: true, intervalMs: 60_000, retryBaseMs: 1_000 },
  });
  t.after(async () => { await app.close(); });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const headers = { 'x-daex-token': AUTH };
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, text: await response.text() };
  };

  // 1. 列表带上分层健康字段；此时应写好了本机受管配置。
  const listed = await call('GET', '/api/mcp/agents');
  assert.equal(listed.status, 200, listed.text);
  const listBody = JSON.parse(listed.text) as { items: Array<{ id: string; health: Record<string, unknown> }> };
  assert.equal(listBody.items.length, 1);
  const health = listBody.items[0]?.health;
  assert.ok(health, '智能体缺少分层健康字段');
  assert.ok(['healthy', 'repairing', 'awaiting_reload', 'failed', 'unverified'].includes(String(health?.state)));
  assert.ok('checkedAt' in health && 'nextRetryAt' in health && 'evidenceSource' in health && 'suggestedAction' in health);
  assert.ok('recovery' in listBody.items[0]!, 'M03 恢复状态应随列表返回');

  // 2. 手动批量检查：真实握手拿到工具，但没有客户端回报 → 尚未验证（不能因为端口通就正常）。
  const checked = await call('POST', '/api/mcp/agents/check', { ids: ['agent-1'] });
  assert.equal(checked.status, 200, checked.text);
  const checkedBody = JSON.parse(checked.text) as { items: Array<{ id: string; state: string; reason: string; evidenceSource: string; toolCount: number | null }> };
  assert.equal(checkedBody.items.length, 1);
  const snapshot = checkedBody.items[0]!;
  assert.equal(snapshot.id, 'agent-1');
  assert.equal(snapshot.state, 'unverified');
  assert.equal(snapshot.evidenceSource, 'server_handshake');
  assert.ok((snapshot.toolCount ?? 0) > 0, '握手应真实发现工具');
  assert.equal(snapshot.reason, 'no_client_evidence');

  // 使用本轮测试的受管凭据发起实际只读调用，不需要手工提交工具清单。
  const managed = readManagedMcpConfig('dsh', { env: { DSH_HOME: dshHome }, expectedEndpoint: base + '/api/mcp' });
  assert.ok(managed.token);
  const rpc = await fetch(base + '/api/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + managed.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_workspace_info', arguments: {} } }),
  });
  assert.equal(rpc.status, 200);
  assert.ok((await rpc.json() as { result?: { structuredContent?: unknown } }).result?.structuredContent);
  for (let i = 0; i < 80 && getActiveMcpPatrol(dbPath)?.snapshot('agent-1')?.state !== 'healthy'; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const verified = getActiveMcpPatrol(dbPath)?.snapshot('agent-1');
  assert.equal(verified?.evidenceSource, 'tool_call');
  assert.equal(verified?.state, 'healthy');
  assert.equal(verified?.toolCount, null);

  // 3. 客户端回报后才是正常，并记录工具数。
  const reported = await call('POST', '/api/mcp/agents/agent-1/evidence', {
    state: 'ready',
    toolCount: 46,
    detail: '原生客户端已加载',
  });
  assert.equal(reported.status, 200, reported.text);
  const reportedBody = JSON.parse(reported.text) as { state: string; evidenceSource: string; toolCount: number | null };
  assert.equal(reportedBody.state, 'healthy');
  assert.equal(reportedBody.evidenceSource, 'client_report');
  assert.equal(reportedBody.toolCount, 46);

  // 4. 列表与状态矩阵读取同一份结论。
  const after = JSON.parse((await call('GET', '/api/mcp/agents')).text) as { items: Array<{ health: { state: string; toolCount: number | null } }> };
  assert.equal(after.items[0]?.health.state, 'healthy');
  assert.equal(after.items[0]?.health.toolCount, 46);
  const matrix = await call('GET', '/api/agents/agent-1/health-matrix');
  assert.equal(matrix.status, 200, matrix.text);
  const mcpDimension = (JSON.parse(matrix.text) as { dimensions: Array<{ key: string; status: string; toolCount?: number | null; evidenceSource?: string | null }> })
    .dimensions.find((dimension) => dimension.key === 'mcpHealthy');
  assert.equal(mcpDimension?.status, 'ok');
  assert.equal(mcpDimension?.toolCount, 46);
  assert.equal(mcpDimension?.evidenceSource, 'client_report');

  // 5. 恢复入口（M03 预留）复用本机修复并立即复查。
  const recovered = await call('POST', '/api/mcp/agents/agent-1/recover', {});
  assert.equal(recovered.status, 200, recovered.text);
  const recoveredBody = JSON.parse(recovered.text) as {
    repairNote: string;
    state: string;
    recovery: { status: string; attempts: number; maxAttempts: number } | null;
  };
  assert.equal(typeof recoveredBody.repairNote, 'string');
  assert.equal(recoveredBody.state, 'healthy');
  assert.ok(recoveredBody.recovery, '恢复入口应返回 M03 恢复状态');
  assert.equal(recoveredBody.recovery?.status, 'recovered');
  assert.equal(recoveredBody.recovery?.maxAttempts, 3);

  // 6. 响应里不得出现配置中的真实令牌。
  const configPath = join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml');
  const config = readFileSync(configPath, 'utf8');
  const token = /Bearer\s+([^\s"']{8,})/.exec(config)?.[1];
  assert.ok(token, '受管配置应写入本机令牌');
  for (const text of [listed.text, checked.text, reported.text, after && JSON.stringify(after), matrix.text, recovered.text]) {
    assert.ok(!text.includes(token), '接口响应泄露了 MCP 令牌');
  }
});

test('TAN-11171：未启用 MCP 巡检时批量检查明确报错而不是假装成功', async (t) => {
  const { dbPath } = fixture(t);
  const app = buildApp({
    env: {
      DAEX_DB_PATH: dbPath,
      AUTH_TOKEN: AUTH,
      NODE_ENV: 'test',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_ENABLE_LOCAL_MCP: '1',
      LOG_LEVEL: 'silent',
    },
  });
  t.after(async () => { await app.close(); });
  const response = await app.inject({
    method: 'POST',
    url: '/api/mcp/agents/check',
    headers: { 'x-daex-token': AUTH },
    payload: { ids: ['agent-1'] },
  });
  assert.equal(response.statusCode, 400, response.body);
  assert.equal(response.json().error.code, 'VALIDATION_ERROR');
  // NODE_ENV=test 下列表仍给出稳定的“尚未巡检”基线。
  const listed = await app.inject({ method: 'GET', url: '/api/mcp/agents', headers: { 'x-daex-token': AUTH } });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().items[0].health.state, 'unverified');
  assert.equal(listed.json().items[0].health.evidenceSource, 'none');
});

test('TAN-11171：启动不等待慢客户端，首巡异步完成且退出清理共享实例', async (t) => {
  const { dbPath, dshHome } = fixture(t);
  const app = buildApp({
    env: {
      DAEX_DB_PATH: dbPath,
      AUTH_TOKEN: AUTH,
      NODE_ENV: 'development',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_ENABLE_LOCAL_MCP: '1',
      DSH_HOME: dshHome,
      LOG_LEVEL: 'silent',
    },
    mcpPatrol: {
      enabled: true,
      intervalMs: 60_000,
      retryBaseMs: 1_000,
      // 模拟慢客户端：握手 1.5s；启动监听不能等它。
      probe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return {
          ok: true,
          tools: ['get_workspace_info', 'search_issues', 'list_agents'],
          at: new Date().toISOString(),
        };
      },
    },
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await app.close();
  });
  const startedAt = Date.now();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const listenMs = Date.now() - startedAt;
  assert.ok(listenMs < 1_000, `服务就绪不应等待慢客户端，实际 ${listenMs}ms`);

  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  let health: { state?: string; checkedAt?: string | null; evidenceSource?: string } | undefined;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${base}/api/mcp/agents`, { headers: { 'x-daex-token': AUTH } });
    assert.equal(response.status, 200);
    health = (await response.json() as { items: Array<{ health?: typeof health }> }).items[0]?.health;
    if (health?.checkedAt) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(health?.checkedAt, '启动后的首轮巡检应异步完成');
  assert.equal(health?.state, 'unverified', '服务端握手通过也不能判正常');
  assert.equal(health?.evidenceSource, 'server_handshake');

  await app.close();
  closed = true;
  assert.equal(getActiveMcpPatrol(dbPath), undefined, '退出后应清理共享巡检实例');
});

test('TAN-11172：平台矩阵、工具清单、版本与乱序证据都由接口校验', async (t) => {
  const { dbPath, dshHome } = fixture(t);
  const handle = openDatabase(dbPath);
  handle.sqlite
    .prepare(
      `INSERT INTO agents (id, name, status, adapter_type, enabled, scope, owner_user_id, team_id, device_id)
     VALUES ('agent-remote', '远程 DSH', 'offline', 'dsh', 1, 'remote', 'local-user', NULL, 'device-1')`,
    )
    .run();
  closeDatabase(handle);

  const app = buildApp({
    env: {
      DAEX_DB_PATH: dbPath,
      AUTH_TOKEN: AUTH,
      NODE_ENV: 'development',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_ENABLE_LOCAL_MCP: '1',
      DSH_HOME: dshHome,
      LOG_LEVEL: 'silent',
    },
    mcpPatrol: { enabled: true, intervalMs: 60_000, retryBaseMs: 1_000 },
  });
  t.after(async () => {
    await app.close();
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  const platforms = await fetch(base + '/api/mcp/platforms', { headers });
  assert.equal(platforms.status, 200);
  const platformBody = (await platforms.json()) as {
    items: Array<{ platform: string; runtimeToolQuery: string }>;
  };
  assert.deepEqual(
    platformBody.items.map((item) => item.platform).sort(),
    ['antigravity', 'claude', 'codex', 'dsh', 'gemini', 'grok', 'trae', 'workbuddy'].sort(),
  );

  // DSH profile 只读证据：返回来源/版本/MCP 入口，但不回传令牌。
  const profileDir = join(dshHome, 'profiles', 'desktop');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    dependencies: { '@memory-ai/dsh-memory': '0.1.4' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }));
  const profileResponse = await fetch(base + '/api/mcp/dsh/profile', { headers });
  assert.equal(profileResponse.status, 200);
  const profileText = await profileResponse.text();
  const profile = JSON.parse(profileText) as {
    present: boolean;
    bundles: string[];
    daxeMcp: { present: boolean; endpoint: string | null };
  };
  assert.equal(profile.present, true);
  assert.deepEqual(profile.bundles, ['@deepseek-ai/dsh-base']);
  assert.equal(profile.daxeMcp.present, true);
  assert.equal(profile.daxeMcp.endpoint, `${base}/api/mcp`);
  assert.ok(!/Bearer\s+daxe_/i.test(profileText), 'profile 接口不得回传令牌');

  const tools = Array.from(
    { length: 53 },
    (_, index) =>
      `mcp__daxe__${['get_workspace_info', 'search_issues', 'list_agents'][index] ?? `tool_${index}`}`,
  );
  const checkedAt = new Date(Date.now() - 60_000).toISOString();
  const first = await post('/api/mcp/agents/agent-1/evidence', {
    state: 'ready',
    tools,
    platform: 'dsh',
    clientVersion: '0.3.0-rc.2',
    checkedAt,
    sequence: 2,
    detail: '原生客户端已加载',
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.state, 'healthy', JSON.stringify(first.body));
  assert.equal(first.body.toolCount, 53);
  assert.equal(first.body.clientVersion, '0.3.0-rc.2');
  assert.equal(first.body.accepted, true);

  const stale = await post('/api/mcp/agents/agent-1/evidence', {
    state: 'ready',
    tools: [],
    platform: 'dsh',
    clientVersion: '0.3.0-rc.2',
    checkedAt: new Date(Date.parse(checkedAt) - 60_000).toISOString(),
    sequence: 3,
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal((stale.body.error as { code?: string }).code, 'CONFLICT');

  const sameTimeLowerSequence = await post('/api/mcp/agents/agent-1/evidence', {
    state: 'ready',
    tools: [],
    platform: 'dsh',
    clientVersion: '0.3.0-rc.2',
    checkedAt,
    sequence: 1,
  });
  assert.equal(sameTimeLowerSequence.status, 409);

  const wrongPlatform = await post('/api/mcp/agents/agent-1/evidence', {
    state: 'ready',
    platform: 'codex',
    checkedAt,
  });
  assert.equal(wrongPlatform.status, 400);

  const remote = await post('/api/mcp/agents/agent-remote/evidence', {
    state: 'ready',
    platform: 'dsh',
    clientVersion: '0.3.0-rc.2',
    checkedAt,
  });
  assert.equal(remote.status, 400, '远程智能体不能走本机回报接口');
  assert.equal(
    (remote.body.error as { details?: { reason?: string } }).details?.reason,
    'remote_evidence_requires_device_channel',
  );
});
