import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMcpConnectionConfig,
  MCP_CONNECT_PLATFORM_IDS,
  findMcpConnectPlatform,
} from './config.ts';

test('TAN-11025：平台均有原生与兼容桥配置，且推荐方式明确（含 TAN-11065 openclaw）', () => {
  assert.equal(MCP_CONNECT_PLATFORM_IDS.length, 9);
  for (const platformId of MCP_CONNECT_PLATFORM_IDS) {
    const config = buildMcpConnectionConfig({
      platformId,
      origin: 'https://daxe.example/',
      credentialId: 'cred-1',
      scopes: ['read', 'write'],
      binding: 'remote',
      teamIds: ['team-a'],
    });
    assert.equal(config.native.transport, 'streamable-http');
    assert.equal(config.native.endpoint, 'https://daxe.example/api/mcp');
    assert.equal(config.bridge.endpoint, 'https://daxe.example/api/agent-worker/mcp');
    assert.equal(config.recommended, findMcpConnectPlatform(platformId)?.mode);
    assert.equal(config.mode, config.recommended);
    assert.equal(config.endpoint, config.mode === 'bridge' ? config.bridge.endpoint : config.native.endpoint);
    assert.equal(config.credentialKind, config.mode === 'bridge' ? 'worker_key' : 'mcp_token');
    assert.match(config.native.header, /\$\{DAEX_MCP_TOKEN\}/);
    if (config.mode === 'bridge') {
      assert.match(config.bridge.header, /\$\{DAEX_AGENT_TOKEN\}/);
      assert.equal(config.bridge.credentialKind, 'worker_key');
    }
    assert.doesNotMatch(JSON.stringify(config), /daxe_mcp_[A-Za-z0-9_-]{43}/, '配置不能包含明文令牌');
    assert.match(config.remoteNotice, /HTTPS/);
  }
});

test('TAN-11025：未验证平台给出实际限制原因', () => {
  // 反重力已在 TAN-11035 核实原生 MCP，不再属于「未验证」平台。
  for (const id of ['doubao', 'openclaud', 'deepseek-superagent'] as const) {
    const config = buildMcpConnectionConfig({
      platformId: id, origin: 'http://127.0.0.1:5181', credentialId: 'c',
      scopes: ['read'], binding: 'local', teamIds: [],
    });
    assert.match(config.restriction ?? '', /未|桥/);
  }
});

test('TAN-11035：反重力产出原生 mcp_config.json，并给出已实测的加入命令', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'anti-gravity', origin: 'http://127.0.0.1:5181', credentialId: 'cred-1',
    scopes: ['read', 'write'], binding: 'local', teamIds: ['team-a'],
    mode: 'bridge', workerAgentId: 'agent-1',
  });
  assert.equal(config.recommended, 'native');
  assert.equal(config.mode, 'bridge');
  assert.equal(config.client.format, 'antigravity-json');
  assert.match(config.client.configPath, /mcp_config\.json/);
  const parsed = JSON.parse(config.client.content) as {
    mcpServers: Record<string, { serverUrl: string; headers: Record<string, string>; enabledTools: string[] }>;
  };
  const server = parsed.mcpServers['daxe']!;
  assert.equal(server.serverUrl, 'http://127.0.0.1:5181/api/agent-worker/mcp');
  assert.equal(server.headers['Authorization'], 'Bearer ${DAEX_AGENT_TOKEN}');
  assert.ok(server.enabledTools.includes('claim_issue'));
  assert.ok(server.enabledTools.includes('get_daxe_mcp_guide'));
  assert.ok(server.enabledTools.includes('search_common_memory'));
  assert.equal(server.serverUrl.includes('/api/mcp'), false);
  assert.equal(
    config.client.command,
    `agy mcp add --header "Authorization: Bearer ${process.platform === 'win32' ? '$env:DAEX_AGENT_TOKEN' : '$DAEX_AGENT_TOKEN'}" daxe http://127.0.0.1:5181/api/agent-worker/mcp`,
  );
  assert.match(config.restriction ?? '', /Worker 密钥/);
});


test('TAN-11025 返修：桥接配置绑定 Agent，且 native 仍用用户凭据', () => {
  const bridge = buildMcpConnectionConfig({
    platformId: 'coze', origin: 'http://127.0.0.1:5181', credentialId: 'mcp-cred-1',
    scopes: ['read'], binding: 'local', teamIds: ['team-a'], mode: 'bridge', workerAgentId: 'agent-1',
  });
  assert.equal(bridge.endpoint, 'http://127.0.0.1:5181/api/agent-worker/mcp');
  assert.equal(bridge.credentialRef, 'agent-1');
  assert.match(bridge.header, /\$\{DAEX_AGENT_TOKEN\}/);
  assert.equal(bridge.native.credentialKind, 'mcp_token');

  const native = buildMcpConnectionConfig({
    platformId: 'codex', origin: 'http://127.0.0.1:5181', credentialId: 'mcp-cred-1',
    scopes: ['read'], binding: 'local', teamIds: [],
  });
  assert.equal(native.credentialKind, 'mcp_token');
  assert.equal(native.endpoint, 'http://127.0.0.1:5181/api/mcp');
});

test('TAN-11036：DSH 连接配置是原生 cordis patch，不是通用 mcpServers JSON', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'deepseek-harness',
    origin: 'http://127.0.0.1:5181/',
    credentialId: 'cred-1',
    scopes: ['read'],
    binding: 'local',
    teamIds: ['team-1'],
    mode: 'bridge',
    workerAgentId: 'agent-1',
  });
  assert.equal(config.mode, 'bridge');
  assert.equal(config.endpoint, 'http://127.0.0.1:5181/api/agent-worker/mcp');
  assert.equal(config.client.format, 'dsh-patch-yaml');
  assert.match(config.client.content, /^- insert:\n/);
  assert.match(config.client.content, /@deepseek-ai\/dsh-mcp-client/);
  assert.match(config.client.content, /process\.env\.DAEX_AGENT_TOKEN/);
  assert.ok(!config.client.content.includes('cred-1'), '配置里不能出现明文凭据');
  assert.match(config.installSteps.join(' '), /--patch/);
  assert.equal(config.native.client.format, 'dsh-patch-yaml');

  const native = buildMcpConnectionConfig({
    platformId: 'deepseek-harness',
    origin: 'http://127.0.0.1:5181',
    credentialId: 'cred-1',
    scopes: ['read'],
    binding: 'local',
    teamIds: [],
  });
  assert.equal(native.endpoint, 'http://127.0.0.1:5181/api/mcp');
  assert.match(native.client.content, /process\.env\.DAEX_MCP_TOKEN/);

  const other = buildMcpConnectionConfig({
    platformId: 'coze', origin: 'http://127.0.0.1:5181', credentialId: 'c',
    scopes: ['read'], binding: 'local', teamIds: [],
  });
  assert.equal(other.client.format, 'mcp-json');
  assert.match(other.client.content, /mcpServers/);
});

test('TAN-11037：OpenClaud 生成 OpenClaw 原生 MCP 命令并标注未验证项', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'openclaud',
    origin: 'http://127.0.0.1:5181',
    credentialId: 'cred-1',
    scopes: ['read', 'write'],
    binding: 'local',
    teamIds: ['team-a'],
    workerAgentId: 'agent-1',
    serverName: 'daxe',
  });
  assert.equal(config.client?.format, 'openclaw-cli');
  assert.equal(config.client?.serverName, 'daxe');
  assert.match(config.client?.command ?? '', /^openclaw mcp set daxe /);
  assert.match(config.client?.command ?? '', /"transport":"streamable-http"/);
  assert.match(config.client?.command ?? '', /\$\{DAEX_AGENT_TOKEN\}/);
  assert.equal((config.client?.command ?? '').includes('daxe_agent_'), false);
  assert.equal(config.mcpJson.url, config.endpoint);
  assert.match(config.installSteps.join('\n'), /doctor daxe --probe/);
  assert.match(config.client?.note ?? '', /未验证/);
});

test('TAN-11037：OpenClaw 服务器名非法时拒绝生成配置', () => {
  assert.throws(() => buildMcpConnectionConfig({
    platformId: 'openclaud', origin: 'http://127.0.0.1:5181', credentialId: 'c',
    scopes: ['read'], binding: 'local', teamIds: [], serverName: '__proto__',
  }), /服务器名/);
});

test('TAN-11025 返修：远程非 HTTPS 端点直接拒绝', () => {
  assert.throws(() => buildMcpConnectionConfig({
    platformId: 'codex', origin: 'http://daxe.example', credentialId: 'c',
    scopes: ['read'], binding: 'remote', teamIds: [],
  }), /HTTPS/);
});

test('TAN-11031：Codex 客户端配置是原生 TOML，不是无效的 mcpServers JSON', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'codex',
    origin: 'http://127.0.0.1:5181',
    credentialId: 'mcp-cred-1',
    scopes: ['read'],
    binding: 'local',
    teamIds: [],
  });

  assert.equal(config.client.format, 'codex-toml');
  assert.match(config.client.content, /^\[mcp_servers\.daxe\]$/m);
  assert.match(config.client.content, /url = "http:\/\/127\.0\.0\.1:5181\/api\/mcp"/);
  assert.match(config.client.content, /bearer_token_env_var = "DAEX_MCP_TOKEN"/);
  assert.equal(config.client.content.includes('mcpServers'), false);
  assert.match(config.client.configPath, /CODEX_HOME\/config\.toml/);
  assert.equal(
    config.client.command,
    'codex mcp add daxe --url http://127.0.0.1:5181/api/mcp --bearer-token-env-var DAEX_MCP_TOKEN',
  );
  assert.match(config.client.note, /TOML/);
  // 安装步骤必须按 Codex 的真实操作方式给，不能再说「写入 mcpServers 配置」
  assert.ok(config.installSteps.some((step) => step.includes('codex mcp list')));
  assert.equal(config.installSteps.some((step) => step.includes('mcpServers')), false);
});

test('TAN-11031：Codex bridge 模式改用 Worker 凭据环境变量', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'codex',
    origin: 'http://127.0.0.1:5181',
    credentialId: 'mcp-cred-1',
    scopes: ['read'],
    binding: 'local',
    teamIds: ['team-a'],
    mode: 'bridge',
    workerAgentId: 'agent-1',
  });
  assert.equal(config.client.format, 'codex-toml');
  assert.match(config.client.content, /bearer_token_env_var = "DAEX_AGENT_TOKEN"/);
  assert.match(config.client.content, /\/api\/agent-worker\/mcp/);
  assert.match(config.client.command ?? '', /--bearer-token-env-var DAEX_AGENT_TOKEN/);
});

test('TAN-11031：其它平台仍是通用 mcpServers JSON', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'coze',
    origin: 'http://127.0.0.1:5181',
    credentialId: 'c',
    scopes: ['read'],
    binding: 'local',
    teamIds: [],
    mode: 'bridge',
  });
  assert.equal(config.client.format, 'mcp-json');
  assert.match(config.client.content ?? '', /"mcpServers"/);
  assert.equal(config.client.command, null);
});

test('WorkBuddy 桥接向导的两个命名服务始终与各自授权的端点对应', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'workbuddy', origin: 'http://127.0.0.1:5181', credentialId: 'worker-test',
    scopes: ['read', 'write'], binding: 'local', teamIds: ['team-a'],
    mode: 'bridge', workerAgentId: 'agent-wb', workerPath: '/test/worker/mcp',
  });
  for (const exported of [config.client, config.native.client, config.bridge.client]) {
    const { mcpServers } = JSON.parse(exported.content);
    assert.equal(mcpServers.daxe.url, config.native.endpoint);
    assert.equal(mcpServers.daxe.headers.Authorization, 'Bearer ${DAEX_MCP_TOKEN}');
    assert.equal(mcpServers['daxe-worker'].url, 'http://127.0.0.1:5181/test/worker/mcp');
    assert.equal(mcpServers['daxe-worker'].headers.Authorization, 'Bearer ${DAEX_AGENT_TOKEN}');
  }
});

test('TAN-11032：WorkBuddy 客户端配置同时给出用户作用域与 Worker 两条 MCP 条目', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'workbuddy', origin: 'http://127.0.0.1:5181', credentialId: 'mcp-cred-1',
    scopes: ['read', 'write'], binding: 'local', teamIds: ['team-a'], workerAgentId: 'agent-wb',
  });
  assert.equal(config.client?.format, 'workbuddy-mcp-json');
  assert.match(config.client?.configPath ?? '', /\.workbuddy[\\/]mcp\.json$/);
  const servers = (config.client?.json as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> }).mcpServers;
  assert.equal(servers['daxe']?.url, 'http://127.0.0.1:5181/api/mcp');
  assert.equal(servers['daxe-worker']?.url, 'http://127.0.0.1:5181/api/agent-worker/mcp');
  assert.match(servers['daxe']?.headers.Authorization ?? '', /\$\{DAEX_MCP_TOKEN\}/);
  assert.match(servers['daxe-worker']?.headers.Authorization ?? '', /\$\{DAEX_AGENT_TOKEN\}/);
  assert.equal(JSON.stringify(config.client).includes('daxe_mcp_'), false);
  // 客户端未做重载验证这一点必须原样写出来，不能包装成「已支持」。
  assert.ok((config.client?.notes ?? []).some((note) => note.includes('未验证')));
  assert.ok((config.client?.notes ?? []).some((note) => note.includes('周期同步')));
});

test('TAN-11032：其它平台不返回 WorkBuddy 专属 client 块', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'coze', origin: 'http://127.0.0.1:5181', credentialId: 'c',
    scopes: ['read'], binding: 'local', teamIds: [], mode: 'bridge', workerAgentId: 'a',
  });
  assert.equal(config.client.format, 'mcp-json');
  assert.equal(JSON.stringify(config.client).includes('workbuddy-mcp-json'), false);
});

test('TAN-11034：豆包给连接器表单，不给无效的 mcpServers JSON', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'doubao',
    origin: 'http://127.0.0.1:5181',
    credentialId: 'cred-1',
    scopes: ['read', 'write'],
    binding: 'local',
    teamIds: ['team-a'],
    mode: 'bridge',
    workerAgentId: 'agent-1',
  });
  assert.equal(config.client.format, 'doubao-connector');
  assert.equal(config.native.client.format, 'doubao-connector');
  assert.match(config.client.content, /服务器名称：daxe/);
  assert.match(config.client.content, /传输类型：HTTP/);
  assert.match(config.client.content, /服务器 URL：http:\/\/127\.0\.0\.1:5181\/api\/agent-worker\/mcp/);
  assert.match(config.client.content, /Authorization = Bearer </);
  assert.equal(config.client.command, null);
  assert.ok(config.installSteps.some((step) => step.includes('技能·连接器')));
  assert.ok(config.installSteps.some((step) => step.includes('未在本机豆包客户端验证')));
  assert.equal(JSON.stringify(config).includes('daxe_agent_'), false, '配置不能包含明文令牌');
});

test('TAN-11034：豆包以外的桥接平台仍使用通用 mcpServers JSON', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'coze', origin: 'http://127.0.0.1:5181', credentialId: 'c',
    scopes: ['read'], binding: 'local', teamIds: ['team-a'], mode: 'bridge', workerAgentId: 'agent-1',
  });
  assert.equal(config.client.format, 'mcp-json');
  assert.match(config.client.content, /"mcpServers"/);
  assert.match(config.client.content, /\$\{DAEX_AGENT_TOKEN\}/);
});

test('TAN-11038：SuperAgent 的 MCP 客户端配置复用 McpClientConfig', () => {
  const config = buildMcpConnectionConfig({
    platformId: 'deepseek-superagent',
    origin: 'http://127.0.0.1:5181',
    credentialId: 'worker-agent-1',
    scopes: ['read', 'write'],
    binding: 'local',
    teamIds: ['team-a'],
    mode: 'bridge',
    workerAgentId: 'agent-sa-1',
  });
  assert.equal(config.mode, 'bridge');
  assert.equal(config.client.format, 'superagent-cordis-yaml');
  assert.match(config.client.configPath, /cordis\.patch\.yml$/);
  assert.match(config.client.content, /@deepseek-ai\/dsh-mcp-client/);
  assert.match(config.client.content, /DAEX_AGENT_TOKEN/);
  assert.ok(config.client.content.includes('/api/agent-worker/mcp'));
  assert.ok((config.client.notes ?? []).some((note) => note.includes('未验证')));
  assert.ok(config.installSteps.some((step) => step.includes('cordis.patch.yml')));
});
