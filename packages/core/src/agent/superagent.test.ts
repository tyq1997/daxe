import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_PLATFORM_BY_ID } from './platforms.ts';
import {
  buildSuperAgentArgs,
  buildSuperAgentMcpPatch,
  isLoopbackUrl,
  parseSuperAgentArgs,
} from './superagent.ts';

test('平台注册表把 SuperAgent 标记为已实现但受 loopback/团队限制', () => {
  const platform = AGENT_PLATFORM_BY_ID['deepseek-superagent'];
  assert.equal(platform.adapterType, 'superagent');
  assert.equal(platform.adapterImplemented, true);
  assert.equal(platform.connection, 'bridge');
  assert.equal(platform.capabilities.resumable, false);
  assert.match(platform.reason ?? '', /127\.0\.0\.1/);
});

test('args 往返：已知参数保留，未知参数被拒绝且不进入配置', () => {
  const built = buildSuperAgentArgs({
    baseUrl: 'http://127.0.0.1:3082',
    chatId: 'daxe-w1',
    actorId: 'daxe',
    profile: 'superagent',
  });
  assert.deepEqual(built, [
    '--base-url',
    'http://127.0.0.1:3082',
    '--chat-id',
    'daxe-w1',
    '--actor-id',
    'daxe',
    '--profile',
    'superagent',
  ]);
  const parsed = parseSuperAgentArgs([...built, '--yes-i-am-root']);
  assert.equal(parsed.options.chatId, 'daxe-w1');
  assert.deepEqual(parsed.rejected, ['--yes-i-am-root']);
});

test('MCP patch 使用 DSH 原生 dsh-mcp-client 与 streamable-http，不写入密钥值', () => {
  const yaml = buildSuperAgentMcpPatch({
    url: 'http://127.0.0.1:5181/api/agent-worker/mcp',
  });
  assert.match(yaml, /name: '@deepseek-ai\/dsh-mcp-client'/);
  assert.match(yaml, /transport: streamable-http/);
  assert.match(yaml, /serverName: daxe/);
  assert.match(yaml, /url: http:\/\/127\.0\.0\.1:5181\/api\/agent-worker\/mcp/);
  assert.match(yaml, /Authorization: !!js '`Bearer \$\{process\.env\.DAEX_AGENT_TOKEN\}`'/);
  assert.doesNotMatch(yaml, /Bearer\s+[A-Za-z0-9_-]{20,}/);
});

test('非 loopback 地址被拒绝，避免服务端把任意 URL 当成本机管理 API', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:3082'), true);
  assert.equal(isLoopbackUrl('http://localhost:3082'), true);
  assert.equal(isLoopbackUrl('https://127.0.0.1:3082'), false);
  assert.equal(isLoopbackUrl('http://evil.example:3082'), false);
  assert.throws(() => buildSuperAgentMcpPatch({ url: 'http://evil.example/mcp' }), /127\.0\.0\.1/);
  assert.throws(
    () => buildSuperAgentMcpPatch({ url: 'http://127.0.0.1:5181/mcp', credentialEnv: 'TOKEN;rm' }),
    /环境变量名不合法/,
  );
});
