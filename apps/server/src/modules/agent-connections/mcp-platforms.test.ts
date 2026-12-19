import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MCP_PLATFORM_IDS,
  canonicalMcpPlatform,
  classifyPlatformTools,
  listMcpPlatformCapabilities,
  mcpPlatformForAgent,
} from './mcp-platforms.ts';

test('TAN-11172：五个原生客户端都有明确的能力矩阵与未验证原因', () => {
  const items = listMcpPlatformCapabilities();
  assert.deepEqual(
    items.map((item) => item.platform),
    [...MCP_PLATFORM_IDS],
  );
  for (const platform of ['codex', 'claude', 'antigravity', 'gemini', 'workbuddy'] as const) {
    const item = mcpPlatformForAgent(platform);
    assert.ok(item, `${platform} 缺少能力矩阵`);
    assert.equal(item.platform, platform);
    assert.ok(item.runtimeToolQueryNote.length > 10);
    assert.ok(item.onDemandInjectionNote.length > 10);
    assert.ok(item.safeReloadNote.length > 10);
    assert.ok(item.unverifiedReason.length > 10);
  }
  assert.equal(mcpPlatformForAgent('deepseek-harness')?.platform, 'dsh');
  assert.equal(canonicalMcpPlatform('claude-code'), 'claude');
  assert.equal(mcpPlatformForAgent('custom-cli'), null);
});

test('TAN-11172：DSH/Codex/Claude 识别 mcp__daxe__ 前缀，Gemini 兼容平台等价命名', () => {
  const dsh = classifyPlatformTools('dsh', [
    'mcp__daxe__get_workspace_info',
    'mcp__daxe__search_issues',
    'mcp__daxe__list_agents',
    'mcp__daxe__claim_issue',
  ]);
  assert.equal(dsh.prefixMatched, 'mcp__daxe__');
  assert.equal(dsh.keyToolsMissing.length, 0);
  assert.equal(dsh.belongsToDaxe, true);

  const gemini = classifyPlatformTools('gemini', [
    'mcp_daxe_get_workspace_info',
    'mcp_daxe_search_issues',
    'mcp_daxe_list_agents',
  ]);
  assert.equal(gemini.belongsToDaxe, true);
  assert.equal(gemini.keyToolsMissing.length, 0);

  const bare = classifyPlatformTools('gemini', [
    'get_workspace_info',
    'search_issues',
    'list_agents',
  ]);
  assert.equal(bare.belongsToDaxe, true);
  assert.equal(bare.prefixMatched, null);

  const foreign = classifyPlatformTools('dsh', ['mcp__other__get_workspace_info']);
  assert.equal(foreign.belongsToDaxe, false);
  assert.equal(foreign.keyToolsMissing.length, 3);
});

test('TAN-11172：WorkBuddy 没有原生 MCP 运行时证据时保持尚未验证', () => {
  const workbuddy = mcpPlatformForAgent('workbuddy');
  assert.ok(workbuddy);
  assert.equal(workbuddy.runtimeToolQuery, 'unsupported');
  assert.equal(workbuddy.onDemandInjection, false);
  assert.equal(workbuddy.safeReload, 'unsupported');
  assert.equal(workbuddy.verification, 'unsupported');
  assert.match(workbuddy.unverifiedReason, /尚未验证/);
});
