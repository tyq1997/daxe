import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { readManagedMcpConfig } from './mcp-patrol.ts';

const AUTH = 'grok-mcp-token';

function fixture(t: TestContext): { dbPath: string; grokHome: string; workspace: string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-grok-mcp-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* WAL */ }
  });
  const dbPath = join(dir, 'daex.db');
  const grokHome = join(dir, 'grok-home');
  const workspace = join(dir, 'workspace');
  mkdirSync(grokHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(grokHome, 'config.toml'), [
    'model = "grok-4.7"',
    '',
    '[mcp_servers.user-notes]',
    'url = "http://127.0.0.1:9999/mcp"',
    '',
  ].join('\n'));
  writeFileSync(join(grokHome, 'AGENTS.md'), '# My workspace rules\n\nKeep this user rule.\n');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare(`INSERT INTO agents
    (id, name, adapter_type, platform_id, command, args, cwd, scope, enabled, health,
     available_models, adapter_config)
    VALUES ('grok-1', 'Grok 本机', 'acp', 'grok', 'grok', ? , ?, 'local', 1, 'connected', ?, ?)`)
    .run(
      JSON.stringify(['--no-auto-update', 'agent', 'stdio']), workspace,
      JSON.stringify(['grok-4.7', 'grok-4.6', 'grok-4.5']),
      JSON.stringify({ runtime: { accessMode: 'acp', mcpChannel: 'native' } }),
    );
  handle.sqlite.prepare(
    `INSERT INTO agent_connections (id, agent_id, session_key, state, probe_status, mcp_state)
     VALUES ('grok-conn-1', 'grok-1', 'grok-native-session', 'loaded', 'ready', 'unverified')`,
  ).run();
  closeDatabase(handle);
  return { dbPath, grokHome, workspace };
}

test('Grok 受管 MCP：写入 config.toml + AGENTS.md，保留用户配置，支持巡检证据与一键修复', async (t) => {
  const { dbPath, grokHome, workspace } = fixture(t);
  const app = buildApp({
    env: {
      DAEX_DB_PATH: dbPath,
      AUTH_TOKEN: AUTH,
      NODE_ENV: 'development',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_ENABLE_LOCAL_MCP: '1',
      GROK_HOME: grokHome,
      LOG_LEVEL: 'silent',
    },
    mcpPatrol: { enabled: true, intervalMs: 60_000, retryBaseMs: 1_000 },
  });
  t.after(async () => { await app.close(); });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const endpoint = `${base}/api/mcp`;
  const headers = { 'x-daex-token': AUTH };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, text: await response.text() };
  };

  const listed = await call('GET', '/api/mcp/agents');
  assert.equal(listed.status, 200, listed.text);
  const listBody = JSON.parse(listed.text) as {
    items: Array<{ id: string; client: { platform: string } | null; health: { state: string } }>;
  };
  assert.equal(listBody.items[0]?.client?.platform, 'grok');
  assert.notEqual(listBody.items[0]?.health.state, 'healthy', '没有客户端证据时不能提前判正常');

  const configPath = join(grokHome, 'config.toml');
  const config = readFileSync(configPath, 'utf8');
  assert.match(config, /model = "grok-4\.7"/);
  assert.match(config, /\[mcp_servers\.user-notes\][\s\S]*http:\/\/127\.0\.0\.1:9999\/mcp/,
    '应保留用户已有的 MCP server');
  assert.equal((config.match(/\[mcp_servers\.daxe\]/g) ?? []).length, 1);
  assert.match(config, /# BEGIN Daxe MCP \(managed\)/);
  assert.ok(config.includes(endpoint), '受管配置应指向当前本机 Daxe');
  const token = /Bearer\s+([^\s"']{8,})/.exec(config)?.[1];
  assert.ok(token, '受管配置应写入本机令牌');

  const evidence = readManagedMcpConfig('grok', {
    env: { GROK_HOME: grokHome }, expectedEndpoint: endpoint,
  });
  assert.equal(evidence.supported, true);
  assert.equal(evidence.present, true);
  assert.equal(evidence.matchesEndpoint, true);
  assert.equal(evidence.hasToken, true);
  assert.equal(evidence.disabled, false);

  const rules = readFileSync(join(grokHome, 'AGENTS.md'), 'utf8');
  assert.match(rules, /Keep this user rule\./, '应保留用户已有的 AGENTS.md 规则');
  assert.ok(rules.includes('Daxe'), '应写入受管 Daxe MCP 路由规则');

  // 再次触发对账不能重复堆叠受管块。
  await call('GET', '/api/mcp/agents');
  assert.equal((readFileSync(configPath, 'utf8').match(/\[mcp_servers\.daxe\]/g) ?? []).length, 1);

  // 模拟地址漂移；一键修复只更新 Daxe 受管块，保留用户配置和凭据。
  writeFileSync(configPath, config.replace(endpoint, 'http://127.0.0.1:1/api/mcp'));
  const drift = readManagedMcpConfig('grok', { env: { GROK_HOME: grokHome }, expectedEndpoint: endpoint });
  assert.equal(drift.matchesEndpoint, false);
  const recovered = await call('POST', '/api/mcp/agents/grok-1/recover', {});
  assert.equal(recovered.status, 200, recovered.text);
  const recoveredBody = JSON.parse(recovered.text) as { repairNote: string };
  assert.equal(typeof recoveredBody.repairNote, 'string');
  const repaired = readFileSync(configPath, 'utf8');
  assert.ok(repaired.includes(endpoint), '一键修复应恢复当前 Daxe 地址');
  assert.match(repaired, /\[mcp_servers\.user-notes\]/);
  assert.ok(repaired.includes(token), '一键修复应保留原有受管凭据');
  assert.ok(!recovered.text.includes(token), '响应不得泄露 MCP 令牌');

  // 客户端回报后，6 维健康矩阵的 MCP 维度才应显示正常。
  const reported = await call('POST', '/api/mcp/agents/grok-1/evidence', {
    state: 'ready', toolCount: 7, detail: 'Grok ACP 会话已加载 Daxe MCP',
  });
  assert.equal(reported.status, 200, reported.text);
  assert.ok(!reported.text.includes(token));
  const matrix = await call('GET', '/api/agents/grok-1/health-matrix');
  assert.equal(matrix.status, 200, matrix.text);
  const body = JSON.parse(matrix.text) as {
    totalCount: number;
    dimensions: Array<{ key: string; status: string; summary: string; toolCount?: number | null }>;
  };
  assert.equal(body.totalCount, 6);
  assert.equal(body.dimensions.length, 6);
  const mcp = body.dimensions.find((dimension) => dimension.key === 'mcpHealthy');
  assert.equal(mcp?.status, 'ok');
  assert.equal(mcp?.toolCount, 7);
  const memory = body.dimensions.find((dimension) => dimension.key === 'memorySync');
  assert.ok(memory, '6 维健康矩阵必须包含共享记忆维度');
  assert.match(memory?.summary ?? '', /共享记忆|未实测|待实测|同步/);
  assert.ok(workspace.length > 0);
});
