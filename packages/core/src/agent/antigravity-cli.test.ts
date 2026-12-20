import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ANTIGRAVITY_MCP_TOOL_ALLOWLIST,
  ANTIGRAVITY_UNSUPPORTED,
  ANTIGRAVITY_VERIFIED_VERSION,
  buildAgyMcpListArgs,
  buildAgyStreamArgs,
  buildAgyUserMessageLine,
  buildAgyVersionArgs,
  buildAntigravityMcpConfig,
  classifyAgyFailure,
  mapAgyEvent,
  parseAgyArgs,
  parseAgyJsonl,
} from './antigravity-cli.ts';

test('版本与 MCP 事实：只登记已核对的值', () => {
  assert.equal(ANTIGRAVITY_VERIFIED_VERSION, '1.5.27');
  assert.deepEqual(buildAgyVersionArgs(), ['--version']);
  assert.deepEqual(buildAgyMcpListArgs(), ['mcp', 'list']);
  assert.ok(ANTIGRAVITY_UNSUPPORTED.some((item) => item.includes('周期同步')));
  assert.ok(ANTIGRAVITY_MCP_TOOL_ALLOWLIST.includes('report_issue_result'));
  assert.ok(ANTIGRAVITY_MCP_TOOL_ALLOWLIST.includes('create_patrol_task'));
  assert.ok(ANTIGRAVITY_MCP_TOOL_ALLOWLIST.includes('update_patrol_capacity'));
  assert.ok(ANTIGRAVITY_MCP_TOOL_ALLOWLIST.includes('set_patrol_enabled'));
});

test('argv：stream-json 成对下发，prompt 不进命令行', () => {
  const args = buildAgyStreamArgs({
    mode: 'accept-edits',
    sandbox: true,
    timeoutSeconds: 15,
    addDirs: ['/repo', '/tmp'],
  });
  assert.deepEqual(args, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    'accept-edits',
    '--sandbox',
    '--print-timeout',
    '15s',
    '--add-dir',
    '/repo',
    '--add-dir',
    '/tmp',
  ]);
  assert.equal(args.includes('任务正文'), false);
  assert.deepEqual(buildAgyStreamArgs({ mode: 'default' }).includes('--mode'), false);
  assert.deepEqual(buildAgyStreamArgs({ conversationId: 'conv-1' }).slice(-2), ['--conversation', 'conv-1']);
});

test('stdin 消息：一条 NDJSON user 消息', () => {
  assert.equal(
    buildAgyUserMessageLine('帮我看下事项'),
    '{"event":"user","message":{"content":"帮我看下事项"}}\n',
  );
});

test('解析历史 args：-p 被丢弃，合法选项回填', () => {
  const parsed = parseAgyArgs([
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '-p',
    '旧任务正文',
    '--mode',
    'auto',
    '--sandbox',
    '--print-timeout',
    '30s',
    '--add-dir',
    '/extra',
    '--unknown-flag',
  ]);
  assert.deepEqual(parsed.rejected, ['-p 旧任务正文']);
  assert.deepEqual(parsed.unknown, ['--unknown-flag']);
  assert.equal(parsed.options.mode, 'auto');
  assert.equal(parsed.options.sandbox, true);
  assert.equal(parsed.options.timeoutSeconds, 30);
  assert.deepEqual(parsed.options.addDirs, ['/extra']);
});

test('事件映射：init / tool / text / usage / result，NULL 状态被判为失败', () => {
  const init = mapAgyEvent({ event: 'init', init: { conversation_id: 'c1', tools: ['mcp'] } });
  assert.equal(init[0]?.type, 'status');

  const tool = mapAgyEvent({
    event: 'step_update',
    step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'claim_issue' },
  });
  assert.equal(tool[0]?.type, 'tool_call');
  assert.equal((tool[0]?.payload as { name?: string })?.name, 'claim_issue');

  const text = mapAgyEvent({
    event: 'step_update',
    step_update: { step_type: 'agent_response', text_delta: '已完成' },
  });
  assert.deepEqual(text, [{ type: 'text', payload: { text: '已完成' } }]);

  const result = mapAgyEvent({
    event: 'result',
    result: { status: 'ERROR', error: 'authentication failed or timed out' },
  });
  assert.equal(result[0]?.type, 'error');
  assert.equal((result[0]?.payload as { code?: string })?.code, 'AUTH');

  const success = mapAgyEvent({ event: 'result', result: { status: 'SUCCESS' } });
  assert.deepEqual(success, []);
});

test('NDJSON：坏行计数但不抛错', () => {
  const parsed = parseAgyJsonl('{"event":"init"}\n坏行\n{"event":"result","result":{"status":"SUCCESS"}}\n');
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.invalid, 1);
});

test('失败分类：认证/限流/沙箱/取消', () => {
  assert.equal(classifyAgyFailure({ stderr: 'Authentication required. Please sign in' }).code, 'AUTH');
  assert.equal(classifyAgyFailure({ stderr: '429 rate limit' }).code, 'QUOTA');
  assert.equal(classifyAgyFailure({ stderr: 'permission denied' }).code, 'SANDBOX');
  assert.equal(classifyAgyFailure({ agyStatus: 'CANCELED' }).code, 'CANCELED');
  assert.equal(classifyAgyFailure({ agyStatus: 'CANCELED' }).retryable, false);
});

test('MCP 配置：serverUrl + headers，不含明文令牌，工具白名单收敛', () => {
  const config = buildAntigravityMcpConfig({
    endpoint: 'http://127.0.0.1:5181/api/agent-worker/mcp',
    tokenEnv: 'DAEX_AGENT_TOKEN',
    enabledTools: ['claim_issue'],
  });
  const server = (config['mcpServers'] as Record<string, Record<string, unknown>>)['daxe']!;
  assert.equal(server['serverUrl'], 'http://127.0.0.1:5181/api/agent-worker/mcp');
  assert.deepEqual(server['headers'], { Authorization: 'Bearer ${DAEX_AGENT_TOKEN}' });
  assert.deepEqual(server['enabledTools'], ['claim_issue']);
  assert.equal(server['type'], undefined);
  assert.doesNotMatch(JSON.stringify(config), /daxe_agent_[A-Za-z0-9]/);
});

test('TAN-11214：Antigravity 额度/限流重置时间与 401/403 熔断精准分类', () => {
  const now = new Date('2026-12-20T00:00:00.000Z');
  const quota = classifyAgyFailure({
    stderr:
      'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h24m51s. ' +
      '{"reason":"QUOTA_EXHAUSTED","quotaResetTimeStamp":"2026-12-20T08:00:00Z"}',
    now,
  });
  assert.equal(quota.code, 'QUOTA');
  assert.equal(quota.faultCode, 'quota-exhausted');
  assert.equal(quota.resetAt, '2026-12-20T08:00:00.000Z');

  const rate = classifyAgyFailure({ stderr: 'HTTP 429 Too Many Requests\nRetry-After: 90', now });
  assert.equal(rate.code, 'QUOTA');
  assert.equal(rate.faultCode, 'rate-limited');
  assert.equal(rate.resetAt, '2026-12-20T00:01:30.000Z');

  const expired = classifyAgyFailure({
    stderr: 'HTTP 401 Unauthorized: login expired. Please sign in again.',
    now,
  });
  assert.equal(expired.code, 'AUTH');
  assert.equal(expired.faultCode, 'credentials-missing');
  assert.equal(expired.retryable, false);
  assert.equal(expired.resetAt, undefined);

  const forbidden = classifyAgyFailure({
    stderr:
      'HTTP 403 Forbidden: account disabled due to Terms of Service violation; rate limit exceeded',
    now,
  });
  assert.equal(forbidden.code, 'PERMISSION');
  assert.equal(forbidden.faultCode, 'permission-denied');
  assert.equal(forbidden.retryable, false);
  assert.equal(forbidden.resetAt, undefined);

  // 泛化的沙箱 permission denied 不升级成账号风控。
  const sandbox = classifyAgyFailure({ stderr: 'sandbox: permission denied', now });
  assert.equal(sandbox.code, 'SANDBOX');
  assert.equal(sandbox.faultCode, undefined);

  const mapped = mapAgyEvent(
    {
      event: 'result',
      result: {
        status: 'ERROR',
        error: 'HTTP 403 Forbidden: risk verification required',
      },
    } as never,
    now,
  );
  const errorEvent = mapped.find((event) => event.type === 'error');
  const payload = errorEvent?.payload as
    | { code?: string; faultCode?: string; resetAt?: string; retryable?: boolean }
    | undefined;
  assert.equal(payload?.code, 'PERMISSION');
  assert.equal(payload?.faultCode, 'permission-denied');
  assert.equal(payload?.retryable, false);
});
