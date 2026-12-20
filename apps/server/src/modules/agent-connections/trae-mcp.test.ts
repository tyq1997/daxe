import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { readManagedMcpConfig } from './mcp-patrol.ts';

const AUTH = 'trae-mcp-token';

const MOCK = [
  "const fs = require('node:fs');",
  "const readline = require('node:readline');",
  "const args = process.argv.slice(2);",
  "const log = process.env.TRAE_MOCK_LOG;",
  "if (log) fs.appendFileSync(log, JSON.stringify({ args }) + '\\n');",
  "if (args.includes('--version')) { console.log('trae-cli version 0.121.3 build date: 2026-10-09T09:00:38Z'); process.exit(0); }",
  "if (args.includes('login') && args.includes('status')) {",
  "  console.log(process.env.TRAE_MOCK_SIGNED_IN === '0' ? 'Not logged in' : 'Logged in as trae-test@example.com');",
  "  process.exit(0);",
  "}",
  "const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));",
  "let active = 'ses_trae_new';",
  "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
  "  const request = JSON.parse(line);",
  "  if (log) fs.appendFileSync(log, JSON.stringify(request) + '\\n');",
  "  const params = request.params || {};",
  "  if (!request.method) return;",
  "  let result;",
  "  switch (request.method) {",
  "    case 'initialize': result = { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } }, authMethods: [] }; break;",
  "    case 'session/new': active = 'ses_trae_new'; result = { sessionId: active, models: { availableModels: [{ modelId: 'Doubao-Seed-2.1-Pro', name: 'Doubao Seed' }] } }; break;",
  "    case 'session/load': active = params.sessionId; result = { sessionId: active, models: { availableModels: [{ modelId: 'Doubao-Seed-2.1-Pro', name: 'Doubao Seed' }] } }; break;",
  "    case 'session/prompt': send({ method: 'session/update', params: { sessionId: active, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } }); result = { stopReason: 'end_turn' }; break;",
  "    case 'session/set_model': result = {}; break;",
  "    default: send({ id: request.id, error: { code: -32601, message: 'unexpected method' } }); return;",
  "  }",
  "  send({ id: request.id, result });",
  "});",
].join('\n');

function makeTraeCli(dir: string): string {
  const script = join(dir, 'mock-traecli.cjs');
  writeFileSync(script, MOCK);
  if (process.platform === 'win32') {
    const bin = join(dir, 'traecli.cmd');
    writeFileSync(bin, ['@echo off', `"${process.execPath}" "${script}" %*`, ''].join('\r\n'));
    return bin;
  }
  const bin = join(dir, 'traecli');
  writeFileSync(bin, ['#!/bin/sh', `exec "${process.execPath}" "${script}" "$@"`, ''].join('\n'));
  chmodSync(bin, 0o755);
  return bin;
}

async function fixture(
  t: TestContext,
  options: { signedIn?: boolean; withConfig?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-trae-mcp-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* WAL */ }
  });
  const dbPath = join(dir, 'daex.db');
  const workspace = join(dir, 'workspace');
  const projectDir = join(workspace, '.trae');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(dir, 'home'), { recursive: true });
  const bin = makeTraeCli(dir);
  const configPath = join(projectDir, 'mcp.json');
  if (options.withConfig !== false) {
    writeFileSync(configPath, `${JSON.stringify({
      theme: 'dark',
      mcpServers: {
        'user-notes': {
          command: 'node',
          args: ['notes-server.mjs'],
          env: { NOTES_TOKEN: 'keep-user-secret' },
        },
        github: { url: 'https://example.test/mcp', headers: { Authorization: 'Bearer keep-github' } },
      },
    }, null, 2)}\n`);
  }
  writeFileSync(join(workspace, 'AGENTS.md'), '# User rules\n\nKeep this existing Trae rule.\n');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  handle.sqlite.prepare(`INSERT INTO agents
    (id, name, adapter_type, platform_id, command, args, cwd, scope, enabled, health,
     available_models, adapter_config, env)
    VALUES ('trae-1', 'Trae 本机', 'acp', 'trae', 'traecli', ?, ?, 'local', 1, 'connected', ?, ?, ?)`)
    .run(
      JSON.stringify(['acp', 'serve']),
      workspace,
      JSON.stringify(['Doubao-Seed-2.1-Pro']),
      JSON.stringify({ runtime: { accessMode: 'acp', mcpChannel: 'native' } }),
      JSON.stringify({
        TRAECLI_BIN: bin,
        TRAE_MOCK_SIGNED_IN: options.signedIn === false ? '0' : '1',
      }),
    );
  handle.sqlite.prepare(
    `INSERT INTO agent_connections (id, agent_id, session_key, state, probe_status, mcp_state)
     VALUES ('trae-conn-1', 'trae-1', 'trae-native-session', 'loaded', 'ready', 'unverified')`,
  ).run();
  closeDatabase(handle);

  const app = buildApp({
    env: {
      DAEX_DB_PATH: dbPath,
      AUTH_TOKEN: AUTH,
      NODE_ENV: 'development',
      ELECTRON_RUN_AS_NODE: '1',
      DAEX_ENABLE_LOCAL_MCP: '1',
      TRAECLI_BIN: bin,
      HOME: join(dir, 'home'),
      USERPROFILE: join(dir, 'home'),
      LOG_LEVEL: 'silent',
    },
    mcpPatrol: { enabled: true, intervalMs: 60_000, retryBaseMs: 1_000 },
  });
  t.after(async () => { await app.close(); });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { 'x-daex-token': AUTH };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, text: await response.text() };
  };
  return { dir, workspace, configPath, base, endpoint: `${base}/api/mcp`, call };
}

test('TAN-11242：Trae 受管 .trae/mcp.json 非破坏性合并、路由规则同步、6 维健康与一键修复', async (t) => {
  const f = await fixture(t);
  const listed = await f.call('GET', '/api/mcp/agents');
  assert.equal(listed.status, 200, listed.text);
  const listBody = JSON.parse(listed.text) as {
    items: Array<{
      id: string; client: { platform: string } | null; health: { state: string };
    }>;
  };
  const traeItem = listBody.items.find((item) => item.id === 'trae-1');
  assert.equal(traeItem?.client?.platform, 'trae');
  assert.notEqual(traeItem?.health.state, 'healthy', '没有客户端证据时不能提前判正常');

  const config = JSON.parse(readFileSync(f.configPath, 'utf8')) as {
    theme?: string;
    mcpServers: Record<string, { url?: string; headers?: { Authorization?: string }; command?: string; args?: string[] }>;
  };
  assert.equal(config.theme, 'dark', '必须保留 mcp.json 中的用户其它顶层字段');
  assert.deepEqual(config.mcpServers['user-notes'], {
    command: 'node',
    args: ['notes-server.mjs'],
    env: { NOTES_TOKEN: 'keep-user-secret' },
  }, '必须原样保留用户已有的 stdio MCP 服务');
  assert.equal(config.mcpServers['github']?.url, 'https://example.test/mcp');
  const auth = config.mcpServers['daxe']?.headers?.Authorization ?? '';
  assert.ok(auth.startsWith('Bearer '), '应写入本机 Daxe MCP 令牌');
  const token = auth.slice(7);
  assert.ok(token.length > 16);
  assert.equal(config.mcpServers['daxe']?.url, f.endpoint);

  const rules = readFileSync(join(f.workspace, 'AGENTS.md'), 'utf8');
  assert.match(rules, /Keep this existing Trae rule\./, '必须保留用户已有 AGENTS.md 规则');
  assert.ok(rules.includes('Daxe'), '应同步写入受管 Daxe MCP 优先路由规则');

  const evidence = readManagedMcpConfig('trae', {
    env: {}, expectedEndpoint: f.endpoint, workspace: f.workspace,
  });
  assert.equal(evidence.supported, true);
  assert.equal(evidence.present, true);
  assert.equal(evidence.matchesEndpoint, true);
  assert.equal(evidence.hasToken, true);
  assert.equal(evidence.disabled, false);

  // 再次对账不能重复堆叠受管条目。
  const beforeSecond = readFileSync(f.configPath, 'utf8');
  await f.call('GET', '/api/mcp/agents');
  assert.equal(readFileSync(f.configPath, 'utf8'), beforeSecond, '幂等对账不应改写文件');

  // 地址漂移后一键修复：只恢复 Daxe 条目与路由规则，保留用户配置和原令牌。
  const drifted = JSON.parse(beforeSecond) as typeof config;
  drifted.mcpServers['daxe']!.url = 'http://127.0.0.1:1/api/mcp';
  writeFileSync(f.configPath, `${JSON.stringify(drifted, null, 2)}\n`);
  const recovered = await f.call('POST', '/api/mcp/agents/trae-1/recover', {});
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(typeof (JSON.parse(recovered.text) as { repairNote?: string }).repairNote, 'string');
  const repaired = JSON.parse(readFileSync(f.configPath, 'utf8')) as typeof config;
  assert.equal(repaired.mcpServers['daxe']?.url, f.endpoint, '一键修复应恢复当前 Daxe 地址');
  assert.ok(repaired.mcpServers['user-notes']?.command, '修复不得破坏用户 stdio MCP');
  assert.equal(repaired.mcpServers['daxe']?.headers?.Authorization, `Bearer ${token}`, '应保留已有受管令牌');
  assert.ok(repaired.mcpServers['github']?.url);
  assert.ok(!recovered.text.includes(token), '响应不得泄露 MCP 令牌');
  assert.match(readFileSync(join(f.workspace, 'AGENTS.md'), 'utf8'), /Keep this existing Trae rule\./);

  // 客户端回报后，6 维健康矩阵的 MCP 维度才应显示正常。
  const reported = await f.call('POST', '/api/mcp/agents/trae-1/evidence', {
    state: 'ready', toolCount: 7, detail: 'Trae ACP 会话已加载 Daxe MCP',
  });
  assert.equal(reported.status, 200, reported.text);
  assert.ok(!reported.text.includes(token));
  const matrix = await f.call('GET', '/api/agents/trae-1/health-matrix');
  assert.equal(matrix.status, 200, matrix.text);
  const body = JSON.parse(matrix.text) as {
    totalCount: number;
    dimensions: Array<{ key: string; status: string; summary: string; toolCount?: number | null }>;
  };
  assert.equal(body.totalCount, 6);
  assert.deepEqual(body.dimensions.map((item) => item.key), [
    'installed', 'authenticated', 'sessionReady', 'taskReady', 'mcpHealthy', 'memorySync',
  ]);
  const mcp = body.dimensions.find((item) => item.key === 'mcpHealthy');
  assert.equal(mcp?.status, 'ok');
  assert.equal(mcp?.toolCount, 7);
  const memory = body.dimensions.find((item) => item.key === 'memorySync');
  assert.ok(memory, '6 维健康矩阵必须包含共享记忆维度');
});

test('TAN-11242：Trae 未登录时一键修复重新探测 traecli、补齐 MCP 并生成可复制登录提示词', async (t) => {
  const f = await fixture(t, { signedIn: false, withConfig: false });
  assert.equal(existsSync(f.configPath), false);
  const checked = await f.call('POST', '/api/agents/trae-1/health-check', { fix: 'auto' });
  assert.equal(checked.status, 200, checked.text);
  const result = JSON.parse(checked.text) as {
    totalCount: number;
    dimensions: Array<{ key: string; status: string; detail: string | null }>;
    repairNote?: string;
    repairActions?: string[];
    repairPrompt?: string;
  };
  assert.equal(result.totalCount, 6);
  const auth = result.dimensions.find((item) => item.key === 'authenticated');
  assert.equal(auth?.status, 'fail', '未登录时必须明确标成授权失败');
  assert.match(auth?.detail ?? '', /traecli login/);
  assert.ok(Array.isArray(result.repairActions) && result.repairActions.length > 0);
  assert.match(result.repairPrompt ?? '', /traecli login/);
  assert.match(result.repairPrompt ?? '', /traecli login status/);
  assert.match(result.repairPrompt ?? '', /TRAE IDE/);
  assert.match(result.repairPrompt ?? '', /\.trae\/mcp\.json/);

  assert.equal(existsSync(f.configPath), true, '一键修复应补齐 Trae 受管 MCP 配置');
  const repaired = JSON.parse(readFileSync(f.configPath, 'utf8')) as {
    mcpServers?: Record<string, { url?: string }>;
  };
  assert.equal(repaired.mcpServers?.['daxe']?.url, f.endpoint);
  assert.match(readFileSync(join(f.workspace, 'AGENTS.md'), 'utf8'), /Daxe/);
});
