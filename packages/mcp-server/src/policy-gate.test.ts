import assert from 'node:assert/strict';
import test from 'node:test';
import { handleMessage } from './server.ts';
import type { DaexClient } from './client.ts';

const rpc = (id: number, method: string, params?: unknown) => ({ jsonrpc: '2.0' as const, id, method, params });

/** 记录 handler 是否被调用、API 是否被写入。 */
function fakeClient(): { client: DaexClient; calls: Array<{ method: string; path: string }> } {
  const calls: Array<{ method: string; path: string }> = [];
  const client = {
    forCall: () => client,
    async audit() {
      calls.push({ method: 'audit', path: '/api/audit' });
      return { ok: true };
    },
    async request(path: string, options: { method?: string } = {}) {
      calls.push({ method: options.method ?? 'GET', path });
      if (path === '/api/issues' && options.method === 'POST') return { id: 'issue-1', identifier: 'DCL-1' };
      return { items: [] };
    },
    async evaluatePolicy() {
      calls.push({ method: 'policy', path: '/api/mcp-policy/evaluate' });
      return { decision: 'allow' as const, confirmationId: null, reason: null };
    },
  } as unknown as DaexClient;
  return { client, calls };
}

test('MCP tools/call：confirm 时返回确认单且不执行 handler（不创建 issue）', async () => {
  const { client, calls } = fakeClient();
  const response = await handleMessage(
    rpc(1, 'tools/call', {
      name: 'create_issue',
      arguments: { teamId: 'team-1', title: '危险写入' },
    }),
    {
      client,
      policy: () => ({ decision: 'confirm', confirmationId: 'confirm-1', reason: '需要确认' }),
    },
  );

  const result = (response as { result: { content: Array<{ text: string }> } }).result;
  const payload = JSON.parse(result.content[0]!.text) as {
    status: string;
    confirmationId: string;
    tool: string;
  };
  assert.equal(payload.status, 'confirmation_required');
  assert.equal(payload.confirmationId, 'confirm-1');
  assert.equal(payload.tool, 'create_issue');
  assert.equal(
    calls.some((call) => call.path === '/api/issues' && call.method === 'POST'),
    false,
    '未批准不得创建 issue',
  );
});

test('MCP tools/call：allow 时正常执行 handler 并写接口', async () => {
  const { client, calls } = fakeClient();
  const response = await handleMessage(
    rpc(2, 'tools/call', {
      name: 'create_issue',
      arguments: { teamId: 'team-1', title: '普通写入' },
    }),
    { client, policy: () => ({ decision: 'allow' }) },
  );

  assert.ok(response && 'result' in response);
  assert.equal(
    calls.some((call) => call.path === '/api/issues' && call.method === 'POST'),
    true,
    'allow 后应真正创建 issue',
  );
});

test('MCP tools/call：批量工具（>10 影响条数）策略返回 confirm 时不执行', async () => {
  const { client, calls } = fakeClient();
  const response = await handleMessage(
    rpc(3, 'tools/call', {
      name: 'add_labels',
      arguments: { issueIds: Array.from({ length: 12 }, (_, index) => `issue-${index}`), labelId: 'bug' },
    }),
    {
      client,
      policy: (input) => {
        const count = (input.args['issueIds'] as unknown[] | undefined)?.length ?? 0;
        return count > 10
          ? { decision: 'confirm', confirmationId: 'confirm-batch', reason: '批量操作需二次确认' }
          : { decision: 'allow' };
      },
    },
  );

  const payload = JSON.parse(
    (response as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
  ) as { status: string; confirmationId: string };
  assert.equal(payload.status, 'confirmation_required');
  assert.equal(payload.confirmationId, 'confirm-batch');
  assert.equal(calls.some((call) => call.method === 'POST' && call.path !== '/api/audit'), false);
});

test('未设置 DAEX_MCP_POLICY 时默认开启门禁：create_issue 返回 confirmation_required 且不写入', async () => {
  const previous = process.env['DAEX_MCP_POLICY'];
  delete process.env['DAEX_MCP_POLICY'];
  try {
    const { client, calls } = fakeClient();
    // 不传 policy → 走 defaultPolicyHook（fail-closed）
    const response = await handleMessage(
      rpc(4, 'tools/call', {
        name: 'create_issue',
        arguments: { teamId: 'team-1', title: '未设 env 的写入' },
      }),
      { client },
    );

    const text = (response as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    const payload = JSON.parse(text) as { status?: string; decision?: string };
    // fakeClient.evaluatePolicy 默认 allow，这里断言「策略确实被调用」且走的是 evaluate 路径
    assert.equal(calls.some((call) => call.path === '/api/mcp-policy/evaluate'), true, '默认必须调用策略');

    // 让策略返回 confirm，handler 不得执行（用独立 client，避免上一轮 allow 的 POST 干扰断言）
    const deniedClient = fakeClient();
    const denied = await handleMessage(
      rpc(5, 'tools/call', {
        name: 'create_issue',
        arguments: { teamId: 'team-1', title: '需要确认' },
      }),
      {
        client: {
          ...deniedClient.client,
          evaluatePolicy: async () => {
            deniedClient.calls.push({ method: 'policy', path: '/api/mcp-policy/evaluate' });
            return { decision: 'confirm' as const, confirmationId: 'c-default', reason: '写入需确认' };
          },
        } as unknown as DaexClient,
      },
    );
    const deniedText = (denied as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    assert.equal((JSON.parse(deniedText) as { status: string }).status, 'confirmation_required');
    assert.equal(
      deniedClient.calls.some((call) => call.path === '/api/issues' && call.method === 'POST'),
      false,
      '未批准不得写入',
    );
    assert.equal(payload === undefined, false);
  } finally {
    if (previous === undefined) delete process.env['DAEX_MCP_POLICY'];
    else process.env['DAEX_MCP_POLICY'] = previous;
  }
});

test('DAEX_MCP_POLICY=0 且非 production 才放行直连', async () => {
  const previousPolicy = process.env['DAEX_MCP_POLICY'];
  const previousEnv = process.env['NODE_ENV'];
  try {
    process.env['DAEX_MCP_POLICY'] = '0';
    process.env['NODE_ENV'] = 'development';
    const { client, calls } = fakeClient();
    await handleMessage(
      rpc(6, 'tools/call', { name: 'create_issue', arguments: { teamId: 't', title: 'debug' } }),
      { client },
    );
    assert.equal(calls.some((call) => call.path === '/api/mcp-policy/evaluate'), false, '显式 0 时直连');
  } finally {
    if (previousPolicy === undefined) delete process.env['DAEX_MCP_POLICY'];
    else process.env['DAEX_MCP_POLICY'] = previousPolicy;
    if (previousEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = previousEnv;
  }
});
