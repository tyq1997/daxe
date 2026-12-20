import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CODEX_APP_SERVER_METHODS,
  CODEX_MCP_CONFIG_PATH,
  CODEX_PLATFORM_FACTS,
  CODEX_UNSUPPORTED,
  buildCodexAppServerArgs,
  buildCodexExecArgs,
  codexAppServerApprovalResult,
  buildCodexMcpAddCommand,
  buildCodexMcpToml,
  codexAppServerThreadStartParams,
  codexAppServerTurnStartParams,
  isCodexAppServerConfig,
  parseCodexExecArgs,
} from './codex-cli.ts';

test('buildCodexExecArgs：顺序与实测 CLI 一致，且不下发 --ask-for-approval', () => {
  assert.deepEqual(buildCodexExecArgs(), ['exec', '--json', '--skip-git-repo-check', '-']);
  assert.deepEqual(
    buildCodexExecArgs({
      cwd: '/repo',
      model: 'gpt-5-codex',
      sandbox: 'workspace-write',
      approval: 'never',
      outputSchema: '/tmp/schema.json',
      lastMessageFile: '/tmp/last.txt',
      extraArgs: ['--ephemeral'],
    }),
    [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-C',
      '/repo',
      '--model',
      'gpt-5-codex',
      '--sandbox',
      'workspace-write',
      '-c',
      'approval_policy=never',
      '--output-schema',
      '/tmp/schema.json',
      '-o',
      '/tmp/last.txt',
      '--ephemeral',
      '-',
    ],
  );
  assert.equal(buildCodexExecArgs({ approval: 'on-request' }).includes('--ask-for-approval'), false);
});

test('buildCodexExecArgs：json=false 时不带 --json', () => {
  assert.deepEqual(buildCodexExecArgs({ json: false }), ['exec', '--skip-git-repo-check', '-']);
});

test('TAN-11214：Codex 原生 resume 参数（UUID 在选项之后、prompt 仍走 stdin）', () => {
  assert.deepEqual(
    buildCodexExecArgs({
      resumeSessionId: '019e1fb4-7133-7fd3-a0c5-5676d856a7ff',
      cwd: '/repo',
      sandbox: 'read-only',
      approval: 'never',
    }),
    [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-C',
      '/repo',
      '--sandbox',
      'read-only',
      '-c',
      'approval_policy=never',
      '019e1fb4-7133-7fd3-a0c5-5676d856a7ff',
      '-',
    ],
  );
  const parsed = parseCodexExecArgs(['exec', 'resume', 'session-uuid-1', '--json']);
  assert.equal(parsed.options.resumeSessionId, 'session-uuid-1');
  assert.deepEqual(parsed.unknown, []);
});

test('parseCodexExecArgs：往返一致', () => {
  const args = buildCodexExecArgs({
    cwd: '/repo',
    model: 'gpt-5-codex',
    sandbox: 'read-only',
    approval: 'on-request',
    outputSchema: '/tmp/schema.json',
  });
  const parsed = parseCodexExecArgs(args);
  assert.deepEqual(parsed.options, {
    cwd: '/repo',
    model: 'gpt-5-codex',
    sandbox: 'read-only',
    approval: 'on-request',
    outputSchema: '/tmp/schema.json',
  });
  assert.deepEqual(parsed.rejected, []);
  assert.deepEqual(parsed.unknown, []);
});

test('parseCodexExecArgs：历史配置里的 --ask-for-approval 被转成 approval_policy 并标记', () => {
  const parsed = parseCodexExecArgs([
    'exec',
    '--json',
    '-C',
    '/repo',
    '--sandbox',
    'read-only',
    '--ask-for-approval',
    'never',
    '-',
  ]);
  assert.equal(parsed.options.approval, 'never');
  assert.deepEqual(parsed.rejected, ['--ask-for-approval never']);
  // 重新生成时不再出现被 CLI 拒绝的开关
  assert.equal(
    buildCodexExecArgs(parsed.options).includes('--ask-for-approval'),
    false,
  );
});

test('parseCodexExecArgs：非法沙箱/审批值不静默接受', () => {
  const parsed = parseCodexExecArgs(['--sandbox', 'yolo', '--ask-for-approval', 'maybe']);
  assert.equal(parsed.options.sandbox, undefined);
  assert.equal(parsed.options.approval, undefined);
  assert.deepEqual(parsed.rejected, ['--sandbox yolo', '--ask-for-approval maybe']);
});

test('buildCodexMcpToml：与 codex mcp add 实际写出的 TOML 一致', () => {
  const toml = buildCodexMcpToml({
    url: 'http://127.0.0.1:5181/api/mcp',
    bearerTokenEnvVar: 'DAEX_MCP_TOKEN',
  });
  assert.equal(
    toml,
    '[mcp_servers.daxe]\nurl = "http://127.0.0.1:5181/api/mcp"\nbearer_token_env_var = "DAEX_MCP_TOKEN"\n',
  );
});

test('buildCodexMcpToml：自定义名称与转义', () => {
  const toml = buildCodexMcpToml({
    name: 'daxe-worker',
    url: 'https://example.com/api/agent-worker/mcp',
    bearerTokenEnvVar: 'DAEX_AGENT_TOKEN',
  });
  assert.match(toml, /^\[mcp_servers\.daxe-worker\]$/m);
  assert.match(toml, /bearer_token_env_var = "DAEX_AGENT_TOKEN"/);
});

test('buildCodexMcpAddCommand：URL 含空白时加引号', () => {
  assert.equal(
    buildCodexMcpAddCommand({ url: 'http://127.0.0.1:5181/api/mcp', bearerTokenEnvVar: 'DAEX_MCP_TOKEN' }),
    'codex mcp add daxe --url http://127.0.0.1:5181/api/mcp --bearer-token-env-var DAEX_MCP_TOKEN',
  );
  assert.match(buildCodexMcpAddCommand({ url: 'http://a b/mcp' }), /--url 'http:\/\/a b\/mcp'/);
});

test('TAN-11057：App Server 参数与请求与 exec 入口独立', () => {
  assert.deepEqual(buildCodexAppServerArgs(), ['app-server']);
  assert.deepEqual(buildCodexAppServerArgs({ listen: 'stdio://' }), [
    'app-server',
    '--listen',
    'stdio://',
  ]);
  assert.deepEqual(buildCodexExecArgs(), ['exec', '--json', '--skip-git-repo-check', '-']);
  assert.deepEqual(
    codexAppServerThreadStartParams({
      cwd: 'C:/work/repo',
      model: 'gpt-5-codex',
      sandbox: 'workspace-write',
      approval: 'on-request',
    }),
    {
      cwd: 'C:/work/repo',
      model: 'gpt-5-codex',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      serviceName: 'daex',
    },
  );
  assert.equal(
    codexAppServerThreadStartParams({ cwd: '/repo', approval: 'on-failure' })['approvalPolicy'],
    'on-request',
    '0.174.0 的 AskForApproval 没有 on-failure',
  );
  assert.deepEqual(
    codexAppServerTurnStartParams({ threadId: 'thr_1', prompt: 'hi' }),
    { threadId: 'thr_1', input: [{ type: 'text', text: 'hi' }] },
  );
  assert.equal(CODEX_APP_SERVER_METHODS.turnInterrupt, 'turn/interrupt');
});

test('TAN-11057：审批回复与默认登录配置识别', () => {
  assert.deepEqual(codexAppServerApprovalResult('item/commandExecution/requestApproval', 'accept'), {
    decision: 'accept',
  });
  assert.deepEqual(codexAppServerApprovalResult('item/fileChange/requestApproval', 'reject'), {
    decision: 'decline',
  });
  assert.deepEqual(
    codexAppServerApprovalResult('item/commandExecution/requestApproval', 'reject', [
      'accept',
      'decline',
    ]),
    { decision: 'decline' },
  );
  const permissions = codexAppServerApprovalResult('item/permissions/requestApproval', 'accept');
  assert.equal(permissions['scope'], 'turn');
  assert.equal(isCodexAppServerConfig({ codex: { transport: 'app-server' } }), true);
  assert.equal(isCodexAppServerConfig({ codex: { transport: 'exec' } }), false);
  assert.equal(isCodexAppServerConfig(null), false);
  const appServerFact = CODEX_PLATFORM_FACTS.find((fact) => fact.key === 'appServer.nativeThread');
  assert.equal(appServerFact?.verified, false, '没有真实运行证据不得标为已验证');
});

test('平台事实：桌面 App 的 MCP 图形入口标为未验证，不许当已支持', () => {
  const desktopUi = CODEX_PLATFORM_FACTS.find((fact) => fact.key === 'desktop.mcpUi');
  assert.equal(desktopUi?.verified, false);
  assert.equal(CODEX_MCP_CONFIG_PATH, '$CODEX_HOME/config.toml');
  assert.ok(CODEX_UNSUPPORTED.some((item) => item.includes('--ask-for-approval')));
});
