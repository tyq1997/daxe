import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSuperAgentProfile } from './superagent-profile.ts';
import type { AgentView } from './schemas.ts';

const agent = {
  id: 'agent-sa-1',
  adapterType: 'superagent',
  platformId: 'deepseek-superagent',
  args: [
    '--base-url',
    'http://127.0.0.1:3082',
    '--chat-id',
    'daxe-w1',
    '--actor-id',
    'daxe',
    '--profile',
    'superagent',
  ],
  teamId: 'team-1',
  health: 'unknown',
  installedVersion: null,
} as unknown as AgentView;

test('档案只暴露真实接口：异步 intake + ticket 轮询，不声称结构化输出或 resume', () => {
  const profile = buildSuperAgentProfile({
    agent,
    origin: 'http://127.0.0.1:5181',
    memoryConfigured: true,
    workerKeyPresent: true,
    probe: { reachable: true, status: 'ready', detail: 'ready', version: null },
  });
  assert.equal(profile.supported, true);
  assert.equal(profile.execution.intake, true);
  assert.equal(profile.execution.resultPoll, true);
  assert.equal(profile.execution.structuredOutput, false);
  assert.equal(profile.execution.resume, false);
  assert.equal(profile.setup.status, 'ready');
  assert.equal(profile.team.canBeDispatcher, true);
  assert.equal(profile.mcp.options[0]?.mode, 'native-patch');
  assert.equal(profile.mcp.options[0]?.client.format, 'superagent-cordis-yaml');
  assert.match(profile.mcp.options[0]?.client.content ?? '', /dsh-mcp-client/);
  assert.match(profile.mcp.options[0]?.client.configPath ?? '', /cordis\.patch\.yml$/);
  assert.equal(profile.mcp.options[1]?.available, false);
  assert.equal(profile.mcp.options[1]?.client.format, 'mcp-json');
  assert.match(profile.mcp.options[1]?.reason ?? '', /暂不支持/);
  assert.equal(
    profile.capabilities.every((item) => item.source === 'daxe'),
    true,
  );
  assert.match(profile.unsupported.join('\n'), /暂不支持/);
});

test('setup 未完成时不把 Agent 标成可调度，并保留阻塞证据', () => {
  const profile = buildSuperAgentProfile({
    agent,
    origin: 'http://127.0.0.1:5181',
    memoryConfigured: false,
    workerKeyPresent: false,
    probe: {
      reachable: true,
      status: 'setup-pending',
      detail: 'repositoryUnset: The GitHub Source names no repository.',
      version: null,
    },
  });
  assert.equal(profile.team.canBeDispatcher, false);
  assert.match(profile.team.dispatcherReason, /repositoryUnset/);
  assert.equal(
    profile.capabilities.find((item) => item.key === 'periodic-sync')?.state,
    'unavailable',
  );
  assert.equal(
    profile.capabilities.find((item) => item.key === 'issue-crud')?.state,
    'unavailable',
  );
  assert.equal(profile.team.memoryConfigured, false);
});

test('未知参数与非回环地址直接判为不支持，不生成可用的 MCP 配置', () => {
  const broken = {
    ...agent,
    args: ['--base-url', 'http://127.0.0.1:3082', '--danger', 'yes'],
  } as AgentView;
  const profile = buildSuperAgentProfile({
    agent: broken,
    origin: 'http://127.0.0.1:5181',
    memoryConfigured: false,
    workerKeyPresent: true,
  });
  assert.equal(profile.supported, false);
  assert.match(profile.reason ?? '', /--danger/);
  assert.equal(profile.team.canBeDispatcher, false);
});
