import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOpenClawMcpSetCommand,
  buildOpenClawVerificationCommands,
  filterOpenClawGatewayTools,
  isOpenClawServerName,
  migrateOpenClawPlatformConfig,
  normalizeOpenClawPlatformId,
  OPENCLAW_DAXE_TOOLS,
  OPENCLAW_PLATFORM_ID,
  OPENCLAW_PRODUCT,
  OPENCLAW_UNSUPPORTED,
} from './openclaw-platform.ts';

test('TAN-11037：保留 issue 名称，官方发行版单独记录', () => {
  assert.equal(OPENCLAW_PRODUCT.issueName, 'OpenClaud');
  assert.equal(OPENCLAW_PRODUCT.officialName, 'OpenClaw');
  assert.equal(OPENCLAW_PRODUCT.officialDocs, 'https://docs.openclaw.ai');
  assert.equal(OPENCLAW_PRODUCT.npmPackage, 'openclaw');
  assert.equal(OPENCLAW_PRODUCT.registryVersion, '2026.12.1');
});

test('TAN-11037：只列 Daxe 真实存在的 Worker MCP 工具', () => {
  assert.deepEqual([...OPENCLAW_DAXE_TOOLS], [
    'claim_issue',
    'renew_issue_lease',
    'report_issue_result',
    'search_team_memory',
    'save_team_memory',
  ]);
  assert.ok(OPENCLAW_UNSUPPORTED.some((item) => item.includes('未验证')));
});

test('TAN-11037：生成原生 MCP 注册表命令，不含明文令牌', () => {
  const command = buildOpenClawMcpSetCommand('daxe', {
    url: 'http://127.0.0.1:5181/api/agent-worker/mcp',
    transport: 'streamable-http',
    headers: { Authorization: 'Bearer ${DAEX_AGENT_TOKEN}' },
  });
  assert.match(command, /^openclaw mcp set daxe /);
  assert.match(command, /"transport":"streamable-http"/);
  assert.match(command, /\$\{DAEX_AGENT_TOKEN\}/);
  assert.equal(command.includes('daxe_agent_'), false);
});

test('TAN-11037：拒绝保留名与非法服务器名', () => {
  assert.equal(isOpenClawServerName('daxe'), true);
  assert.equal(isOpenClawServerName('__proto__'), false);
  assert.equal(isOpenClawServerName('bad name'), false);
  assert.throws(() => buildOpenClawMcpSetCommand('__proto__', {
    url: 'https://daxe.example/api/mcp',
    transport: 'streamable-http',
    headers: { Authorization: 'Bearer ${DAEX_MCP_TOKEN}' },
  }), /服务器名/);
});

test('TAN-11037：只读校验命令固定，不拼接用户输入', () => {
  assert.deepEqual(buildOpenClawVerificationCommands('daxe'), [
    'openclaw --version',
    'openclaw mcp list',
    'openclaw mcp status --verbose',
    'openclaw mcp doctor daxe --probe',
    'openclaw mcp probe daxe --json',
  ]);
});

test('TAN-11065：openclaud 旧标识归一到 openclaw，未知标识不放行', () => {
  assert.equal(normalizeOpenClawPlatformId('openclaud'), OPENCLAW_PLATFORM_ID);
  assert.equal(normalizeOpenClawPlatformId(' OpenClaw '), OPENCLAW_PLATFORM_ID);
  assert.equal(normalizeOpenClawPlatformId('codex'), null);
  assert.equal(normalizeOpenClawPlatformId(null), null);
});

test('TAN-11065：旧配置只迁移非敏感偏好，凭据字段被丢弃', () => {
  assert.deepEqual(
    migrateOpenClawPlatformConfig({
      mcp_server_name: 'daxe-legacy',
      mcp_mode: 'native',
      Authorization: 'Bearer placeholder-credential',
      token: 'placeholder-token',
      nested: { secret: 'placeholder' },
    }),
    { mcpServerName: 'daxe-legacy', mcpMode: 'native' },
  );
  assert.deepEqual(migrateOpenClawPlatformConfig({ mcp_server_name: '__proto__', mcp_mode: 'admin' }), {});
  assert.deepEqual(migrateOpenClawPlatformConfig('not-an-object'), {});
});

test('TAN-11065：工具 scope fail-closed，write 不等于自动获得全部细粒度动作', () => {
  const tools = ['get_workspace_info', 'search_issues', 'create_issue', 'claim_issue', 'save_team_memory', 'unknown_tool'];
  assert.deepEqual(filterOpenClawGatewayTools(tools, ['read']), ['get_workspace_info', 'search_issues']);
  assert.deepEqual(filterOpenClawGatewayTools(tools, ['issue:create']), ['create_issue']);
  assert.deepEqual(filterOpenClawGatewayTools(tools, ['write']), ['create_issue', 'claim_issue', 'save_team_memory']);
  assert.deepEqual(filterOpenClawGatewayTools(tools, []), []);
});
