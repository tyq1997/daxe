import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DSH_CLI_VERIFIED_VERSION,
  DSH_PLATFORM_FACTS,
  DSH_UNSUPPORTED,
  buildDshMcpPatch,
  buildDshRunArgs,
  dshDefaultRunArgs,
  parseDshRunArgs,
} from './dsh-cli.ts';

test('真实 CLI 启动参数：patch 在 --profile 前，prompt 走 stdin', () => {
  assert.deepEqual(buildDshRunArgs(), ['--profile', 'headless', '--json', '-']);
  assert.deepEqual(
    buildDshRunArgs({
      patchFiles: ['C:/tmp/mcp.yml'],
      sessionId: 'session-1',
      permissionMode: 'read-only',
      approvalPolicy: 'never',
      addDirs: ['C:/repo/.git'],
    }),
    [
      '--patch',
      'C:/tmp/mcp.yml',
      '--profile',
      'headless',
      '--json',
      '--session-id',
      'session-1',
      '--permission-mode',
      'read-only',
      '--approval-policy',
      'never',
      '--add-dir',
      'C:/repo/.git',
      '-',
    ],
  );
  assert.deepEqual(buildDshRunArgs({ json: false }), ['--profile', 'headless', '-']);
  assert.deepEqual(dshDefaultRunArgs(), ['--profile', 'headless', '--json', '-']);
});

test('历史错误参数被识别并转换，不把 --prompt 下发给真实 CLI', () => {
  const parsed = parseDshRunArgs(['--headless', '--json', '--prompt', '打个招呼']);
  assert.deepEqual(parsed.rejected, ['--headless', '--prompt <omitted>']);
  // --prompt 的取值由下面这条单独断言（take 指向紧贴的参数）。
  const withValue = parseDshRunArgs(['--prompt', 'hi']);
  assert.deepEqual(withValue.rejected, ['--prompt <omitted>']);
  assert.deepEqual(parsed.options.profile, 'headless');

  const modern = parseDshRunArgs([
    '--patch',
    'a.yml',
    '--profile',
    'headless',
    '--json',
    '--permission-mode',
    'danger-full-access',
    '--approval-policy',
    'never',
    '-',
  ]);
  assert.deepEqual(modern.options.patchFiles, ['a.yml']);
  assert.equal(modern.options.permissionMode, 'danger-full-access');
  assert.equal(modern.options.approvalPolicy, 'never');
  assert.deepEqual(modern.rejected, []);

  const invalid = parseDshRunArgs(['--permission-mode', 'yolo', '--approval-policy', 'maybe']);
  assert.deepEqual(invalid.rejected, ['--permission-mode yolo', '--approval-policy maybe']);
});

test('原生 MCP patch 使用 insert + dsh-mcp-client，凭据只引用环境变量', () => {
  const yaml = buildDshMcpPatch({
    url: 'http://127.0.0.1:5181/api/agent-worker/mcp',
    tokenEnv: 'DAEX_AGENT_TOKEN',
    toolCallTimeoutMs: 60000,
    failOnStartupError: true,
    reconnectAttempts: 10,
  });
  assert.match(yaml, /^- insert:\n/);
  assert.match(yaml, /name: '@deepseek-ai\/dsh-mcp-client'/);
  assert.match(yaml, /serverName: 'daxe'/);
  assert.match(yaml, /transport: streamable-http/);
  assert.match(yaml, /Authorization: !!js '`Bearer \$\{process\.env\.DAEX_AGENT_TOKEN\}`'/);
  assert.match(yaml, /failOnStartupError: true/);
  assert.ok(!yaml.includes('Bearer ey'));
  assert.throws(() => buildDshMcpPatch({ url: 'x', tokenEnv: 'BAD;ENV' }), /环境变量名/);
  assert.throws(() => buildDshMcpPatch({ url: 'x', serverName: 'bad name' }), /serverName/);
});

test('平台事实与不支持清单来自真实核对，不编造能力', () => {
  assert.equal(DSH_CLI_VERIFIED_VERSION, '0.2.2-rc.5');
  assert.ok(DSH_UNSUPPORTED.some((item) => item.includes('--profile')));
  assert.ok(DSH_UNSUPPORTED.some((item) => item.includes('Daxe Memory')));
  const modelFact = DSH_PLATFORM_FACTS.find((fact) => fact.key === 'model.call');
  assert.equal(modelFact?.verified, true, 'TAN-11064 已用真实 DeepSeek Key 验证模型调用');
  const approvalFact = DSH_PLATFORM_FACTS.find((fact) => fact.key === 'approval.headless');
  assert.ok(approvalFact?.value.includes('没有实时审批响应通道'));
});
