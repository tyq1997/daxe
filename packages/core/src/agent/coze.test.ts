import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COZE_ADAPTER_CONFIG_DEFAULTS,
  COZE_PLATFORM_FACTS,
  COZE_UNSUPPORTED,
  buildCozeChatBody,
  buildCozeMcpJson,
  cozeNeedsTeam,
  parseCozeAdapterConfig,
} from './coze.ts';

test('parseCozeAdapterConfig：空配置报 botId 必填，其余落到默认值', () => {
  const { config, issues } = parseCozeAdapterConfig({});
  assert.equal(config.botId, '');
  assert.equal(config.apiBase, COZE_ADAPTER_CONFIG_DEFAULTS.apiBase);
  assert.equal(config.mode, 'async');
  assert.equal(config.pollIntervalMs, 1_000);
  assert.equal(config.userId, 'daxe');
  assert.deepEqual(config.enable, { mcp: true, memory: true, scheduler: false });
  assert.deepEqual(
    issues.map((issue) => issue.field),
    ['adapterConfig.botId'],
  );
});

test('parseCozeAdapterConfig：合法配置归一化（去尾斜杠、裁剪、开关）', () => {
  const { config, issues } = parseCozeAdapterConfig({
    botId: ' 738216760624714 ',
    apiBase: 'https://api.coze.com//',
    mode: 'stream',
    pollIntervalMs: 1_500,
    userId: 'team-a',
    enable: { mcp: true, memory: false, scheduler: true },
  });
  assert.deepEqual(issues, []);
  assert.equal(config.botId, '738216760624714');
  assert.equal(config.apiBase, 'https://api.coze.com');
  assert.equal(config.mode, 'stream');
  assert.equal(config.pollIntervalMs, 1_500);
  assert.equal(config.userId, 'team-a');
  assert.deepEqual(config.enable, { mcp: true, memory: false, scheduler: true });
  assert.equal(cozeNeedsTeam(config.enable), true);
});

test('parseCozeAdapterConfig：非法地址/执行方式/轮询间隔逐项报错，不静默通过', () => {
  const invalid = parseCozeAdapterConfig({
    botId: 'b1',
    apiBase: 'ftp://api.coze.cn',
    mode: 'polling',
    pollIntervalMs: 50,
    userId: 'x'.repeat(200),
  });
  assert.deepEqual(invalid.issues.map((issue) => issue.field).sort(), [
    'adapterConfig.apiBase',
    'adapterConfig.mode',
    'adapterConfig.pollIntervalMs',
    'adapterConfig.userId',
  ]);
  // 非法值回落到安全默认，不把坏值透给适配器。
  assert.equal(invalid.config.apiBase, COZE_ADAPTER_CONFIG_DEFAULTS.apiBase);
  assert.equal(invalid.config.mode, 'async');
  assert.equal(invalid.config.pollIntervalMs, 1_000);
  assert.equal(invalid.config.userId, 'daxe');
});

test('cozeNeedsTeam：只关闭全部开关时不需要团队', () => {
  assert.equal(cozeNeedsTeam({ mcp: false, memory: false, scheduler: false }), false);
  assert.equal(cozeNeedsTeam({ mcp: false, memory: false, scheduler: true }), true);
});

test('buildCozeChatBody：流式/非流式都保存历史，非流式 stream=false', () => {
  const stream = buildCozeChatBody({ botId: 'b1', userId: 'u1', prompt: 'hi', mode: 'stream' });
  assert.deepEqual(stream, {
    bot_id: 'b1',
    user_id: 'u1',
    stream: true,
    auto_save_history: true,
    additional_messages: [{ role: 'user', content: 'hi', content_type: 'text' }],
  });
  const asyncBody = buildCozeChatBody({ botId: 'b1', userId: 'u1', prompt: 'hi', mode: 'async' });
  assert.equal(asyncBody['stream'], false);
  assert.equal(asyncBody['auto_save_history'], true);
});

test('buildCozeMcpJson：只放环境变量占位，不含明文凭据', () => {
  const json = buildCozeMcpJson({ url: 'https://daxe.example/api/agent-worker/mcp' });
  const servers = (
    json as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> }
  ).mcpServers;
  assert.equal(servers['daxe']?.url, 'https://daxe.example/api/agent-worker/mcp');
  assert.equal(servers['daxe']?.headers['Authorization'], 'Bearer ${DAEX_AGENT_TOKEN}');
  assert.equal(JSON.stringify(json).includes('pat_'), false);
});

test('平台事实与限制：三项能力都有可核对来源，且明确列出未支持项', () => {
  const ids = COZE_PLATFORM_FACTS.map((fact) => fact.id);
  for (const required of [
    'chat-v3-async',
    'chat-v3-tool-outputs',
    'mcp-plugin',
    'workflow-async',
  ]) {
    assert.ok(ids.includes(required), `缺少平台事实：${required}`);
  }
  for (const fact of COZE_PLATFORM_FACTS) {
    assert.ok(
      fact.source.startsWith('http') || fact.source.startsWith('本机'),
      `事实 ${fact.id} 缺少来源`,
    );
    assert.ok(fact.apiVersion.length > 0);
  }
  assert.ok(COZE_UNSUPPORTED.some((item) => item.includes('MCP 插件')));
  assert.ok(COZE_UNSUPPORTED.some((item) => item.includes('Webhook') || item.includes('回调')));
});
