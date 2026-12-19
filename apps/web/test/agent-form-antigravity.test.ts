import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EMPTY_FORM,
  buildAgyArgsFromForm,
  fromAgent,
  toAgentPayload,
  validateAgentForm,
} from '../src/features/agents/logic.ts';
import type { AgentRecord } from '../src/features/agents/types.ts';

const antigravityForm = () => ({
  ...EMPTY_FORM,
  name: '反重力 · 派单',
  platformId: 'anti-gravity' as const,
  adapterType: 'antigravity' as const,
  command: 'agy',
  args: '-p 旧参数',
  teamId: 'team-1',
  agyMode: 'accept-edits' as const,
  agySandbox: true,
  agySkipPermissions: false,
  agyTimeoutSeconds: '45',
  agyAddDirs: 'C:/work/extra, C:/work/other',
});

test('可选配置生成真实 agy 参数，不使用表单里的旧 args', () => {
  const values = antigravityForm();
  const args = buildAgyArgsFromForm(values);
  assert.deepEqual(args, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    'accept-edits',
    '--sandbox',
    '--print-timeout',
    '45s',
    '--add-dir',
    'C:/work/extra',
    '--add-dir',
    'C:/work/other',
  ]);
  assert.equal(args.includes('-p'), false);
});

test('payload：反重力保留团队，参数由同一份构造器生成', () => {
  const payload = toAgentPayload(antigravityForm()) as Record<string, unknown>;
  assert.equal(payload['adapterType'], 'antigravity');
  assert.equal(payload['platformId'], 'anti-gravity');
  assert.equal(payload['teamId'], 'team-1');
  assert.deepEqual(payload['args'], buildAgyArgsFromForm(antigravityForm()));
});

test('校验：超时必须为正整数；权限组合只提示不阻断', () => {
  const bad = { ...antigravityForm(), agyTimeoutSeconds: 'abc' };
  assert.match(validateAgentForm(bad)['agyTimeoutSeconds'] ?? '', /正整数/);
  const risky = { ...antigravityForm(), agyMode: 'plan' as const, agySkipPermissions: true };
  assert.equal(validateAgentForm(risky)['agySkipPermissions'], undefined);
});

test('回填：从 agent.args 解析出表单选项', () => {
  const agent: AgentRecord = {
    id: 'a1',
    name: '反重力',
    description: null,
    presetKey: null,
    adapterType: 'antigravity',
    command: 'agy',
    args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'plan', '--sandbox', '--print-timeout', '12s'],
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
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
  };
  const values = fromAgent(agent);
  assert.equal(values.agyMode, 'plan');
  assert.equal(values.agySandbox, true);
  assert.equal(values.agyTimeoutSeconds, '12');
  assert.equal(values.agyAddDirs, '');
});
