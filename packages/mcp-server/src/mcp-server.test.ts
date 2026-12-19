import assert from 'node:assert/strict';
import test from 'node:test';

// 本文件测的是传输层/工具映射，不测策略门禁：
// 显式关闭（fail-closed 的默认行为在 policy-gate.test.ts 覆盖）。
process.env['DAEX_MCP_POLICY'] = '0';
process.env['NODE_ENV'] = 'development';
import { DaexClient } from './client.ts';
import { handleMessage, type JsonRpcRequest } from './server.ts';
import { toToolError, tools } from './tools.ts';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function fakeClient(routes: Record<string, (call: Call) => { status?: number; body: unknown }>): {
  client: DaexClient;
  calls: Call[];
} {
  const calls: Call[] = [];
  const client = new DaexClient({
    baseUrl: 'http://daex.test',
    token: 'test-token',
    idempotencyKey: () => 'idem-1',
    fetchImpl: (async (url: string, init: RequestInit = {}) => {
      const call: Call = {
        url,
        method: init.method ?? 'GET',
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      };
      calls.push(call);
      const key = `${call.method} ${new URL(url).pathname}`;
      const handler =
        routes[key] ??
        (key === 'POST /api/audit'
          ? () => ({ status: 201, body: { id: 'audit-1' } })
          : routes['*']);
      if (!handler) throw new Error(`unexpected request ${key}`);
      const result = handler(call);
      return new Response(JSON.stringify(result.body), {
        status: result.status ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });
  return { client, calls };
}

function rpc(id: number, method: string, params?: unknown): JsonRpcRequest {
  return { jsonrpc: '2.0', id, method, params };
}

test('initialize：返回协议版本与 tools 能力', async () => {
  const { client } = fakeClient({});
  const response = await handleMessage(rpc(1, 'initialize'), { client });
  const result = response?.result as { protocolVersion: string; capabilities: { tools: unknown } };
  assert.equal(result.protocolVersion, '2024-11-05');
  assert.ok(result.capabilities.tools);
});

test('tools/list：列出全部 22 个工具，含关键工具', async () => {
  const { client } = fakeClient({});
  const response = await handleMessage(rpc(2, 'tools/list'), { client });
  const listed = (response?.result as { tools: Array<{ name: string; inputSchema: unknown }> })
    .tools;
  assert.equal(listed.length, tools.length);
  const names = listed.map((tool) => tool.name);
  for (const name of [
    'create_issue',
    'update_issue',
    'set_state',
    'set_priority',
    'add_labels',
    'assign_issue_to_agent',
    'assign_project_to_agent',
    'set_project_auto_assign',
    'list_agents',
    'get_agent_status',
    'set_agent_auto_mode',
    'start_run',
    'get_run',
    'cancel_run',
    'search',
    'search_kb',
    'get_doc',
    'list_collections',
    'add_comment',
    'list_projects',
  ]) {
    assert.equal(names.includes(name), true, `缺少 ${name}`);
  }
  for (const tool of listed) assert.equal((tool.inputSchema as { type: string }).type, 'object');
});

test('tools/call create_issue：POST /api/issues，带幂等键与 token', async () => {
  const { client, calls } = fakeClient({
    'POST /api/issues': () => ({
      status: 201,
      body: { id: 'i1', identifier: 'DCL-9', title: '新建', version: 1 },
    }),
  });

  const response = await handleMessage(
    rpc(3, 'tools/call', {
      name: 'create_issue',
      arguments: { teamId: 'team-d', title: '新建', projectId: 'p1', milestoneId: 'm1' },
    }),
    { client },
  );

  const result = response?.result as {
    isError?: boolean;
    structuredContent: { identifier: string };
  };
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.identifier, 'DCL-9');
  assert.equal(calls.filter((call) => !call.url.endsWith('/api/audit')).length, 1);
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.headers['x-daex-token'], 'test-token');
  assert.equal(calls[0]?.headers['idempotency-key'], 'idem-1');
  assert.deepEqual(calls[0]?.body, {
    teamId: 'team-d',
    title: '新建',
    projectId: 'p1',
    milestoneId: 'm1',
  });
});

test('非法参数：返回可读的结构化错误而非抛栈', async () => {
  const { client } = fakeClient({});
  const response = await handleMessage(
    rpc(4, 'tools/call', { name: 'create_issue', arguments: { teamId: 'team-d' } }),
    { client },
  );
  const result = response?.result as {
    isError: boolean;
    structuredContent: { code: string; message: string };
  };
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'INVALID_ARGUMENT');
  assert.match(result.structuredContent.message, /title/);
});

test('未知工具：JSON-RPC -32602', async () => {
  const { client } = fakeClient({});
  const response = await handleMessage(rpc(5, 'tools/call', { name: 'nope', arguments: {} }), {
    client,
  });
  assert.equal(response?.error?.code, -32602);
});

test('add_comment：POST /api/issues/:id/comments，作者为 agent', async () => {
  const { client, calls } = fakeClient({
    'POST /api/issues/i1/comments': () => ({ status: 201, body: { id: 'c1', body: '看这里' } }),
  });
  await handleMessage(
    rpc(6, 'tools/call', {
      name: 'add_comment',
      arguments: { issueId: 'i1', body: '看这里', authorId: 'agent-1' },
    }),
    { client },
  );
  assert.equal(calls[0]?.method, 'POST');
  assert.deepEqual(calls[0]?.body, { body: '看这里', authorType: 'agent', authorId: 'agent-1' });
});

test('REST 错误：映射为结构化 code/message', async () => {
  const { client } = fakeClient({
    'GET /api/issues/missing': () => ({
      status: 404,
      body: { error: { code: 'NOT_FOUND', message: 'issue 不存在' } },
    }),
  });
  const response = await handleMessage(
    rpc(7, 'tools/call', { name: 'get_issue', arguments: { id: 'missing' } }),
    {
      client,
    },
  );
  const result = response?.result as {
    isError: boolean;
    structuredContent: { code: string; message: string };
  };
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'NOT_FOUND');
  assert.equal(result.structuredContent.message, 'issue 不存在');
});

test('search：按编号/标题过滤，返回 scanned 计数', async () => {
  const { client } = makeSearchClient();
  const response = await handleMessage(
    rpc(8, 'tools/call', { name: 'search', arguments: { query: 'dcl-9' } }),
    {
      client,
    },
  );
  const result = response?.result as {
    structuredContent: { items: Array<{ id: string }>; scanned: number };
  };
  assert.equal(result.structuredContent.scanned, 3);
  assert.deepEqual(
    result.structuredContent.items.map((item) => item.id),
    ['i9'],
  );
});

function makeSearchClient(): { client: DaexClient } {
  return fakeClient({
    'GET /api/issues': () => ({
      body: {
        items: [
          { id: 'i9', identifier: 'DCL-9', title: '文档' },
          { id: 'i10', identifier: 'DCL-10', title: '网关' },
          { id: 'i11', identifier: 'DCL-11', title: '无关' },
        ],
      },
    }),
  });
}

test('toToolError：Zod 错误带字段路径', () => {
  const payload = toToolError(
    (() => {
      try {
        tools.find((tool) => tool.name === 'get_issue')!.parse({});
        return new Error('unreachable');
      } catch (error) {
        return error;
      }
    })(),
  ) as { code: string; message: string };
  assert.equal(payload.code, 'INVALID_ARGUMENT');
  assert.match(payload.message, /id/);
});

test('forCall：同一 callId 的写请求复用幂等键，不同 callId 不同键', async () => {
  const keys: string[] = [];
  const client = new DaexClient({
    baseUrl: 'http://daex.test',
    token: 't',
    fetchImpl: (async (_url: string, init: RequestInit = {}) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (headers['idempotency-key']) keys.push(headers['idempotency-key']);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });

  const scoped = client.forCall({ runId: 'run-9', callId: 'call-1' });
  await scoped.request('/api/issues', { method: 'POST', body: { title: 'a' }, idempotent: true });
  await scoped.request('/api/issues', { method: 'POST', body: { title: 'a' }, idempotent: true });
  assert.equal(keys[0], keys[1], '同一 run+call 的重试必须同一个键');
  assert.match(keys[0]!, /^run-9:call-1:/);

  const other = client.forCall({ runId: 'run-9', callId: 'call-2' });
  await other.request('/api/issues', { method: 'POST', body: { title: 'a' }, idempotent: true });
  assert.notEqual(keys[2], keys[0], '不同调用不能共用键');

  await client.forCall({ runId: null, callId: null }).request('/api/issues', {
    method: 'POST',
    body: { title: 'b' },
    idempotent: true,
    idempotencyKey: 'explicit-key',
  });
  assert.equal(keys[3], 'explicit-key', '显式 key 优先');
});

test('audit：端点失败时返回 {ok:false,status} 并写 warn（不静默）', async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const client = new DaexClient({
      baseUrl: 'http://daex.test',
      token: 't',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { code: 'INTERNAL', message: 'audit down' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    const result = await client.audit({ tool: 'create_issue', decision: 'allowed' });
    assert.equal(result.ok, false);
    assert.equal(result.status, 500);
    assert.match(result.error ?? '', /audit down/);
    assert.ok(
      warnings.some((line) => line.includes('audit failed')),
      '必须留下可观测日志',
    );
  } finally {
    console.warn = originalWarn;
  }

  const okClient = new DaexClient({
    baseUrl: 'http://daex.test',
    token: 't',
    fetchImpl: (async () =>
      new Response(JSON.stringify({ id: 'audit-1' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
  });
  assert.deepEqual(await okClient.audit({ tool: 'ping', decision: 'allowed' }), { ok: true });
});

test('MCP 客户端重试：同一 JSON-RPC id 的 create_issue 只落一条（真实 HTTP + 幂等回放）', async () => {
  const http = await import('node:http');
  const created: Array<{ id: string; title: unknown }> = [];
  const cache = new Map<string, unknown>();

  const server = http.createServer((req, res) => {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/api/issues') return send(404, { error: { code: 'NOT_FOUND' } });
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const key = String(req.headers['idempotency-key'] ?? '');
      const replay = key ? cache.get(key) : undefined;
      if (replay) return send(201, replay);
      const body = JSON.parse(raw || '{}') as { title?: unknown };
      const issue = { id: 'issue-' + (created.length + 1), title: body.title };
      created.push(issue);
      if (key) cache.set(key, issue);
      return send(201, issue);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('no port');
  const baseUrl = 'http://127.0.0.1:' + address.port;

  try {
    const client = new DaexClient({ baseUrl, token: 't' });
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id: 'call-retry-1',
      method: 'tools/call',
      params: { name: 'create_issue', arguments: { teamId: 'team-1', title: '只建一次' } },
    };

    const first = await handleMessage(request, { client });
    const second = await handleMessage(request, { client });
    const firstIssue = (first!.result as { structuredContent: { id: string } }).structuredContent;
    const secondIssue = (second!.result as { structuredContent: { id: string } }).structuredContent;
    assert.equal(secondIssue.id, firstIssue.id, '重试应回放同一条 issue');
    assert.equal(created.length, 1, '服务端只应真正创建一次');

    const other = await handleMessage(
      { ...request, id: 'call-retry-2', params: { name: 'create_issue', arguments: { teamId: 'team-1', title: '第二条' } } },
      { client },
    );
    assert.ok(other?.result);
    assert.equal(created.length, 2, '不同 JSON-RPC id 必须能正常创建第二条');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('会话 id：每个 MCP 进程独立（不是共享的 "mcp"），且 evaluate 请求带上它', async () => {
  const { PROCESS_SESSION_ID } = await import('./client.ts');
  assert.ok(PROCESS_SESSION_ID.length > 0);
  assert.notEqual(PROCESS_SESSION_ID, 'mcp', '不能再用共享的 "mcp" 作为 sessionId');
  assert.match(PROCESS_SESSION_ID, /^mcp-\d+-/, '未显式配置时应为 mcp-<pid>-<随机>');

  const bodies: Array<Record<string, unknown>> = [];
  const client = new DaexClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ decision: 'allow', confirmationId: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });

  await client.evaluatePolicy({ tool: 'create_issue', args: { title: 'x' } });
  await client.evaluatePolicy({ tool: 'create_issue', args: { title: 'y' } });

  assert.equal(bodies[0]?.['sessionId'], PROCESS_SESSION_ID);
  assert.equal(bodies[1]?.['sessionId'], PROCESS_SESSION_ID, '同一进程内复用同一 sessionId');
});
