import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_TYPES,
  buildCreatePayload,
  canGoNext,
  detectRequest,
  initialState,
  nextStep,
  prevStep,
  probeBadge,
  probeSummary,
  type WizardState,
} from './model.ts';

function state(patch: Partial<WizardState> = {}): WizardState {
  return { ...initialState({ serverUrl: 'https://www.daxe.online' }), ...patch };
}

test('步骤：本机跳过设备；远程必须选设备', () => {
  const local = state();
  assert.equal(nextStep(local).step, 'origin');
  const remote = state({ mode: 'remote' });
  assert.equal(canGoNext(remote), false);
  assert.equal(nextStep(remote).step, 'mode');
  assert.equal(nextStep({ ...remote, deviceId: 'd1' }).step, 'device');
});

test('校验：名称必填；扣子必须 token+botId；未选来源不能前进', () => {
  assert.equal(canGoNext(state({ step: 'origin', existing: null })), false);
  assert.equal(canGoNext(state({ step: 'config', name: '' })), false);
  assert.equal(canGoNext(state({ step: 'config', name: 'A', agentType: 'coze' })), false);
  assert.equal(canGoNext(state({ step: 'config', name: 'A', agentType: 'coze', token: 't', botId: 'b' })), true);
});

test('上一步在首步不越界；错误提示清空', () => {
  assert.equal(prevStep(state()).step, 'mode');
  const withError = state({ step: 'origin', existing: null, error: 'x' });
  assert.equal(nextStep(withError).error, '请先完成当前步骤必填项');
});

test('buildCreatePayload：本机/远程、扣子配置、名称校验', () => {
  const local = buildCreatePayload(state({ name: ' 本机 DSH ', agentType: 'dsh' }));
  assert.equal(local['adapterType'], 'dsh');
  assert.equal(local['name'], '本机 DSH');
  assert.equal(local['deviceId'], undefined);

  const remote = buildCreatePayload(state({ name: 'R', mode: 'remote', deviceId: 'dev-1', agentType: 'codex' }));
  assert.equal(remote['deviceId'], 'dev-1');
  assert.equal(remote['adapterType'], 'codex');

  // 扣子未开放：明确报错（凭据需走密钥保险库），不再发非法 config/env
  assert.throws(
    () => buildCreatePayload(state({ name: 'C', agentType: 'coze', token: ' tok ', botId: ' bot ' })),
    /未开放|保险库/,
  );

  assert.throws(() => buildCreatePayload(state({ name: ' ' })));
  assert.throws(() => buildCreatePayload(state({ name: 'C', agentType: 'coze' })));
});

test('探测摘要与徽标：未探测/部分可用/各状态', () => {
  assert.equal(probeSummary([]), '尚未探测');
  assert.equal(
    probeSummary([
      { kind: 'dsh', installed: true, version: '1.0.0', status: 'ok' },
      { kind: 'codex', installed: false, version: null, status: 'missing' },
    ]),
    '1/2 个 Agent 可用',
  );
  assert.equal(probeBadge({ kind: 'dsh', installed: true, version: '1.0.0', status: 'ok' }), '可用 1.0.0');
  assert.equal(probeBadge({ kind: 'dsh', installed: true, version: null, status: 'logged-out' }), '未登录');
  assert.equal(probeBadge({ kind: 'dsh', installed: false, version: null, status: 'timeout' }), '探测超时');
  assert.ok(AGENT_TYPES.some(type => type.key === 'antigravity'));
  assert.equal(buildCreatePayload({ ...initialState(), name: 'Antigravity', agentType: 'antigravity' }).command, 'agy');
});

test('创建载荷：本机 DSH 带 presetKey/command/args，可被 CreateAgentSchema 接受', () => {
  const payload = buildCreatePayload(state({ name: 'DSH 本机', agentType: 'dsh' }));
  assert.equal(payload.adapterType, 'dsh');
  assert.equal(payload.presetKey, 'dsh');
  assert.equal(payload.command, 'dsh');
  assert.deepEqual(payload.args, ['--headless', '--json', '--prompt']);
  assert.deepEqual(payload.detectArgs, ['--version']);
  assert.equal(payload.config, undefined);
});

test('创建载荷：远程带 deviceId；扣子明确拒绝', () => {
  const payload = buildCreatePayload(
    state({ name: 'Remote', agentType: 'codex', mode: 'remote', deviceId: 'dev-1' }),
  );
  assert.equal(payload.deviceId, 'dev-1');
  assert.equal(payload.command, 'codex');
  assert.throws(() => buildCreatePayload(state({ name: 'C', agentType: 'coze', token: 't', botId: 'b' })), /未开放/);
});

test('探测请求使用各 CLI 的真实 --version', () => {
  assert.deepEqual(detectRequest(state({ agentType: 'codex' })), { command: 'codex', args: ['--version'] });
  assert.deepEqual(detectRequest(state({ agentType: 'claude' })), { command: 'claude', args: ['--version'] });
  assert.throws(() => detectRequest(state({ agentType: 'coze' })));
});
