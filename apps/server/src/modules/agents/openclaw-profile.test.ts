import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOpenClawProfile } from './openclaw-profile.ts';
import type { AgentCapabilitiesView, AgentView } from './schemas.ts';

function agent(overrides: Partial<AgentView> = {}): AgentView {
  return {
    id: 'agent-1',
    name: 'OpenClaud 测试',
    description: null,
    presetKey: null,
    adapterType: 'external',
    platformId: 'openclaud',
    connectionState: 'unverified',
    command: null,
    args: [],
    detectArgs: ['--version'],
    envKeys: [],
    env: {},
    teamId: 'team-a',
    cwd: null,
    deviceId: null,
    scope: 'remote',
    enabled: true,
    installedVersion: null,
    models: [],
    health: 'unknown',
    healthDetail: null,
    lastHeartbeatAt: null,
    maxConcurrentRuns: 2,
    modelRef: null,
    autoProcessMode: 'assigned',
    autoProcessLabels: [],
    adapterConfig: {},
    platformConfig: { mcpServerName: 'daxe', mcpMode: 'bridge' },
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

function capabilities(): AgentCapabilitiesView {
  return {
    agentId: 'agent-1',
    platformId: 'openclaud',
    legacy: false,
    connection: 'bridge',
    restriction: null,
    items: [
      { key: 'mcp', state: 'configured', ready: false, detail: '密钥已生成，无实连心跳' },
      { key: 'memory', state: 'configured', ready: false, detail: '凭据已配置，未实连' },
      { key: 'dispatcher', state: 'configured', ready: false, detail: '自动处理模式已配置' },
      { key: 'executor', state: 'unavailable', ready: false, detail: '无本机适配器' },
    ],
    observedAt: '2026-12-03T00:00:00.000Z',
  };
}

test('TAN-11037：档案保留产品名差异，默认走 Worker 桥并给出原生命令', () => {
  const profile = buildOpenClawProfile({
    agent: agent(),
    origin: 'http://127.0.0.1:5181',
    capabilities: capabilities(),
    scheduleConfigCount: 0,
    verifiedVersion: null,
    mcpProbeVerified: false,
  });
  assert.equal(profile.platformId, 'openclaud');
  assert.equal(profile.product.issueName, 'OpenClaud');
  assert.equal(profile.product.officialName, 'OpenClaw');
  assert.equal(profile.verifiedVersion, null);
  assert.equal(profile.mcp.mode, 'bridge');
  assert.equal(profile.mcp.endpoint, 'http://127.0.0.1:5181/api/agent-worker/mcp');
  assert.match(profile.mcp.client?.command ?? '', /^openclaw mcp set daxe /);
  assert.equal(profile.mcp.probeVerified, false);
  assert.deepEqual([...profile.mcp.tools], [
    'claim_issue', 'renew_issue_lease', 'report_issue_result', 'search_team_memory', 'save_team_memory',
  ]);
});

test('TAN-11037：能力状态跟随真实 capabilities，不把配置写成已验证', () => {
  const profile = buildOpenClawProfile({
    agent: agent(),
    origin: 'http://127.0.0.1:5181',
    capabilities: capabilities(),
    scheduleConfigCount: 0,
    verifiedVersion: 'openclaw 2026.12.1',
    mcpProbeVerified: true,
  });
  const byKey = Object.fromEntries(profile.capabilities.map((item) => [item.key, item]));
  assert.equal(byKey['memory']?.state, 'configured');
  assert.equal(byKey['cycleSync']?.state, 'partial');
  assert.match(byKey['cycleSync']?.detail ?? '', /尚无绑定/);
  assert.equal(byKey['mcpTools']?.state, 'configured');
  assert.equal(byKey['crossPlatformDispatch']?.state, 'configured');
  assert.equal(profile.verifiedVersion, 'openclaw 2026.12.1');
  assert.ok(profile.unsupported.some((item) => item.includes('未验证')));
});

test('TAN-11037：有调度配置时目标分析仍只标已配置', () => {
  const profile = buildOpenClawProfile({
    agent: agent({ platformConfig: { mcpMode: 'native' } }),
    origin: 'https://daxe.example',
    capabilities: capabilities(),
    scheduleConfigCount: 2,
    verifiedVersion: null,
    mcpProbeVerified: false,
  });
  const byKey = Object.fromEntries(profile.capabilities.map((item) => [item.key, item]));
  assert.equal(profile.mcp.mode, 'native');
  assert.equal(profile.mcp.endpoint, 'https://daxe.example/api/mcp');
  assert.equal(byKey['cycleSync']?.state, 'configured');
  assert.match(byKey['cycleSync']?.detail ?? '', /2 条/);
  assert.equal(byKey['goalAnalysis']?.state, 'configured');
  assert.equal(byKey['issueCrud']?.state, 'partial');
});
