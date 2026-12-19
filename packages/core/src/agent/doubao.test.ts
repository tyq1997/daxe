import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DOUBAO_ARK_AGENT_TOOLSET,
  DOUBAO_ARK_BASE_URL,
  DOUBAO_PLATFORM_FACTS,
  DOUBAO_UNSUPPORTED,
  buildDoubaoArkAgentBody,
  buildDoubaoArkResponsesRequest,
  buildDoubaoConnectorForm,
  isLoopbackOrigin,
  recommendDoubaoAccessMode,
} from './doubao.ts';

test('TAN-11034：连接器表单字段与客户端一致，且不出现明文密钥', () => {
  const form = buildDoubaoConnectorForm({ endpoint: 'http://127.0.0.1:5181/api/mcp' });
  assert.deepEqual(
    form.fields.map((field) => field.label),
    ['服务器名称', '传输类型', '服务器 URL', '自定义 Headers'],
  );
  assert.equal(form.fields[1]?.value, 'HTTP');
  assert.equal(form.fields[2]?.value, 'http://127.0.0.1:5181/api/mcp');
  assert.match(form.fields[3]?.value ?? '', /^Authorization = Bearer </);
  assert.equal(form.localOnly, true);
  assert.equal(JSON.stringify(form).includes('daxe_mcp_'), false);
  assert.equal(JSON.stringify(form).includes('daxe_agent_'), false);
});

test('TAN-11034：方舟 Agent 请求体用 mcp_servers(url) + mcp_toolset 启用工具', () => {
  const body = buildDoubaoArkAgentBody({
    name: 'Daxe 助理',
    model: 'doubao-seed-2-1-pro-260915',
    mcpUrl: 'https://daxe.example/api/mcp',
  });
  assert.deepEqual(body['model'], { id: 'doubao-seed-2-1-pro-260915' });
  assert.deepEqual(body['mcp_servers'], [
    { type: 'url', name: 'daxe', url: 'https://daxe.example/api/mcp' },
  ]);
  const tools = body['tools'] as Array<Record<string, unknown>>;
  assert.equal(tools.length, 2);
  assert.equal(tools[0]?.['type'], DOUBAO_ARK_AGENT_TOOLSET);
  assert.equal(tools[1]?.['type'], 'mcp_toolset');
  assert.equal(tools[1]?.['mcp_server_name'], 'daxe');
  // 文档：显式给 default_config 时 MCP 工具默认 always_ask；这里必须写清楚。
  assert.deepEqual(tools[1]?.['default_config'], {
    enabled: true,
    permission_policy: { type: 'always_ask' },
  });
});

test('TAN-11034：白名单模式先关闭全部再逐个开启', () => {
  const body = buildDoubaoArkAgentBody({
    name: '只读助理',
    model: 'doubao-seed-2-1-pro-260628',
    mcpUrl: 'https://daxe.example/api/mcp',
    toolNames: ['list_issues', 'get_issue'],
  });
  const toolset = (body['tools'] as Array<Record<string, unknown>>)[1]!;
  assert.deepEqual(toolset['default_config'], {
    enabled: false,
    permission_policy: { type: 'always_ask' },
  });
  assert.deepEqual(toolset['configs'], [
    { name: 'list_issues', enabled: true },
    { name: 'get_issue', enabled: true },
  ]);
});

test('TAN-11034：Responses 请求带 ark-beta-mcp 头与 mcp 工具', () => {
  const request = buildDoubaoArkResponsesRequest({
    model: 'doubao-seed-2-1-pro-260915',
    mcpUrl: 'https://daxe.example/api/agent-worker/mcp',
    prompt: '领取一条事项并汇报',
    toolNames: ['claim_issue', 'report_issue_result'],
  });
  assert.equal(request.url, `${DOUBAO_ARK_BASE_URL}/responses`);
  assert.equal(request.headers['ark-beta-mcp'], 'true');
  const tool = (request.body['tools'] as Array<Record<string, unknown>>)[0]!;
  assert.equal(tool['type'], 'mcp');
  assert.equal(tool['server_url'], 'https://daxe.example/api/agent-worker/mcp');
  assert.deepEqual(tool['allowed_tools'], {
    tool_names: ['claim_issue', 'report_issue_result'],
  });
  assert.equal(JSON.stringify(request).includes('daxe_agent_'), false);
});

test('TAN-11034：入口地址决定接入方式，不猜', () => {
  assert.equal(isLoopbackOrigin('http://127.0.0.1:5181'), true);
  assert.equal(isLoopbackOrigin('http://localhost:5181'), true);
  assert.equal(isLoopbackOrigin('https://daxe.example'), false);
  assert.equal(recommendDoubaoAccessMode('http://127.0.0.1:5181'), 'desktop-connector');
  assert.equal(recommendDoubaoAccessMode('https://daxe.example'), 'ark-agent');
  assert.equal(recommendDoubaoAccessMode('http://daxe.example'), null);
  assert.equal(recommendDoubaoAccessMode(null), null);
  assert.equal(recommendDoubaoAccessMode('not a url'), null);
});

test('TAN-11034：事实与「暂不支持」清单必须可读且不为空', () => {
  assert.ok(DOUBAO_PLATFORM_FACTS.length >= 6);
  assert.ok(DOUBAO_PLATFORM_FACTS.every((fact) => fact.claim.length > 10 && fact.source.length > 0));
  assert.ok(DOUBAO_UNSUPPORTED.some((item) => item.includes('本机 CLI')));
  assert.ok(DOUBAO_UNSUPPORTED.some((item) => item.includes('127.0.0.1')));
});
