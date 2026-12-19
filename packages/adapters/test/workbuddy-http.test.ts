import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  WorkBuddyGatewayError,
  WorkBuddyHttpAdapter,
  isFullUpstreamId,
  mapAcpRpcError,
  mapGatewayError,
  mapNetworkError,
  type GatewayResponse,
  type GatewayTransport,
  type HttpRequestInit,
  type SseEvent,
  type WorkBuddyDispatchIdentity,
  type WorkBuddyHttpConfig,
} from '../src/workbuddy-http.ts';

// 全部为占位 ID 与占位 token；没有真实凭据、真实会话或生产地址。
const FULL_SESSION = 'sess_0123456789abcdef0123456789abcdef';
const FULL_JOB = 'job_0123456789abcdef0123456789abcdef';
const CWD = 'C:/work/daex-c04';
const PLACEHOLDER_TOKEN = 'placeholder-token';

const identity: WorkBuddyDispatchIdentity = {
  agentId: 'agent-1',
  platformId: 'workbuddy',
  deviceId: 'dev-1',
  accountRef: 'vault-key-1',
  cwd: 'C:\\work\\daex-c04',
  upstreamSessionId: FULL_SESSION,
};

function ok(data: unknown): GatewayResponse {
  return { status: 200, body: { data } };
}

function fail(status: number, code: string, message = ''): GatewayResponse {
  return { status, body: { error: { code, message } } };
}

function netError(code: string): Error {
  return Object.assign(new Error(`socket ${code}`), { code });
}

type Responder = (
  method: string,
  url: string,
  init: HttpRequestInit,
) => GatewayResponse | Promise<GatewayResponse> | Error;

class MockTransport implements GatewayTransport {
  readonly calls: Array<{ method: string; url: string; init: HttpRequestInit }> = [];
  responder: Responder = (method, url) => {
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    if (url.includes('/api/v1/info')) return ok({ version: '0.9.0-beta', cwd: CWD });
    if (url.includes('/api/v1/jobs') && method === 'POST') return ok({ id: FULL_JOB });
    if (url.includes('/api/v1/jobs') && method === 'GET') {
      return ok({ id: FULL_JOB, name: `daex:${'run-1'}`, status: 'idle', state: 'working' });
    }
    return ok({ status: 'ok' });
  };
  streams: Array<() => AsyncIterable<SseEvent>> = [];

  async request(method: string, url: string, init: HttpRequestInit): Promise<GatewayResponse> {
    this.calls.push({ method, url, init });
    const result = await this.responder(method, url, init);
    if (result instanceof Error) throw result;
    return result;
  }

  async *stream(url: string, init: HttpRequestInit): AsyncIterable<SseEvent> {
    this.calls.push({ method: 'GET', url, init });
    const next = this.streams.shift();
    if (!next) throw netError('ECONNRESET');
    yield* next();
  }
}

function harness(overrides: Partial<WorkBuddyHttpConfig> = {}): {
  adapter: WorkBuddyHttpAdapter;
  transport: MockTransport;
  port: () => number;
  setPort: (value: number) => void;
} {
  const transport = new MockTransport();
  let currentPort = 8321;
  const adapter = new WorkBuddyHttpAdapter({
    baseUrl: () => `http://127.0.0.1:${currentPort}`,
    token: () => PLACEHOLDER_TOKEN,
    transport,
    localIdentity: () => ({ deviceId: 'dev-1', accountRef: 'vault-key-1', cwd: CWD }),
    acpProbe: () => ({ model: 'Hy4 flash', contextWindowTiers: ['200K', '1M'] }),
    ...overrides,
  });
  return {
    adapter,
    transport,
    port: () => currentPort,
    setPort: (value: number) => { currentPort = value; },
  };
}

function expectCode(code: WorkBuddyGatewayErrorCodeLike): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof WorkBuddyGatewayError, `期望 WorkBuddyGatewayError，实际 ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

type WorkBuddyGatewayErrorCodeLike = WorkBuddyGatewayError['code'];

function dispatchInput(runId = 'run-1'): Parameters<WorkBuddyHttpAdapter['dispatch']>[0] {
  // 新会话派发不带 upstreamSessionId；续接必须走 acpResume，不能用 POST /jobs。
  return { identity: { ...identity, upstreamSessionId: undefined }, prompt: '执行任务', runId };
}

test('端口变化：解析器刷新后换端口重试并记录变更', async () => {
  const { adapter, transport, setPort } = harness();
  transport.responder = (_method, url) => {
    if (url.includes(':8321')) {
      // 模拟 --port 自动分配：首次请求时网关换到新端口。
      setPort(9402);
      throw netError('ECONNREFUSED');
    }
    if (url.includes('/api/v1/info')) return ok({ version: '0.9.0-beta', cwd: CWD });
    return ok({ status: 'ok' });
  };

  const probe = await adapter.probe();
  assert.equal(probe.status, 'ready');
  assert.equal(probe.version, '0.9.0-beta');
  assert.deepEqual(adapter.portChanges, [
    { from: 'http://127.0.0.1:8321/api/v1/health', to: 'http://127.0.0.1:9402/api/v1/health' },
  ]);
  assert.match(transport.calls[0]?.url ?? '', /:8321/);
  assert.match(transport.calls[1]?.url ?? '', /:9402/);
});

test('端口未变化：连接被拒时分类为 PORT_CHANGED，不伪造连通', async () => {
  const { adapter, transport } = harness();
  transport.responder = () => { throw netError('ECONNREFUSED'); };
  await assert.rejects(() => adapter.probe(), expectCode('PORT_CHANGED'));
});

test('401：映射为 AUTH_REQUIRED 且携带安全头与占位 token，不重试', async () => {
  const { adapter, transport } = harness();
  transport.responder = () => fail(401, 'AUTH_REQUIRED', 'Authentication required');
  await assert.rejects(() => adapter.probe(), (error: unknown) => {
    assert.ok(error instanceof WorkBuddyGatewayError);
    assert.equal(error.code, 'AUTH_REQUIRED');
    assert.match(error.message, /X-CodeBuddy-Request/);
    return true;
  });
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0]?.init.headers['X-CodeBuddy-Request'], '1');
  assert.equal(transport.calls[0]?.init.headers['Authorization'], `Bearer ${PLACEHOLDER_TOKEN}`);
});

test('忙碌：上游 409 分类为 BUSY，成功派发的 status=busy 不是错误', async () => {
  const busy409 = harness();
  busy409.transport.responder = () => fail(409, 'BAD_REQUEST', 'busy');
  await assert.rejects(() => busy409.adapter.dispatch(dispatchInput()), expectCode('BUSY'));

  const running = harness();
  running.transport.responder = (method, url) => {
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    if (method === 'POST' && url.includes('/api/v1/jobs')) return ok({ id: FULL_JOB, status: 'busy' });
    return ok({ status: 'ok' });
  };
  const dispatched = await running.adapter.dispatch(dispatchInput());
  assert.equal(dispatched.jobId, FULL_JOB);
});

test('并发：超过上限时第二个 dispatch 被拒绝，不影响第一个', async () => {
  const { adapter, transport } = harness({ maxConcurrency: 1 });
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  transport.responder = async (method, url) => {
    if (method === 'POST' && url.includes('/api/v1/jobs')) {
      await gate;
      return ok({ id: FULL_JOB });
    }
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    return ok({ status: 'ok' });
  };

  let secondError: unknown;
  const first = adapter.dispatch(dispatchInput('run-1'));
  const second = adapter.dispatch(dispatchInput('run-2')).catch((error: unknown) => {
    secondError = error;
    return null;
  });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  release();
  const firstResult = await first;
  assert.equal(await second, null);
  assert.equal(firstResult.jobId, FULL_JOB);
  assert.ok(secondError instanceof WorkBuddyGatewayError);
  assert.equal(secondError.code, 'BUSY');
});

test('断线：SSE 中断后重新订阅并去重；关闭重连时明确抛 DISCONNECTED', async () => {
  const { adapter, transport } = harness();
  transport.streams = [
    async function* () {
      yield { id: '1', event: 'changed', data: '{"id":"job-1"}' };
      yield { id: '2', event: 'keepalive', data: 'ping' };
      throw netError('ECONNRESET');
    },
    async function* () {
      yield { id: '2', event: 'keepalive', data: 'ping' };
      yield { id: '3', event: 'changed', data: '{"id":"job-2"}' };
    },
  ];
  const events: SseEvent[] = [];
  for await (const event of adapter.subscribeJobs()) events.push(event);
  assert.deepEqual(events.map((event) => event.id), ['1', '2', '3']);
  assert.equal(transport.calls.filter((call) => call.url.includes('/jobs/events')).length, 2);

  const noReconnect = harness();
  noReconnect.transport.streams = [async function* () {
    yield { id: '0', event: 'snapshot', data: '{}' };
    throw netError('ECONNRESET');
  }];
  await assert.rejects(async () => {
    for await (const _event of noReconnect.adapter.subscribeJobs({ reconnect: false })) {
      assert.ok(_event);
    }
  }, expectCode('DISCONNECTED'));
});

test('找不到原会话：续接明确失败且绝不新建同名会话', async () => {
  const { adapter, transport } = harness();
  transport.responder = (method, url) => {
    if (url.includes('/sessions')) return ok({ sessions: [] });
    return ok({ status: 'ok' });
  };
  await assert.rejects(() => adapter.acpResume({ identity, prompt: '续接' }), (error: unknown) => {
    assert.ok(error instanceof WorkBuddyGatewayError);
    assert.equal(error.code, 'SESSION_NOT_FOUND');
    assert.equal((error.details as { action?: string }).action, 'rebind');
    return true;
  });
  assert.equal(transport.calls.some((call) => call.method === 'POST' && call.url.includes('/api/v1/jobs')), false);
});

test('身份核对：设备/账号/cwd/完整 ID 任一不符即拒绝投递', async () => {
  const cases: Array<[string, Partial<WorkBuddyDispatchIdentity>, WorkBuddyGatewayError['code']]> = [
    ['deviceId', { deviceId: 'dev-other' }, 'IDENTITY_MISMATCH'],
    ['accountRef', { accountRef: 'vault-key-other' }, 'IDENTITY_MISMATCH'],
    ['cwd', { cwd: 'D:/unrelated' }, 'IDENTITY_MISMATCH'],
    ['短 ID', { upstreamSessionId: 'short' }, 'IDENTITY_MISMATCH'],
  ];
  for (const [label, patch, code] of cases) {
    const { adapter, transport } = harness();
    await assert.rejects(
      () => adapter.preflight({ ...identity, ...patch }),
      expectCode(code),
      `身份字段 ${label} 应被拒绝`,
    );
    assert.equal(transport.calls.length, 0);
  }
  assert.equal(isFullUpstreamId('short'), false);
  assert.equal(isFullUpstreamId(FULL_SESSION), true);
});

test('停止仅命中指定 run：完整 jobId + runId 双重比对，错配不发送停止请求', async () => {
  const { adapter, transport } = harness();
  transport.responder = (method, url) => {
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    if (method === 'GET' && url.includes('/api/v1/jobs/')) {
      return ok({ id: FULL_JOB, sessionId: FULL_SESSION, name: 'daex:run-1', status: 'idle' });
    }
    if (method === 'POST' && url.includes('/stop')) return ok({ stopped: true });
    if (method === 'POST' && url.includes('/api/v1/jobs')) return ok({ id: FULL_JOB });
    return ok({ status: 'ok' });
  };
  const dispatched = await adapter.dispatch(dispatchInput('run-1'));
  assert.equal(dispatched.jobId, FULL_JOB);

  await assert.rejects(
    () => adapter.stop({ runId: 'run-2', jobId: FULL_JOB }),
    expectCode('IDENTITY_MISMATCH'),
  );
  assert.equal(transport.calls.some((call) => call.url.includes('/stop')), false);

  const stopped = await adapter.stop({ runId: 'run-1', jobId: FULL_JOB });
  assert.equal(stopped.stopped, true);
  const stops = transport.calls.filter((call) => call.url.includes('/stop'));
  assert.equal(stops.length, 1);
  assert.match(stops[0]?.url ?? '', new RegExp(`/api/v1/jobs/${FULL_JOB}/stop$`));
});

test('能力探测：注入 ACP 探针返回模型/上下文档位，未注入保持 unverified', async () => {
  const probed = harness();
  const result = await probed.adapter.probe();
  assert.equal(result.status, 'ready');
  assert.equal(result.model, 'Hy4 flash');
  assert.deepEqual(result.contextWindowTiers, ['200K', '1M']);

  const unverified = harness({ acpProbe: undefined });
  const result2 = await unverified.adapter.probe();
  assert.equal(result2.status, 'unverified');
  assert.equal(result2.model, null);
  assert.deepEqual(result2.contextWindowTiers, []);
  assert.match(result2.detail, /未注入 ACP 探针/);
});

test('ACP：connect / JSON-RPC / disconnect 使用 connectionId 且不泄漏凭据字段', async () => {
  const { adapter, transport } = harness();
  transport.responder = (method, url, init) => {
    if (url.includes('/acp/connect')) return ok({ connectionId: 'acp-conn-123', sessionToken: 'placeholder' });
    if (method === 'POST' && url.includes('/api/v1/acp')) {
      return { status: 200, body: { jsonrpc: '2.0', id: requestIdOf(init), result: {} } };
    }
    return ok({});
  };
  const connection = await adapter.acpConnect();
  assert.equal(connection.connectionId, 'acp-conn-123');
  const reply = await adapter.acpRequest('initialize', {}, connection.connectionId);
  assert.equal((reply as { result?: unknown }).result !== undefined, true);
  const acpCall = transport.calls.find((call) => call.method === 'POST' && call.url.endsWith('/api/v1/acp'));
  assert.equal(acpCall?.init.headers['acp-connection-id'], 'acp-conn-123');
  await adapter.acpDisconnect(connection.connectionId);
  assert.equal(transport.calls.some((call) => call.method === 'DELETE' && call.url.includes('/api/v1/acp')), true);
});

test('错误分类表：官方错误码与网络异常归类', () => {
  assert.equal(mapGatewayError({ status: 401, code: 'AUTH_INVALID' }).code, 'AUTH_INVALID');
  assert.equal(mapGatewayError({ status: 404, path: '/api/v1/sessions/x' }).code, 'SESSION_NOT_FOUND');
  assert.equal(mapGatewayError({ status: 404, path: '/api/v1/jobs/x' }).code, 'JOB_NOT_FOUND');
  assert.equal(mapGatewayError({ status: 429, code: 'AUTH_RATE_LIMITED' }).code, 'AUTH_RATE_LIMITED');
  assert.equal(mapGatewayError({ status: 409 }).code, 'BUSY');
  assert.equal(mapGatewayError({ status: 500 }).code, 'INTERNAL_ERROR');
  assert.equal(mapNetworkError(netError('ECONNREFUSED')).code, 'PORT_CHANGED');
  assert.equal(mapNetworkError(netError('ECONNRESET')).code, 'DISCONNECTED');
  assert.equal(mapNetworkError(netError('EHOSTUNREACH')).code, 'NETWORK_ERROR');
});

function requestIdOf(init: HttpRequestInit): string {
  return String((init.body as { id?: string })?.id ?? '');
}

function acpReply(result: unknown, init?: HttpRequestInit): GatewayResponse {
  const frame = { jsonrpc: '2.0', id: init ? requestIdOf(init) : 'mock', result };
  return { status: 200, body: { message: `data: ${JSON.stringify(frame)}\n\n` } };
}

function acpFailure(code: number, message: string, init?: HttpRequestInit): GatewayResponse {
  const frame = { jsonrpc: '2.0', id: init ? requestIdOf(init) : 'mock', error: { code, message } };
  return { status: 200, body: { message: `data: ${JSON.stringify(frame)}\n\n` } };
}

function acpNotification(text: string): string {
  const frame = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: FULL_SESSION,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  };
  return `data: ${JSON.stringify(frame)}\n\n`;
}

test('ACP resume：拒绝用 POST /jobs 的 sourceSessionId 续接', async () => {
  const { adapter, transport } = harness();
  await assert.rejects(
    () => adapter.dispatch({ ...dispatchInput(), mode: 'resume' }),
    expectCode('BAD_REQUEST'),
  );
  assert.equal(transport.calls.some((call) => call.url.endsWith('/api/v1/jobs')), false);
  assert.equal(mapAcpRpcError({ error: { code: -32000, message: 'Authentication required' } })?.code, 'AUTH_REQUIRED');
  assert.equal(mapAcpRpcError({ error: { code: -32601, message: 'Method not found' } })?.code, 'ACP_UNAVAILABLE');
  assert.equal(mapAcpRpcError({ result: {} }), null);
});

test('ACP resume：session/load 返回目标会话后才发多轮 prompt', async () => {
  const { adapter, transport } = harness();
  transport.responder = (method, url, init) => {
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    if (url.includes('/acp/connect')) return ok({ connectionId: 'acp-conn-1' });
    if (method === 'DELETE' && url.includes('/api/v1/acp')) return ok({});
    if (method === 'POST' && url.endsWith('/api/v1/acp')) {
      const rpcMethod = (init.body as { method: string }).method;
      if (rpcMethod === 'initialize') return acpReply({ agentCapabilities: { loadSession: true } }, init);
      if (rpcMethod === 'session/load') return acpReply({ sessionId: FULL_SESSION }, init);
      if (rpcMethod === 'session/prompt') return acpReply({ stopReason: 'end_turn' }, init);
    }
    return ok({});
  };
  const result = await adapter.acpResume({ identity, prompt: ['第一轮', '第二轮'] });
  assert.equal(result.sessionId, FULL_SESSION);
  assert.equal(result.turns, 2);
  const rpcs = transport.calls
    .filter((call) => call.method === 'POST' && call.url.endsWith('/api/v1/acp'))
    .map((call) => (call.init.body as { method: string }).method);
  assert.deepEqual(rpcs, ['initialize', 'session/load', 'session/prompt', 'session/prompt']);
  const prompts = transport.calls
    .filter((call) => (call.init.body as { method?: string })?.method === 'session/prompt');
  for (const call of prompts) {
    const params = (call.init.body as { params: { sessionId: string } }).params;
    assert.equal(params.sessionId, FULL_SESSION);
  }
  assert.equal(transport.calls.some((call) => call.url.endsWith('/api/v1/jobs')), false);
});

test('ACP 模型和档位来自同一原会话，设置确认后才发送消息', async () => {
  const { adapter, transport } = harness();
  let model = 'fast';
  let effort = 'low';
  let confirm = true;
  const configOptions = () => [
    { id: 'model-id', type: 'select', category: 'model', currentValue: model,
      options: [{ group: 'featured', name: '常用', options: [
        { value: 'fast', name: 'Fast' }, { value: 'pro', name: 'Pro' },
      ] }] },
    { id: 'reasoning', type: 'select', category: 'thought_level', currentValue: effort,
      options: [{ value: 'low', name: 'Low' }, ...(model === 'pro' ? [{ value: 'high', name: 'High' }] : [])] },
  ];
  transport.responder = (method, url, init) => {
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    if (url.includes('/acp/connect')) return ok({ connectionId: 'acp-conn-settings' });
    if (method === 'DELETE') return ok({});
    const rpc = init.body as { method: string; params: { sessionId: string; configId: string; value: string } };
    if (rpc.method === 'initialize') return acpReply({ agentCapabilities: { loadSession: true } }, init);
    assert.equal(rpc.params.sessionId, FULL_SESSION);
    if (rpc.method === 'session/load') return acpReply({ sessionId: FULL_SESSION, configOptions: configOptions() }, init);
    if (rpc.method === 'session/set_config_option') {
      if (confirm && rpc.params.configId === 'model-id') model = rpc.params.value;
      if (confirm && rpc.params.configId === 'reasoning') effort = rpc.params.value;
      return acpReply({ configOptions: configOptions() }, init);
    }
    assert.equal(rpc.method, 'session/prompt');
    assert.deepEqual({ model, effort }, { model: 'pro', effort: 'high' });
    return acpReply({ stopReason: 'end_turn' }, init);
  };
  const options = await adapter.getSessionModelOptions(identity);
  assert.equal(options.currentModel, 'fast');
  assert.deepEqual(options.models.map((item) => [item.id, item.efforts.map((choice) => choice.id)]),
    [['fast', ['low']], ['pro', []]]);
  const changed = await adapter.getSessionModelOptions(identity, undefined, 'pro');
  assert.equal(changed.currentModel, 'pro');
  assert.deepEqual(changed.models.map((item) => [item.id, item.efforts]),
    [['fast', []], ['pro', [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }]]]);
  assert.equal(transport.calls.some((call) => (call.init.body as { method?: string })?.method === 'session/prompt'), false);
  assert.equal((await adapter.acpResume({ identity, prompt: '测试原会话', model: 'pro', effort: 'high' })).turns, 1);
  confirm = false;
  await assert.rejects(() => adapter.acpResume({ identity, prompt: '不会发送', model: 'fast' }),
    expectCode('ACP_INVALID_RESPONSE'));
  assert.equal(transport.calls.filter((call) => (call.init.body as { method?: string })?.method === 'session/prompt').length, 1);
});

test('ACP resume：错误会话/未登录/能力不可用都不发 prompt', async () => {
  const cases = [
    { name: '错误会话', adjust: (state: { loadedId: string; auth: boolean; load: boolean }) => { state.loadedId = 'sess_ffffffffffffffffffffffffffffffff'; }, code: 'SESSION_MISMATCH' },
    { name: '未登录', adjust: (state: { loadedId: string; auth: boolean; load: boolean }) => { state.auth = true; }, code: 'AUTH_REQUIRED' },
    { name: '能力不可用', adjust: (state: { loadedId: string; auth: boolean; load: boolean }) => { state.load = false; }, code: 'ACP_UNAVAILABLE' },
  ] as const;
  for (const item of cases) {
    const { adapter, transport } = harness();
    const state = { loadedId: FULL_SESSION, auth: false, load: true };
    item.adjust(state);
    transport.responder = (method, url, init) => {
      if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
      if (url.includes('/acp/connect')) return ok({ connectionId: 'acp-conn-1' });
      if (method === 'DELETE' && url.includes('/api/v1/acp')) return ok({});
      if (method === 'POST' && url.endsWith('/api/v1/acp')) {
        const rpcMethod = (init.body as { method: string }).method;
        if (rpcMethod === 'initialize') return acpReply({ agentCapabilities: { loadSession: state.load } }, init);
        if (rpcMethod === 'session/load') {
          return state.auth
            ? acpFailure(-32000, 'Authentication required', init)
            : acpReply({ sessionId: state.loadedId }, init);
        }
      }
      return ok({});
    };
    await assert.rejects(
      () => adapter.acpResume({ identity, prompt: '第一轮' }),
      expectCode(item.code),
    );
    assert.equal(
      transport.calls.some((call) => (call.init.body as { method?: string })?.method === 'session/prompt'),
      false,
      `${item.name} 不应发 prompt`,
    );
    assert.equal(transport.calls.some((call) => call.url.endsWith('/api/v1/jobs')), false);
    assert.equal(transport.calls.some((call) => (call.init.body as { method?: string })?.method === 'session/new'), false);
  }
});

test('ACP resume：load 不回显 sessionId 时按会话列表复核目标', async () => {
  const { adapter, transport } = harness();
  transport.responder = (method, url, init) => {
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    if (url.includes('/acp/connect')) return ok({ connectionId: 'acp-conn-1' });
    if (method === 'DELETE' && url.includes('/api/v1/acp')) return ok({});
    if (method === 'POST' && url.endsWith('/api/v1/acp')) {
      const rpcMethod = (init.body as { method: string }).method;
      if (rpcMethod === 'initialize') return acpReply({ agentCapabilities: { loadSession: true } }, init);
      if (rpcMethod === 'session/load') return acpReply({ models: [], configOptions: [] }, init);
      if (rpcMethod === 'session/prompt') return acpReply({ stopReason: 'end_turn' }, init);
    }
    return ok({});
  };
  const result = await adapter.acpResume({ identity, prompt: '第二轮' });
  assert.equal(result.confirmation, 'session-list');
  assert.equal(result.sessionId, FULL_SESSION);
  assert.equal(transport.calls.some((call) => (call.init.body as { method?: string })?.method === 'session/prompt'), true);
});

test('ACP resume：load 不回显且会话列表无目标时明确失败', async () => {
  const { adapter, transport } = harness();
  transport.responder = (method, url, init) => {
    if (url.includes('/sessions')) return ok({ sessions: [] });
    if (url.includes('/acp/connect')) return ok({ connectionId: 'acp-conn-1' });
    if (method === 'DELETE' && url.includes('/api/v1/acp')) return ok({});
    if (method === 'POST' && url.endsWith('/api/v1/acp')) {
      const rpcMethod = (init.body as { method: string }).method;
      if (rpcMethod === 'initialize') return acpReply({ agentCapabilities: { loadSession: true } }, init);
      if (rpcMethod === 'session/load') return acpReply({ models: [], configOptions: [] }, init);
    }
    return ok({});
  };
  await assert.rejects(() => adapter.acpResume({ identity, prompt: '第二轮' }), expectCode('SESSION_NOT_FOUND'));
  assert.equal(transport.calls.some((call) => (call.init.body as { method?: string })?.method === 'session/prompt'), false);
});

function resumeHarness(promptReply: (init: HttpRequestInit) => GatewayResponse): {
  adapter: WorkBuddyHttpAdapter;
  transport: MockTransport;
} {
  const { adapter, transport } = harness();
  transport.responder = (method, url, init) => {
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    if (url.includes('/acp/connect')) return ok({ connectionId: 'acp-conn-r3' });
    if (method === 'DELETE' && url.includes('/api/v1/acp')) return ok({});
    if (method === 'POST' && url.endsWith('/api/v1/acp')) {
      const rpcMethod = (init.body as { method: string }).method;
      if (rpcMethod === 'initialize') return acpReply({ agentCapabilities: { loadSession: true } }, init);
      if (rpcMethod === 'session/load') return acpReply({ sessionId: FULL_SESSION }, init);
      if (rpcMethod === 'session/prompt') return promptReply(init);
    }
    return ok({});
  };
  return { adapter, transport };
}

test('ACP resume R3：空结果、错 ID、只有通知帧都明确失败', async () => {
  const wrongId = (init: HttpRequestInit): GatewayResponse => {
    const frame = {
      jsonrpc: '2.0',
      id: `wrong-${requestIdOf(init)}`,
      result: { stopReason: 'end_turn' },
    };
    return { status: 200, body: { message: `data: ${JSON.stringify(frame)}\n\n` } };
  };
  const cases: Array<{ name: string; reply: (init: HttpRequestInit) => GatewayResponse }> = [
    { name: '空对象', reply: (init) => acpReply({}, init) },
    { name: '错 ID', reply: wrongId },
    { name: '只有通知帧', reply: () => ({ status: 200, body: { message: acpNotification('半句输出') } }) },
  ];
  for (const item of cases) {
    const { adapter, transport } = resumeHarness(item.reply);
    await assert.rejects(
      () => adapter.acpResume({ identity, prompt: '第一轮' }),
      expectCode('ACP_INVALID_RESPONSE'),
      item.name,
    );
    assert.equal(
      transport.calls.some((call) => call.url.endsWith('/api/v1/jobs')),
      false,
      `${item.name} 不应建 Job`,
    );
    assert.equal(
      transport.calls.some((call) => (call.init.body as { method?: string })?.method === 'session/new'),
      false,
      `${item.name} 不应新建会话`,
    );
  }
});

test('ACP resume R3：取消与正常终态分开回报，并回读通知输出', async () => {
  const withOutput = (init: HttpRequestInit, stopReason: string): GatewayResponse => {
    const result = { jsonrpc: '2.0', id: requestIdOf(init), result: { stopReason } };
    return {
      status: 200,
      body: { message: `${acpNotification(`输出-${stopReason}`)}${`data: ${JSON.stringify(result)}\n\n`}` },
    };
  };

  const success = resumeHarness((init) => withOutput(init, 'end_turn'));
  const successResult = await success.adapter.acpResume({ identity, prompt: ['第一轮', '第二轮'] });
  assert.equal(successResult.status, 'succeeded');
  assert.equal(successResult.turns, 2);
  assert.equal(successResult.output, '输出-end_turn\n输出-end_turn');
  const requestIds = success.transport.calls
    .filter((call) => (call.init.body as { method?: string })?.method === 'session/prompt')
    .map((call) => String((call.init.body as { id?: string })?.id ?? ''));
  assert.equal(new Set(requestIds).size, 2, '两轮 prompt 必须使用不同 JSON-RPC ID');

  const canceled = resumeHarness((init) => withOutput(init, 'cancelled'));
  const canceledResult = await canceled.adapter.acpResume({ identity, prompt: ['第一轮', '第二轮'] });
  assert.equal(canceledResult.status, 'canceled');
  assert.equal(canceledResult.stopReason, 'cancelled');
  assert.equal(canceledResult.turns, 0, '取消不能计入成功轮次');
  assert.equal(canceledResult.output, '输出-cancelled');
  assert.equal(
    canceled.transport.calls.filter((call) => (call.init.body as { method?: string })?.method === 'session/prompt').length,
    1,
    '取消后不应继续下一轮',
  );
});

test('ACP HTTP SSE 收到匹配的 JSON-RPC 结果后完成，不等待流关闭', async (t) => {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const { id } = JSON.parse(body) as { id: string };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })}\r\n\r\n`);
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const adapter = new WorkBuddyHttpAdapter({
    baseUrl: `http://127.0.0.1:${address.port}`, token: () => PLACEHOLDER_TOKEN,
  });
  const reply = await adapter.acpRequest('session/prompt', {}, 'test-acp', AbortSignal.timeout(3_000));
  assert.deepEqual(reply['result'], { stopReason: 'end_turn' });
});

test('ACP prompt 收到 SSE 更新但缺少终态时，超时证据记录 HTTP 和帧进度', async (t) => {
  const server = createServer(async (request, response) => {
    const json = (body: unknown) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.url?.startsWith('/api/v1/sessions?')) {
      json({ data: { sessions: [{ id: FULL_SESSION, cwd: CWD }] } });
      return;
    }
    if (request.url === '/api/v1/acp/connect') {
      json({ connectionId: 'test-acp' });
      return;
    }
    if (request.method === 'DELETE') {
      json({});
      return;
    }
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const { id, method } = JSON.parse(body) as { id: string; method: string };
    if (method === 'session/prompt') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(acpNotification('upstream partial reply'));
      return;
    }
    const result = method === 'initialize' ? { agentCapabilities: { loadSession: true } } : { sessionId: FULL_SESSION };
    json({ jsonrpc: '2.0', id, result });
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const adapter = new WorkBuddyHttpAdapter({
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: () => PLACEHOLDER_TOKEN,
    localIdentity: () => identity,
  });
  await assert.rejects(adapter.acpResume({
    identity: { ...identity, upstreamSessionId: FULL_SESSION }, prompt: 'continue', signal: AbortSignal.timeout(2_000),
  }), (error: unknown) => {
    assert.ok(error instanceof WorkBuddyGatewayError);
    assert.equal(error.code, 'ACP_PROMPT_TIMEOUT');
    assert.deepEqual(error.details['promptHttp'], {
      httpStatus: 200, bodyMode: 'sse', sseFrames: 1, matchedReply: false,
    });
    return true;
  });
});

test('ACP load 的本地截止时间单独归类，请求未进入 prompt', async () => {
  const { adapter, transport } = harness();
  const controller = new AbortController();
  transport.responder = (method, url, init) => {
    if (url.includes('/sessions')) return ok({ sessions: [{ id: FULL_SESSION, cwd: CWD }] });
    if (url.endsWith('/acp/connect')) return ok({ connectionId: 'test-acp' });
    if (method === 'DELETE') return ok({});
    const rpc = init.body as { method: string };
    if (rpc.method === 'initialize') return acpReply({ agentCapabilities: { loadSession: true } }, init);
    assert.equal(rpc.method, 'session/load');
    controller.abort(new DOMException('timeout', 'TimeoutError'));
    init.signal?.throwIfAborted();
    throw new Error('session/load should have received the signal');
  };
  const stages: string[] = [];
  await assert.rejects(adapter.acpResume({
    identity: { ...identity, upstreamSessionId: FULL_SESSION }, prompt: 'continue',
    signal: controller.signal, onStage: (stage) => stages.push(stage),
  }), (error: unknown) => {
    assert.ok(error instanceof WorkBuddyGatewayError);
    assert.equal(error.code, 'ACP_LOAD_TIMEOUT');
    assert.equal(error.details['timeoutSource'], 'run-deadline');
    return true;
  });
  assert.deepEqual(stages, ['setup', 'load']);
});

const ORIGINAL_SHORT_JOB = '296f9841';
const ORIGINAL_LIVE_SESSION = '296f9841-71a1-4e31-bcad-e585766c2f05';
const REPEATED_PROMPT = 'repeat this prompt';

function replyUpdate(type: string, text: string, conversation: string, modelRequest?: string) {
  return {
    sessionUpdate: type, messageId: `${conversation}-${type}`,
    content: { type: 'text', text },
    _meta: {
      'codebuddy.ai/conversationRequestId': conversation,
      ...(modelRequest ? {
        'codebuddy.ai/modelRequestId': modelRequest,
        'codebuddy.ai/requestModelId': 'hy4flash',
        'codebuddy.ai/responseModelId': 'hy4-flash',
      } : {}),
    },
  };
}

function liveReplyHarness() {
  const { adapter, transport, setPort } = harness();
  const original = [
    replyUpdate('user_message_chunk', REPEATED_PROMPT, 'first-conversation'),
    replyUpdate('agent_message_chunk', 'previous answer', 'first-conversation', 'first-model-request'),
  ];
  const user = replyUpdate('user_message_chunk', REPEATED_PROMPT, 'second-conversation');
  const assistant = replyUpdate('agent_message_chunk', 'answer for this run', 'second-conversation', 'second-model-request');
  const demo = {
    initial: {
      id: ORIGINAL_SHORT_JOB, shortId: ORIGINAL_SHORT_JOB, sessionId: ORIGINAL_LIVE_SESSION, cwd: CWD,
      state: 'done', status: 'idle', alive: true, settled: true, idleSince: 10,
    },
    transcript: (poll: number) => poll === 1 ? original : poll === 2
      ? [...original, assistant, user] : [...original, user,
        replyUpdate('agent_thought_chunk', 'private thought', 'second-conversation'), assistant],
    beforeReply: (_lookup: number): Record<string, unknown> => ({}),
    afterReply: (poll: number) => poll >= 4 ? { idleSince: 20 } : {},
    send: (_init: HttpRequestInit): GatewayResponse => ok({}),
    lookups: 0,
    polls: 0,
    sent: false,
  };
  transport.responder = (method, url, init) => {
    if (method === 'POST') {
      assert.match(new URL(url).pathname, new RegExp(`^/api/v1/jobs/(?:${ORIGINAL_SHORT_JOB}|${FULL_JOB})/reply$`));
      demo.sent = true;
      return demo.send(init);
    }
    if (url.endsWith('/transcript')) {
      assert.match(url, new RegExp(`(?:${ORIGINAL_SHORT_JOB}|${FULL_JOB})/transcript$`));
      const updates = demo.sent ? demo.transcript(++demo.polls) : original;
      return ok({ sessionId: ORIGINAL_LIVE_SESSION, updates });
    }
    return ok({ job: { ...demo.initial, ...(demo.sent ? demo.afterReply(demo.polls) : demo.beforeReply(++demo.lookups)) } });
  };
  const input = {
    identity: { ...identity, upstreamSessionId: ORIGINAL_LIVE_SESSION },
    jobId: ORIGINAL_SHORT_JOB, prompt: REPEATED_PROMPT, pollMs: 10, timeoutMs: 600,
  };
  return { adapter, transport, setPort, demo, input };
}

test('原 Job 只 POST 一次；重复提示、乱序和前轮 idle 不能提前写成功', async () => {
  const { adapter, transport, demo, input } = liveReplyHarness();
  const turn = await adapter.resumeLiveJob(input);
  assert.equal(turn?.output, 'answer for this run');
  assert.equal(turn?.sessionId, ORIGINAL_LIVE_SESSION);
  assert.equal(turn?.conversationRequestId, 'second-conversation');
  assert.deepEqual(turn?.models.map(({ modelRequestId, responseModelId }) => [modelRequestId, responseModelId]),
    [['second-model-request', 'hy4-flash']]);
  assert.equal(demo.polls, 5);
  assert.deepEqual(transport.calls.filter(({ method }) => method === 'POST').map(({ init }) => init.body),
    [{ text: REPEATED_PROMPT, bash: false }]);
});

test('原 Job 忙碌或绑定的会话/cwd 不符时拒绝；明确退出时可由调用方走 ACP', async () => {
  for (const [change, expected] of [
    [{ status: 'busy', state: 'working', settled: false }, 'BUSY'],
    [{ sessionId: FULL_SESSION }, 'SESSION_MISMATCH'],
    [{ cwd: 'C:/another-project' }, 'IDENTITY_MISMATCH'],
    [{ alive: false }, null],
  ] as const) {
    const { adapter, transport, demo, input } = liveReplyHarness();
    Object.assign(demo.initial, change);
    if (expected) {
      await assert.rejects(adapter.resumeLiveJob(input), (error) =>
        error instanceof WorkBuddyGatewayError && error.code === expected);
    } else {
      assert.equal(await adapter.resumeLiveJob(input), null);
    }
    assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 0);
  }
});

const replacementJob = { id: '87231bac', shortId: '87231bac' };

test('以会话 ID 绑定时，投递前换成同会话的另一个 Job 也必须拒绝', async () => {
  const { adapter, transport, demo, input } = liveReplyHarness();
  demo.beforeReply = (lookup) => lookup === 2 ? replacementJob : {};
  await assert.rejects(adapter.resumeLiveJob({ ...input, jobId: ORIGINAL_LIVE_SESSION }), (error) =>
    error instanceof WorkBuddyGatewayError && error.code === 'IDENTITY_MISMATCH');
  assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 0);
});

test('已投递后换成同会话的另一个 Job 时失败，一次 POST 且无 ACP 回退', async () => {
  const { adapter, transport, demo, input } = liveReplyHarness();
  demo.afterReply = () => ({ ...replacementJob, idleSince: 20 });
  await assert.rejects(adapter.resumeLiveJob({ ...input, jobId: ORIGINAL_LIVE_SESSION }), (error) =>
    error instanceof WorkBuddyGatewayError && error.code === 'IDENTITY_MISMATCH'
    && error.details['attempted'] === true);
  assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 1);
  assert.equal(transport.calls.some(({ url }) => url.includes('/acp')), false);
});

test('小版本详情可省略或切换别名，投递仍使用首次固定的稳定 Job ID', async () => {
  const { adapter, transport, demo, input } = liveReplyHarness();
  demo.beforeReply = (lookup) => lookup === 1 ? { fullId: FULL_JOB } : { id: ORIGINAL_LIVE_SESSION };
  demo.afterReply = (poll) => ({ id: ORIGINAL_LIVE_SESSION, idleSince: poll >= 4 ? 20 : 10 });
  const turn = await adapter.resumeLiveJob({ ...input, jobId: ORIGINAL_LIVE_SESSION });
  assert.equal(turn?.output, 'answer for this run');
  assert.deepEqual(transport.calls.filter(({ method }) => method === 'POST').map(({ url }) => new URL(url).pathname),
    [`/api/v1/jobs/${FULL_JOB}/reply`]);
});

test('独立 Job ID 缺失或部分标识变化时不能以会话 ID 确认目标', async () => {
  for (const phase of ['initial-id-missing', 'stable-id-changed', 'terminal-id-missing']) {
    const { adapter, transport, demo, input } = liveReplyHarness();
    if (phase === 'stable-id-changed') {
      demo.beforeReply = (lookup) => ({ fullId: lookup === 1 ? FULL_JOB : 'replacement-stable-job' });
    } else if (phase === 'terminal-id-missing') {
      demo.afterReply = () => ({ id: ORIGINAL_LIVE_SESSION, shortId: null, idleSince: 20 });
    } else {
      Object.assign(demo.initial, { id: ORIGINAL_LIVE_SESSION, shortId: ORIGINAL_LIVE_SESSION });
    }
    await assert.rejects(adapter.resumeLiveJob({ ...input, jobId: ORIGINAL_LIVE_SESSION }), (error) =>
      error instanceof WorkBuddyGatewayError && error.code === 'IDENTITY_MISMATCH'
      && error.details['field'] === 'jobId');
    assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, Number(phase === 'terminal-id-missing'));
  }
});

test('终态后的快照缺少本轮正文时，不用终态前的正文完成续接', async () => {
  const { adapter, transport, demo, input } = liveReplyHarness();
  const old = demo.transcript(1);
  const partial = demo.transcript(3);
  demo.afterReply = () => ({ idleSince: 20 });
  demo.transcript = (poll) => poll % 2 ? partial : old;
  await assert.rejects(adapter.resumeLiveJob({ ...input, timeoutMs: 200 }), (error) =>
    error instanceof WorkBuddyGatewayError && error.code === 'JOB_REPLY_OUTPUT_MISSING'
    && error.details['replayState'] === 'awaiting-user');
  assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 1);
});

for (const restored of [null, 'part2', 'part2part3']) {
  test(restored ? `跨轮询回放缩短后恢复为 part1${restored}` : '跨轮询回放一直缩短时失败，只投递一次', async () => {
    const { adapter, transport, demo, input } = liveReplyHarness();
    const partial = [...demo.transcript(1),
      replyUpdate('user_message_chunk', REPEATED_PROMPT, 'second-conversation'),
      replyUpdate('agent_message_chunk', 'part1', 'second-conversation', 'second-model-request')];
    const snapshot = (tail: string) => [...partial,
      replyUpdate('agent_message_chunk', tail, 'second-conversation', 'second-model-request')];
    demo.afterReply = () => ({ idleSince: 20 });
    demo.transcript = (poll) => {
      if (poll === 1) return snapshot('part2');
      if (poll >= 5 && restored) return snapshot(restored);
      return partial;
    };
    if (restored) {
      const result = await adapter.resumeLiveJob(input);
      assert.equal(result?.output, `part1${restored}`);
      assert.ok(demo.polls >= 5);
    } else {
      await assert.rejects(adapter.resumeLiveJob({ ...input, timeoutMs: 200 }), (error) =>
        error instanceof WorkBuddyGatewayError && error.code === 'JOB_REPLY_TIMEOUT'
        && error.details['replayState'] === 'incomplete-final');
      assert.ok(demo.polls >= 4);
    }
    assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 1);
  });
}

test('同一 Job 轮次出现不能追加对账的正文时明确失败', async () => {
  const { adapter, transport, demo, input } = liveReplyHarness();
  const initial = demo.transcript(3);
  const changed = [...initial.slice(0, -1),
    replyUpdate('agent_message_chunk', 'incompatible text', 'second-conversation', 'second-model-request')];
  demo.afterReply = () => ({ idleSince: 20 });
  demo.transcript = (poll) => poll === 1 ? initial : changed;
  await assert.rejects(adapter.resumeLiveJob(input), (error) =>
    error instanceof WorkBuddyGatewayError && error.code === 'JOB_REPLY_CORRELATION');
  assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 1);
});

test('原 Job 失联只尝试投递一次，端口变化也不重发', async () => {
  const { adapter, transport, demo, input, setPort } = liveReplyHarness();
  demo.send = () => {
    setPort(8322);
    throw netError('ECONNREFUSED');
  };
  await assert.rejects(adapter.resumeLiveJob(input), (error) =>
    error instanceof WorkBuddyGatewayError && error.code === 'JOB_REPLY_UNCERTAIN'
    && error.details['attempted'] === true && error.details['acknowledged'] === false
    && error.details['upstreamCode'] === 'PORT_CHANGED');
  assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 1);
});

test('原 Job 提前取消不发请求，投递时取消只停止等待', async () => {
  for (const early of [true, false]) {
    const { adapter, transport, demo, input } = liveReplyHarness();
    const controller = new AbortController();
    if (early) controller.abort();
    demo.send = () => { controller.abort(); return ok({}); };
    await assert.rejects(adapter.resumeLiveJob({ ...input, signal: controller.signal }), (error) =>
      error instanceof WorkBuddyGatewayError && error.code === 'JOB_REPLY_CANCELED'
      && error.details['attempted'] === !early);
    assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, early ? 0 : 1);
  }
});

test('原 Job 本轮缺正文、复用上轮模型请求、失败或更换 cwd 时均不返回成功', async () => {
  for (const code of ['JOB_REPLY_OUTPUT_MISSING', 'JOB_REPLY_CORRELATION', 'JOB_REPLY_FAILED', 'IDENTITY_MISMATCH']) {
    const { adapter, transport, demo, input } = liveReplyHarness();
    const old = demo.transcript(1);
    demo.transcript = () => [...old,
      replyUpdate('user_message_chunk', REPEATED_PROMPT, 'second-conversation'),
      ...(code === 'JOB_REPLY_OUTPUT_MISSING' ? []
        : [replyUpdate('agent_message_chunk', 'current answer', 'second-conversation',
          code === 'JOB_REPLY_CORRELATION' ? 'first-model-request' : 'second-model-request')]),
    ];
    demo.afterReply = () => ({ idleSince: 20,
      ...(code === 'JOB_REPLY_FAILED' ? { state: 'failed' } : {}),
      ...(code === 'IDENTITY_MISMATCH' ? { cwd: 'C:/wrong' } : {}),
    });
    await assert.rejects(adapter.resumeLiveJob({ ...input, timeoutMs: 200 }), (error) =>
      error instanceof WorkBuddyGatewayError && error.code === code);
    assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 1);
  }
});

test('原 Job 回放持续乱序或终态未推进时，保留超时所处的阶段', async () => {
  for (const ordered of [true, false]) {
    const { adapter, demo, input, transport } = liveReplyHarness();
    const snapshot = demo.transcript(ordered ? 3 : 2);
    demo.transcript = () => snapshot;
    if (ordered) demo.afterReply = () => ({});
    await assert.rejects(adapter.resumeLiveJob({ ...input, timeoutMs: 200 }), (error) =>
      error instanceof WorkBuddyGatewayError && error.code === 'JOB_REPLY_TIMEOUT'
      && error.details['replayState'] === (ordered ? 'matched' : 'out-of-order')
      && error.details['freshTerminal'] === (ordered ? false : true));
    assert.equal(transport.calls.filter(({ method }) => method === 'POST').length, 1);
  }
});
