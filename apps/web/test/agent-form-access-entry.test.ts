import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EMPTY_FORM,
  fromAgent,
  toAgentPayload,
  validateAgentForm,
} from '../src/features/agents/logic.ts';
import type { AgentRecord } from '../src/features/agents/types.ts';

test('TAN-11067：三种运行接入入口与 MCP 工具通道分别落库', () => {
  const cli = {
    ...EMPTY_FORM,
    name: '已安装 CLI',
    command: 'node',
    args: 'fake-cli.mjs',
    allowedDirs: '/work/a, /work/b',
  };
  assert.deepEqual(validateAgentForm(cli), {});
  const cliPayload = toAgentPayload(cli) as Record<string, unknown>;
  assert.equal(cliPayload['adapterType'], 'codex');
  assert.deepEqual((cliPayload['adapterConfig'] as Record<string, unknown>)['runtime'], {
    accessMode: 'installed-cli',
    mcpChannel: 'none',
    allowedDirs: ['/work/a', '/work/b'],
  });

  const acp = {
    ...EMPTY_FORM,
    name: 'ACP 示例',
    platformId: '' as const,
    adapterType: 'acp',
    accessMode: 'acp' as const,
    mcpChannel: 'native' as const,
    command: 'fake-acp',
    cwd: '/work/acp',
  };
  assert.deepEqual(validateAgentForm(acp), {});
  const acpPayload = toAgentPayload(acp) as Record<string, unknown>;
  assert.equal(acpPayload['adapterType'], 'acp');
  assert.deepEqual((acpPayload['adapterConfig'] as Record<string, unknown>)['runtime'], {
    accessMode: 'acp',
    mcpChannel: 'native',
  });

  const worker = {
    ...EMPTY_FORM,
    name: '第三方 Worker',
    platformId: '' as const,
    adapterType: 'external',
    accessMode: 'authorized-worker' as const,
    mcpChannel: 'bridge' as const,
    teamId: 'team-c12',
    command: '',
  };
  assert.deepEqual(validateAgentForm(worker), {});
  const workerPayload = toAgentPayload(worker) as Record<string, unknown>;
  assert.equal(workerPayload['adapterType'], 'external');
  assert.deepEqual((workerPayload['adapterConfig'] as Record<string, unknown>)['runtime'], {
    accessMode: 'authorized-worker',
    mcpChannel: 'bridge',
  });
  assert.equal('command' in workerPayload, false);

  const invalid = { ...worker, mcpChannel: 'none' as const };
  assert.match(validateAgentForm(invalid)['mcpChannel'] ?? '', /bridge|native/);
});

test('TAN-11067：编辑回填保留接入模式与工具通道', () => {
  const agent = {
    id: 'agent-c12',
    name: 'ACP 示例',
    adapterType: 'acp',
    platformId: null,
    args: [],
    env: {},
    models: [],
    autoProcessLabels: [],
    adapterConfig: { runtime: { accessMode: 'acp', mcpChannel: 'native', allowedDirs: ['/work/acp'] } },
  } as unknown as AgentRecord;
  const values = fromAgent(agent);
  assert.equal(values.accessMode, 'acp');
  assert.equal(values.mcpChannel, 'native');
  assert.equal(values.allowedDirs, '/work/acp');
});
