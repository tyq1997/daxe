import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDoubaoProfile, DOUBAO_CHANNEL_TOOLS } from './doubao-profile.ts';
import type { AgentView } from './schemas.ts';

function agent(overrides: Partial<AgentView> = {}): AgentView {
  return {
    id: 'agent-doubao',
    name: '豆包助理',
    description: null,
    presetKey: null,
    adapterType: 'external',
    platformId: 'doubao',
    connectionState: 'unverified',
    command: null,
    args: [],
    detectArgs: [],
    envKeys: [],
    env: {},
    teamId: null,
    adapterConfig: {},
    platformConfig: {},
    cwd: null,
    deviceId: null,
    scope: 'remote',
    enabled: true,
    installedVersion: null,
    models: [],
    health: 'unknown',
    healthDetail: null,
    lastHeartbeatAt: null,
    maxConcurrentRuns: 1,
    modelRef: null,
    autoProcessMode: 'off',
    autoProcessLabels: [],
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

test('TAN-11034：本机只有回环入口时，只给桌面连接器，方舟明确阻塞', () => {
  const profile = buildDoubaoProfile({
    agent: agent(),
    localOrigin: 'http://127.0.0.1:5181',
    publicOrigin: null,
    honchoConfigured: false,
    workerKeyPresent: false,
    arkKeyConfigured: false,
  });

  assert.equal(profile.supported, false);
  assert.match(profile.reason, /本机 CLI/);
  assert.equal(profile.access.recommended, 'desktop-connector');

  const desktop = profile.access.options.find((option) => option.id === 'desktop-connector')!;
  assert.equal(desktop.available, true);
  assert.equal(desktop.connector?.fields[1]?.value, 'HTTP');
  assert.match(desktop.connector?.fields[3]?.value ?? '', /Bearer </);

  const ark = profile.access.options.find((option) => option.id === 'ark-agent')!;
  assert.equal(ark.available, false);
  assert.match(ark.reason ?? '', /公网 HTTPS/);

  const byKey = Object.fromEntries(profile.capabilities.map((item) => [item.key, item]));
  assert.equal(byKey['dispatcher']?.status, 'blocked');
  assert.equal(byKey['honcho']?.status, 'blocked');
  assert.equal(byKey['issue-crud']?.status, 'blocked');
  assert.equal(byKey['result-writeback']?.status, 'blocked');

  assert.ok(profile.evidence.blockers.some((item) => item.includes('团队')));
  assert.ok(profile.evidence.blockers.some((item) => item.includes('Worker')));
  assert.ok(profile.evidence.blockers.some((item) => item.includes('实')));
  assert.equal(JSON.stringify(profile).includes('daxe_agent_'), false);
  assert.equal(profile.scheduling.daxeWakesAgent, false);
});

test('TAN-11034：团队 + Worker + 公网 HTTPS + 方舟凭据时给出两套可编程配置', () => {
  const profile = buildDoubaoProfile({
    agent: agent({ teamId: 'team-a', modelRef: 'doubao-seed-2-1-pro-260628', autoProcessMode: 'assigned' }),
    localOrigin: 'http://127.0.0.1:5181',
    publicOrigin: 'https://daxe.example',
    honchoConfigured: true,
    workerKeyPresent: true,
    arkKeyConfigured: true,
  });

  const arkAgent = profile.access.options.find((option) => option.id === 'ark-agent')!;
  assert.equal(arkAgent.available, true);
  assert.equal(arkAgent.reason, null);
  const agentBody = arkAgent.arkAgentBody as Record<string, unknown>;
  assert.deepEqual(agentBody['model'], { id: 'doubao-seed-2-1-pro-260628' });
  assert.deepEqual((agentBody['mcp_servers'] as Array<Record<string, unknown>>)[0], {
    type: 'url',
    name: 'daxe',
    url: 'https://daxe.example/api/mcp',
  });

  const responses = profile.access.options.find((option) => option.id === 'ark-responses')!;
  assert.equal(responses.available, true);
  assert.equal(responses.arkResponsesRequest?.headers['ark-beta-mcp'], 'true');

  assert.equal(profile.team.canBeDispatcher, true);
  assert.match(profile.team.dispatcherReason, /自动处理模式/);
  const byKey = Object.fromEntries(profile.capabilities.map((item) => [item.key, item]));
  assert.equal(byKey['mcp-tools']?.status, 'configured');
  assert.equal(byKey['honcho']?.status, 'configured');
  assert.equal(byKey['result-writeback']?.status, 'configured');
});

test('TAN-11034：只读 Worker 密钥不能回写结果', () => {
  const profile = buildDoubaoProfile({
    agent: agent({ teamId: 'team-a' }),
    localOrigin: 'http://127.0.0.1:5181',
    publicOrigin: null,
    honchoConfigured: true,
    workerKeyPresent: true,
    workerScopes: ['read'],
    arkKeyConfigured: false,
  });
  const writeback = profile.capabilities.find((item) => item.key === 'result-writeback')!;
  assert.equal(writeback.status, 'blocked');
  assert.match(writeback.detail, /需要 write 权限/);
  const worker = profile.access.options[0]!.channels.find((item) => item.key === 'worker')!;
  assert.match(worker.detail, /scopes: read/);
});

test('TAN-11034：两个 MCP 入口的工具集必须按真实实现区分', () => {
  const native = DOUBAO_CHANNEL_TOOLS.native.tools as readonly string[];
  const worker = DOUBAO_CHANNEL_TOOLS.worker.tools as readonly string[];
  assert.ok(native.includes('create_issue'));
  assert.ok(native.includes('start_run'));
  assert.equal(native.includes('claim_issue'), false, '用户作用域入口不提供认领');
  assert.deepEqual([...worker], [
    'claim_issue',
    'renew_issue_lease',
    'report_issue_result',
    'search_team_memory',
    'save_team_memory',
  ]);
  assert.equal(worker.includes('create_issue'), false, 'Worker 入口不暴露事项 CRUD');
});
