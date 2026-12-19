import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AgentService } from './service.ts';
import type { CodexAgentProfile } from './codex-profile.ts';

const AUTH = 'test-token';
const headers = { 'x-daex-token': AUTH };

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-codex-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows 上 SQLite WAL 句柄可能短暂占用目录。
    }
  });
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  closeDatabase(handle);
  return path;
}

test('TAN-11031：Codex 档案不下发 --ask-for-approval，并给出原生 TOML', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    const service = new AgentService(handle);
    const agent = service.create({
      name: 'Codex 本地',
      platformId: 'codex',
      command: 'codex',
      // 历史配置：0.173.0 的 exec 子命令不接受这个开关
      args: ['exec', '--json', '-C', 'C:/work/repo', '--sandbox', 'read-only', '--ask-for-approval', 'never', '-'],
      modelRef: 'gpt-5-codex',
    });

    const profile = service.codexProfile(agent.id, 'http://127.0.0.1:5181/');
    assert.equal(profile.platformId, 'codex');
    assert.equal(profile.supported, true);

    assert.deepEqual(profile.launch.args, [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-C',
      'C:/work/repo',
      '--model',
      'gpt-5-codex',
      '--sandbox',
      'read-only',
      '-c',
      'approval_policy=never',
      '-',
    ]);
    assert.equal(profile.launch.args.includes('--ask-for-approval'), false);
    assert.deepEqual(profile.launch.rejected, ['--ask-for-approval never']);

    const native = profile.mcp.options.find((option) => option.mode === 'native')!;
    assert.equal(native.endpoint, 'http://127.0.0.1:5181/api/mcp');
    assert.match(native.toml, /^\[mcp_servers\.daxe\]$/m);
    assert.match(native.toml, /bearer_token_env_var = "DAEX_MCP_TOKEN"/);
    assert.match(native.command, /^codex mcp add daxe --url /);

    const bridge = profile.mcp.options.find((option) => option.mode === 'bridge')!;
    assert.equal(bridge.available, false);
    assert.match(bridge.reason ?? '', /团队/);

    // 未绑定团队：调度 Agent 前置条件不满足，必须说清原因
    assert.equal(profile.team.canBeDispatcher, false);
    assert.match(profile.team.dispatcherReason, /团队/);

    assert.ok(profile.unsupported.some((item) => item.includes('--ask-for-approval')));
    const desktopUi = profile.facts.find((fact) => fact.key === 'desktop.mcpUi');
    assert.equal(desktopUi?.verified, false, '桌面 App 的 MCP 入口没验证就不许当已支持');
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11057：默认登录 profile 独立可见，exec 入口仍兼容', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    const service = new AgentService(handle);
    // 没有 command：默认使用 CLI 登录态；transport 必须显式声明。
    const agent = service.create({
      name: 'Codex 默认登录',
      platformId: 'codex',
      adapterConfig: { codex: { transport: 'app-server' } },
    });
    const profile = service.codexProfile(agent.id, 'http://127.0.0.1:5181');

    // exec 入口的 supported 语义保持原样：由实际 command 决定，不由 app-server 配置改写。
    assert.equal(profile.supported, Boolean(profile.launch.command));
    assert.equal(profile.appServer.supported, true);
    assert.equal(profile.appServer.enabled, true);
    assert.equal(profile.appServer.defaultProfile.command, 'codex');
    assert.equal(profile.appServer.defaultProfile.verified, false);
    assert.deepEqual(profile.appServer.launch, { command: 'codex', args: ['app-server'] });
    assert.ok(profile.appServer.methods.includes('thread/resume'));
    assert.ok(profile.appServer.checkedOnResume.includes('deviceId'));
    assert.ok(profile.unsupported.some((item) => item.includes('App Server')));

    const execAgent = service.create({ name: 'Codex exec', platformId: 'codex', command: 'codex' });
    const execProfile = service.codexProfile(execAgent.id, 'http://127.0.0.1:5181');
    assert.equal(execProfile.appServer.enabled, false);
    assert.deepEqual(execProfile.launch.args.slice(0, 3), [
      'exec',
      '--json',
      '--skip-git-repo-check',
    ]);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11031：绑定团队 + Worker 密钥后，调度与桥接通道才可用', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  const now = new Date().toISOString();
  handle.sqlite
    .prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-codex', 'Codex 团队', 'CDX', now, now);
  try {
    const service = new AgentService(handle);
    const agent = service.create({ name: 'Codex 调度', platformId: 'codex', command: 'codex' });
    const before = service.codexProfile(agent.id, 'http://127.0.0.1:5181');
    assert.equal(before.team.canBeDispatcher, false);

    service.setTeamSharing(agent.id, 'team-codex');
    handle.sqlite
      .prepare('INSERT INTO agent_worker_keys (agent_id, token_hash) VALUES (?, ?)')
      .run(agent.id, 'hash-codex-worker');

    const after = service.codexProfile(agent.id, 'http://127.0.0.1:5181');
    assert.equal(after.team.teamId, 'team-codex');
    assert.equal(after.team.canBeDispatcher, true);
    assert.match(after.team.dispatcherReason, /周期同步/);
    const bridge = after.mcp.options.find((option) => option.mode === 'bridge')!;
    assert.equal(bridge.available, true);
    assert.equal(bridge.reason, null);
    assert.match(bridge.toml, /DAEX_AGENT_TOKEN/);
  } finally {
    closeDatabase(handle);
  }
});

test('TAN-11031：/api/agents/:id/codex-profile 返回同一份档案（HTTP）', async (t) => {
  const path = tempDb(t);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      headers,
      payload: { name: 'Codex 路由', platformId: 'codex', command: 'codex' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = (created.json() as { id: string }).id;

    const response = await app.inject({
      method: 'GET',
      url: `/api/agents/${id}/codex-profile?origin=https://daxe.example`,
      headers,
    });
    assert.equal(response.statusCode, 200, response.body);
    const profile = response.json() as CodexAgentProfile;
    const native = profile.mcp.options.find((option) => option.mode === 'native')!;
    assert.equal(native.endpoint, 'https://daxe.example/api/mcp');
    assert.match(native.toml, /url = "https:\/\/daxe\.example\/api\/mcp"/);
    assert.equal(profile.structuredOutput.jsonl, true);
    assert.equal(profile.launch.promptVia, 'stdin');
  } finally {
    await app.close();
  }
});

test('TAN-11102：生成可选的 Responses 网关配置，默认登录和审批参数独立', (t) => {
  const handle = openDatabase(tempDb(t));
  try {
    const service = new AgentService(handle);
    const agent = service.create({
      name: 'Codex gateway',
      platformId: 'codex',
      command: 'codex',
      args: ['-c', 'approval_policy=on-request', '--sandbox', 'workspace-write'],
      modelRef: 'hy4-flash',
      adapterConfig: { codex: { transport: 'app-server' } },
    });
    const profile = service.codexProfile(agent.id, 'http://127.0.0.1:5181/');
    const { defaultProfile, gatewayProfile, launch } = profile.appServer;
    assert.equal(defaultProfile.login, 'cli-default');
    assert.equal(defaultProfile.requiresLogin, true);
    assert.deepEqual(launch, { command: 'codex', args: ['app-server'] });
    assert.equal(profile.launch.approval, 'on-request');
    assert.equal(profile.launch.sandbox, 'workspace-write');
    assert.deepEqual(gatewayProfile.supportedToolTypes, ['function']);
    assert.deepEqual(gatewayProfile.disabledCapabilities, ['web_search', 'multi_agent', 'multi_agent_v2']);
    assert.equal(gatewayProfile.configPath, '$CODEX_HOME/config.toml');
    assert.match(gatewayProfile.toml, /^model = "hy4-flash"$/m);
    assert.match(gatewayProfile.toml, /^web_search = "disabled"$/m);
    assert.match(gatewayProfile.toml, /^\[features\]\nmulti_agent = false\nmulti_agent_v2 = false$/m);
    assert.match(gatewayProfile.toml, /^base_url = "http:\/\/127\.0\.0\.1:5181\/v1"$/m);
    assert.match(gatewayProfile.toml, /^wire_api = "responses"\nsupports_websockets = false$/m);
    assert.match(gatewayProfile.toml, /^env_http_headers = \{ "x-daex-token" = "DAEX_GATEWAY_TOKEN" \}$/m);
    assert.doesNotMatch(gatewayProfile.toml, /approval_policy|sandbox_mode/);
  } finally {
    closeDatabase(handle);
  }
});
