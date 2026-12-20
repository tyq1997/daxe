import assert from 'node:assert/strict';
import { AGENT_PLATFORM_IDS } from '@daex/core/agent-platforms';
import test from 'node:test';
import {
  EMPTY_FORM,
  agentPlatformOptions,
  codexDisplayAgents,
  HEALTH_LABEL,
  STATUS_COLOR,
  computeRunStats,
  formatDuration,
  formatHeartbeat,
  fromAgent,
  argOptionValue,
  envValue,
  withArgOption,
  withEnvValue,
  sortAgents,
  statusLabel,
  toAgentPayload,
  validateAgentForm,
} from '../src/features/agents/logic.ts';
import type { AgentRecord } from '../src/features/agents/types.ts';

function agent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'a1',
    name: 'Codex',
    description: null,
    presetKey: 'codex',
    adapterType: 'codex',
    command: 'codex',
    args: ['exec', '--json'],
    env: { FOO: 'bar' },
    cwd: 'C:/repo',
    deviceId: null,
    scope: 'local',
    enabled: true,
    installedVersion: null,
    models: ['gpt-5-codex'],
    health: 'connected',
    healthDetail: null,
    lastHeartbeatAt: null,
    maxConcurrentRuns: 2,
    modelRef: 'deepseek/deepseek-chat',
    autoProcessMode: 'assigned',
    autoProcessLabels: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

test('状态与健康度映射：5 种实时状态 + 5 种健康标签', () => {
  assert.equal(statusLabel('working'), '工作中');
  assert.equal(statusLabel(undefined), '离线');
  assert.equal(HEALTH_LABEL.missing, '未安装');
  assert.equal(STATUS_COLOR.working, '#2f81f7');
});

test('本机共用历史的 Codex 默认入口合并，独立目录或远程连接继续单独显示', () => {
  const regular = agent({ id: 'default', cwd: null });
  const duplicate = agent({ id: 'cli', name: 'Codex CLI', cwd: null, health: 'unknown' });
  const scoped = agent({ id: 'scoped', name: 'Codex CLI', cwd: null, env: { codex_home: 'C:/profiles/work' } });
  const remote = agent({ id: 'remote', scope: 'remote', cwd: null });
  const { primary, items, aliases } = codexDisplayAgents([duplicate, regular, scoped, remote]);
  assert.equal(primary?.id, regular.id);
  assert.deepEqual(items.map(({ id }) => id), ['default', 'scoped', 'remote']);
  assert.ok(aliases.has(duplicate.id));
  assert.equal(codexDisplayAgents([duplicate]).items[0]?.name, 'Codex');
});

test('耗时/心跳格式化：秒/分/小时与缺省', () => {
  assert.equal(formatDuration(null), '—');
  assert.equal(formatDuration(8_000), '8s');
  assert.equal(formatDuration(192_000), '3m 12s');
  assert.equal(formatDuration(3_720_000), '1h 02m');
  assert.equal(formatHeartbeat(null), '—');
  const now = Date.parse('2026-01-01T00:01:00.000Z');
  assert.equal(formatHeartbeat('2026-01-01T00:00:48.000Z', now), '12s 前');
  assert.equal(formatHeartbeat('2026-01-01T00:00:00.000Z', now), '1m 前');
  assert.equal(formatHeartbeat('2025-12-31T22:01:00.000Z', now), '2h 前');
});

test('运行统计：成功率只算已结束，平均耗时只算有起止时间', () => {
  const stats = computeRunStats([
    { id: 'r1', status: 'succeeded', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:10.000Z' },
    { id: 'r2', status: 'succeeded', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:30.000Z' },
    { id: 'r3', status: 'failed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:20.000Z' },
    { id: 'r4', status: 'running', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null },
  ]);
  assert.equal(stats.total, 4);
  assert.equal(stats.succeeded, 2);
  assert.equal(stats.successRate, 67);
  assert.equal(stats.avgDurationMs, 20_000);
  assert.deepEqual(computeRunStats([]), { total: 0, succeeded: 0, successRate: 0, avgDurationMs: null });
});

test('排序：工作中优先，其余按名称', () => {
  const list = [agent({ id: 'a', name: 'B 离线' }), agent({ id: 'b', name: 'A 工作' }), agent({ id: 'c', name: 'C 空闲' })];
  const statuses: Record<string, 'working' | 'idle' | 'offline'> = { a: 'offline', b: 'working', c: 'idle' };
  const sorted = sortAgents(list, (item) => statuses[item.id] as 'working' | 'idle' | 'offline');
  assert.deepEqual(sorted.map((item) => item.id), ['b', 'c', 'a']);
});

test('表单校验：必填/env 格式/控制字符', () => {
  assert.deepEqual(validateAgentForm({ ...EMPTY_FORM, name: 'x', command: 'codex' }), {});
  const missing = validateAgentForm(EMPTY_FORM);
  assert.equal(missing['name'], '名称必填');
  assert.equal(missing['command'], '命令必填（例如 codex 或绝对路径）');

  const badEnv = validateAgentForm({ ...EMPTY_FORM, name: 'x', command: 'c', env: 'NOT VALID' });
  assert.match(badEnv['env'] ?? '', /KEY=VALUE/);

  const newlineCommand = validateAgentForm({ ...EMPTY_FORM, name: 'x', command: 'codex\nrm -rf' });
  assert.match(newlineCommand['command'] ?? '', /换行/);
});

test('payload 转换：args/env/models 规范化，env 空行忽略', () => {
  const payload = toAgentPayload({
    ...EMPTY_FORM,
    name: '  测试  ',
    command: ' codex ',
    args: 'exec   --json\n-',
    env: 'A=1\n\nB = two words ',
    models: 'm1, m2',
    modelRef: 'p/m',
  });
  assert.equal(payload['name'], '测试');
  assert.equal(payload['command'], 'codex');
  assert.deepEqual(payload['args'], ['exec', '--json', '-']);
  assert.deepEqual(payload['env'], { A: '1', B: 'two words' });
  assert.deepEqual(payload['models'], ['m1', 'm2']);
  assert.equal('maxConcurrentRuns' in payload, false);
  assert.equal(payload['modelRef'], 'p/m');
  assert.equal(payload['autoProcessMode'], 'off', '新建表单默认关闭派单');
  assert.deepEqual(payload['autoProcessLabels'], []);
});

test('编辑回填：agent → 表单值可往返', () => {
  const values = fromAgent(agent());
  assert.equal(values.name, 'Codex');
  assert.equal(values.args, 'exec --json');
  assert.equal(values.env, 'FOO=bar');
  assert.equal(values.modelRef, 'deepseek/deepseek-chat');
  assert.equal(values.autoProcessMode, 'assigned');
  assert.equal(toAgentPayload({ ...values, autoProcessMode: 'all' })['autoProcessMode'], 'all');
  assert.equal(toAgentPayload(values)['adapterType'], 'codex');
});


test('新建选择器展示规范名称，编辑旧标识与旧 adapterType 可回填', () => {
  const options = agentPlatformOptions().map(({ id }) => id);
  for (const id of [
    'codex', 'grok', 'workbuddy', 'coze', 'doubao',
    'anti-gravity', 'deepseek-harness', 'openclaw', 'deepseek-superagent',
  ] as const) assert.ok(options.includes(id), id);
  assert.equal(new Set(options).size, options.length);
  assert.ok(!options.includes('openclaud'), '新建 OpenClaw 只提供规范入口');
  assert.ok(AGENT_PLATFORM_IDS.includes('openclaud'), '历史标识仍可读写');
  assert.ok(agentPlatformOptions('openclaud').some(({ id }) => id === 'openclaud'));
  assert.equal(fromAgent(agent({ adapterType: 'claude' })).platformId, '');
  assert.equal(fromAgent(agent({ platformId: 'codex' })).platformId, 'codex');
  assert.equal(fromAgent(agent({ adapterType: 'dsh' })).platformId, 'deepseek-harness');
});

test('TAN-11032：WorkBuddy 必选团队，本机 shim 命令可选且留空不下发', () => {
  const base = {
    ...EMPTY_FORM, name: 'WorkBuddy', platformId: 'workbuddy' as const, adapterType: 'workbuddy' as const,
  };
  assert.match(validateAgentForm(base)['teamId'] ?? '', /团队/);
  const withTeam = { ...base, teamId: 'team-a' };
  assert.deepEqual(validateAgentForm(withTeam), {});
  const withoutCommand = toAgentPayload(withTeam);
  assert.equal(withoutCommand['platformId'], 'workbuddy');
  assert.equal(withoutCommand['teamId'], 'team-a');
  assert.equal('command' in withoutCommand, false);
  const withShim = toAgentPayload({ ...withTeam, command: 'C:/shim/workbuddy-run.cmd', args: '--json' });
  assert.equal(withShim['command'], 'C:/shim/workbuddy-run.cmd');
  assert.deepEqual(withShim['args'], ['--json']);
});

test('TAN-11024：桥接平台写入 platformId/teamId 且不落 command，本地平台保留 command', () => {
  const bridge = {
    ...EMPTY_FORM, name: '豆包', platformId: 'doubao' as const, adapterType: 'external', teamId: 'team-a',
  };
  assert.deepEqual(validateAgentForm(bridge), {});
  const bridgePayload = toAgentPayload(bridge);
  assert.equal(bridgePayload['platformId'], 'doubao');
  assert.equal(bridgePayload['adapterType'], 'external');
  assert.equal(bridgePayload['teamId'], 'team-a');
  assert.equal('command' in bridgePayload, false);

  const local = { ...EMPTY_FORM, name: 'Codex', platformId: 'codex' as const, command: 'codex' };
  assert.deepEqual(validateAgentForm(local), {});
  const localPayload = toAgentPayload(local);
  assert.equal(localPayload['platformId'], 'codex');
  assert.equal(localPayload['command'], 'codex');

  const missingTeam = { ...bridge, teamId: '' };
  assert.match(validateAgentForm(missingTeam)['teamId'] ?? '', /团队/);
});

test('TAN-11036：DSH 可选配置写回 args/env，本机 CLI 也能绑定团队', () => {
  let values = { ...EMPTY_FORM, name: 'DSH 本地', platformId: 'deepseek-harness' as const, adapterType: 'dsh' as const, command: 'dsh.cmd' };
  values = { ...values, args: withArgOption(values.args, '--permission-mode', 'read-only') };
  values = { ...values, args: withArgOption(values.args, '--patch', 'C:/mcp.yml') };
  values = { ...values, env: withEnvValue(values.env, 'DAEX_DSH_TIMEOUT_MS', '120000') };
  values = { ...values, teamId: 'team-a' };

  assert.equal(argOptionValue(values.args, '--permission-mode'), 'read-only');
  assert.equal(argOptionValue(values.args, '--patch'), 'C:/mcp.yml');
  assert.equal(envValue(values.env, 'DAEX_DSH_TIMEOUT_MS'), '120000');
  assert.deepEqual(validateAgentForm(values), {});
  const payload = toAgentPayload(values);
  assert.equal(payload['teamId'], 'team-a');
  assert.ok((payload['args'] as string[]).includes('--patch'));
  assert.equal((payload['env'] as Record<string, string>)['DAEX_DSH_TIMEOUT_MS'], '120000');

  // 清空选项后不应残留旧值
  const cleared = withArgOption(withArgOption(values.args, '--patch', ''), '--permission-mode', '');
  assert.equal(argOptionValue(cleared, '--patch'), '');
  assert.equal(argOptionValue(cleared, '--permission-mode'), '');
  assert.equal(envValue(withEnvValue(values.env, 'DAEX_DSH_TIMEOUT_MS', ''), 'DAEX_DSH_TIMEOUT_MS'), '');
});

test('TAN-11037：OpenClaud 可选配置只在该平台落库，且校验服务器名', () => {
  const values = {
    ...EMPTY_FORM,
    name: 'OpenClaud',
    platformId: 'openclaud' as const,
    adapterType: 'external',
    teamId: 'team-a',
    openclawMcpServerName: 'daxe',
    openclawMcpMode: 'bridge' as const,
  };
  assert.deepEqual(validateAgentForm(values), {});
  const payload = toAgentPayload(values);
  assert.deepEqual(payload['platformConfig'], { mcpServerName: 'daxe', mcpMode: 'bridge' });
  const canonical = { ...values, platformId: 'openclaw' as const, openclawMcpServerName: 'my-workspace', openclawMcpMode: 'native' as const };
  assert.deepEqual(toAgentPayload(canonical)['platformConfig'], { mcpServerName: 'my-workspace', mcpMode: 'native' });
  assert.match(validateAgentForm({ ...canonical, openclawMcpServerName: '__proto__' })['openclawMcpServerName'] ?? '', /服务器名/);
  assert.equal('command' in payload, false);
  assert.equal(toAgentPayload({ ...values, platformId: 'doubao' })['platformConfig'], undefined);

  const invalid = { ...values, openclawMcpServerName: '__proto__' };
  assert.match(validateAgentForm(invalid)['openclawMcpServerName'] ?? '', /服务器名/);
  const filled = fromAgent(agent({ platformId: 'openclaud', platformConfig: { mcpServerName: 'daxe-prod', mcpMode: 'native' } }));
  assert.equal(filled.openclawMcpServerName, 'daxe-prod');
  assert.equal(filled.openclawMcpMode, 'native');
});

test('TAN-11241：Trae 平台可选且以 acp 接入、默认命令 traecli acp serve', () => {
  const trae = agentPlatformOptions().find(({ id }) => id === 'trae');
  assert.ok(trae);
  assert.equal(trae.label, 'Trae');
  assert.equal(trae.adapterType, 'acp');
  assert.equal(trae.command, 'traecli');
  assert.deepEqual(trae.args, ['acp', 'serve']);
  assert.deepEqual(trae.detectArgs, ['--version']);
  assert.equal(trae.localCli, true);
  assert.equal(trae.adapterImplemented, true);
  const values = {
    ...EMPTY_FORM,
    name: 'Trae',
    platformId: 'trae' as const,
    adapterType: 'acp',
    accessMode: 'acp' as const,
    command: 'traecli',
    args: 'acp serve',
  };
  assert.deepEqual(validateAgentForm(values), {});
  const payload = toAgentPayload(values);
  assert.equal(payload['platformId'], 'trae');
  assert.equal(payload['adapterType'], 'acp');
  assert.equal(payload['command'], 'traecli');
  assert.deepEqual(payload['args'], ['acp', 'serve']);
  assert.deepEqual(payload['adapterConfig'], { runtime: { accessMode: 'acp', mcpChannel: 'none' } });
});
