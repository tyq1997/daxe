import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAntigravityProfile } from './antigravity-profile.ts';

function agent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'agent-1',
    name: '反重力',
    description: null,
    presetKey: null,
    platformId: 'anti-gravity',
    adapterType: 'antigravity',
    command: 'agy',
    args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '-p', '旧正文', '--mode', 'accept-edits', '--sandbox'],
    env: {},
    cwd: null,
    deviceId: null,
    scope: 'local',
    enabled: true,
    installedVersion: '1.5.23',
    models: [],
    health: 'unknown',
    healthDetail: null,
    lastHeartbeatAt: null,
    maxConcurrentRuns: 2,
    modelRef: null,
    autoProcessMode: 'off',
    autoProcessLabels: [],
    teamId: 'team-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

const context = (overrides: Record<string, unknown> = {}) => ({
  agent: agent() as never,
  origin: 'http://127.0.0.1:5181/',
  honchoConfigured: true,
  workerKeyPresent: true,
  ...overrides,
});

test('档案：真实启动参数、丢弃的 -p、版本来自实测', () => {
  const profile = buildAntigravityProfile(context());
  assert.equal(profile.supported, true);
  assert.equal(profile.verifiedVersion, '1.5.27');
  assert.equal(profile.launch.command, 'agy');
  assert.deepEqual(profile.launch.args, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    'accept-edits',
    '--sandbox',
  ]);
  assert.deepEqual(profile.launch.rejected, ['-p 旧正文']);
  assert.equal(profile.launch.promptVia, 'stdin-stream-json');
});

test('档案：两种 MCP 入口都在，Worker 通道按团队与密钥状态收敛', () => {
  const ready = buildAntigravityProfile(context());
  assert.equal(ready.mcp.options.length, 2);
  assert.equal(ready.mcp.options[0]?.mode, 'native');
  assert.equal(ready.mcp.options[0]?.available, true);
  assert.equal(ready.mcp.options[1]?.available, true);
  assert.match(ready.mcp.options[1]?.content ?? '', /serverUrl/);
  assert.equal((ready.mcp.options[1]?.content ?? '').includes('"type": "http"'), false);

  const noTeam = buildAntigravityProfile(context({
    agent: agent({ teamId: null }) as never,
    workerKeyPresent: false,
  }));
  assert.equal(noTeam.mcp.options[1]?.available, false);
  assert.match(noTeam.mcp.options[1]?.reason ?? '', /未绑定团队/);
  assert.equal(noTeam.team.canBeDispatcher, false);
});

test('档案：调度能力区分平台侧与 Daxe 侧，不伪造平台能力', () => {
  const profile = buildAntigravityProfile(context());
  const byKey = Object.fromEntries(profile.dispatch.map((item) => [item.key, item]));
  assert.equal(byKey['issue-crud']?.state, 'ready');
  assert.equal(byKey['result-writeback']?.state, 'ready');
  assert.equal(byKey['periodic-sync']?.state, 'daxe-side');
  assert.equal(byKey['goal-analysis']?.state, 'daxe-side');
  assert.equal(byKey['cross-platform-dispatch']?.state, 'daxe-side');
  assert.match(byKey['periodic-sync']?.detail ?? '', /DAEX_DISPATCH_LOOP/);
  assert.ok(profile.unsupported.some((item) => item.includes('headless')));
  assert.equal(profile.team.honchoConfigured, true);
});

test('档案：非反重力 Agent 明确 unsupported，不冒充已连接', () => {
  const profile = buildAntigravityProfile(context({
    agent: agent({ adapterType: 'custom', platformId: 'codex', command: 'other' }) as never,
  }));
  assert.equal(profile.supported, false);
  assert.equal(profile.team.canBeDispatcher, false);
  assert.match(profile.team.dispatcherReason, /不是可执行的反重力 CLI/);
});
