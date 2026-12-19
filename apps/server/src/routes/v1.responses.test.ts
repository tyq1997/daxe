import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { ChatGateway, type GatewayConnection } from '../modules/gateway/service.ts';
import { normalizeResponsesRequest, ResponsesRequestError } from '../modules/gateway/responses.ts';
import type { ProviderSettings } from '../modules/providers/settingsStore.ts';
import { ModelRouter } from '../modules/routing/router.ts';
import { RoutingStore } from '../modules/routing/store.ts';
import type { RoutingConfig } from '../modules/routing/types.ts';
import { registerGatewayRoutes, type GatewayRoutesDeps } from './v1.ts';

/**
 * TAN-11043：真实本地 HTTP 端点 + 独立回环上游。
 * 全部上游响应来自本机 mock（模拟）；Fastify/HTTP/SSE/abort 为真实进程执行（真实）。
 * 不含任何真实厂商凭据，测试 Key 为 sk-test-* 占位。
 */

const TEST_KEY = 'sk-test-loopback-not-a-real-key';
const MODEL = 'hy4-flash';

type Recorded = Record<string, unknown>;

function settings(baseUrl: string, provider = 'p1', model = MODEL): ProviderSettings {
  return {
    provider,
    baseUrl,
    model,
    note: '',
    isDefault: provider === 'p1',
    status: 'ok',
    latencyMs: null,
    testedModel: model,
    errorMessage: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function loopbackUpstream(
  t: TestContext,
  handler: (body: Recorded, req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      await handler(JSON.parse(raw || '{}') as Recorded, req, res);
    })().catch((error: unknown) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

async function daxeHttp(
  t: TestContext,
  upstreamBaseUrl: string,
  options: {
    onEvent?: (event: Recorded) => void;
    connections?: {
      list: (ownerKey: string) => GatewayConnection[];
      resolve: (ownerKey: string, connection: GatewayConnection) => string;
    };
    scope?: GatewayRoutesDeps['scope'];
    providers?: Array<{ provider: string; baseUrl: string; model?: string }>;
    router?: () => ModelRouter | undefined;
  } = {},
): Promise<string> {
  const app: FastifyInstance = Fastify({ logger: false });
  const providers = options.providers ?? [{ provider: 'p1', baseUrl: upstreamBaseUrl, model: MODEL }];
  const configured = providers.map((item) => settings(item.baseUrl, item.provider, item.model ?? MODEL));
  const gateway = new ChatGateway({
    settings: {
      list: () => configured,
      get: (provider) => configured.find((item) => item.provider === provider),
    },
    vault: {
      list: (provider) => configured.filter((item) => !provider || item.provider === provider).map((item) => ({ id: `k-${item.provider}`, provider: item.provider })),
      resolve: () => TEST_KEY,
    },
    fetchImpl: fetch,
    sleep: async () => undefined,
    timeoutMs: 8_000,
    streamIdleMs: 4_000,
    ...(options.connections ? { connections: options.connections } : {}),
  });
  registerGatewayRoutes(app, {
    gateway: () => gateway,
    router: options.router,
    scope: options.scope,
    onResponsesEvent: options.onEvent as never,
  });
  t.after(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/v1`;
}

function sse(res: ServerResponse, chunks: unknown[], closeWithoutDone = false): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  if (!closeWithoutDone) res.write('data: [DONE]\n\n');
  res.end();
}

function chatChunk(content: string | null, finish: string | null = null, usage?: unknown): Recorded {
  return {
    id: 'cmpl-loopback',
    created: 1_700_000_000,
    model: MODEL,
    choices: [{ index: 0, delta: content === null ? {} : { role: 'assistant', content }, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

function parseEvents(text: string): Array<Recorded & { type: string }> {
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: '))
    .map((block) => {
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n');
      return (data === '[DONE]' ? { type: '[DONE]' } : JSON.parse(data)) as Recorded & { type: string };
    });
}

async function post(base: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** 真实 ModelRouter + 临时 JSON 配置，不改用户默认 ~/.daex/routing.json。 */
async function routerFixture(t: TestContext, config: RoutingConfig): Promise<() => ModelRouter> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-11043-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new RoutingStore(join(dir, 'routing.json'));
  store.save(config);
  const router = new ModelRouter({
    store,
    lookup: () => ({ contextWindow: 32_768, price: { inputPerMTok: 0, outputPerMTok: 0 } }),
    complete: async () => undefined,
  });
  return () => router;
}

function chatJson(content: string, model = MODEL): Recorded {
  return {
    id: 'cmpl-loopback',
    created: 1,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
}

test('TAN-11043 R1 分片 SSE：事件顺序、usage、终态与响应头（真实 HTTP + 模拟上游）', async (t) => {
  const up = await loopbackUpstream(t, (_body, _req, res) => {
    sse(res, [
      chatChunk('你'),
      chatChunk('好'),
      chatChunk(null, 'stop'),
      { id: 'cmpl-loopback', created: 1, model: MODEL, choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
    ]);
  });
  const base = await daxeHttp(t, up);
  const res = await post(base, { model: MODEL, stream: true, store: false, input: '说你好' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-daex-responses-store'), 'false');
  assert.equal(res.headers.get('x-daex-responses-mode'), 'translated-chat-completions');
  assert.ok(res.headers.get('x-daex-responses-contract')?.startsWith('responses-v1'));
  const events = parseEvents(await res.text());
  const types = events.map((event) => event.type);
  assert.deepEqual(types.slice(0, 5), [
    'response.created',
    'response.in_progress',
    'response.output_item.added',
    'response.content_part.added',
    'response.output_text.delta',
  ]);
  assert.deepEqual(types.slice(-5), [
    'response.output_text.done',
    'response.content_part.done',
    'response.output_item.done',
    'response.completed',
    '[DONE]',
  ]);
  assert.deepEqual(events.map((event) => event.sequence_number).slice(0, 5), [0, 1, 2, 3, 4]);
  const completed = events.find((event) => event.type === 'response.completed');
  const response = completed?.response as Recorded;
  assert.equal(response['status'], 'completed');
  assert.equal(response['output_text'], '你好');
  assert.deepEqual(response['usage'], {
    input_tokens: 4,
    output_tokens: 2,
    total_tokens: 6,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  });
});

test('TAN-11043 R2 非法字段：store/previous_response_id/未知字段/item 类型逐项精确拒绝', async (t) => {
  const up = await loopbackUpstream(t, () => undefined);
  const base = await daxeHttp(t, up);
  const cases: Array<{ name: string; body: unknown; param: string }> = [
    { name: 'store=true', body: { model: MODEL, input: 'x', store: true }, param: 'store' },
    { name: 'previous_response_id', body: { model: MODEL, input: 'x', previous_response_id: 'resp_x' }, param: 'previous_response_id' },
    { name: 'unknown field', body: { model: MODEL, input: 'x', mystery: 1 }, param: 'mystery' },
    { name: 'reasoning item', body: { model: MODEL, input: [{ type: 'reasoning',Summary: [] }] }, param: 'input[0].type' },
    { name: 'image content', body: { model: MODEL, input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://x.invalid/a.png' }] }] }, param: 'input[0].content[0]' },
    { name: 'hosted tool', body: { model: MODEL, input: 'x', tools: [{ type: 'web_search' }] }, param: 'tools[0].type' },
  ];
  for (const item of cases) {
    const res = await post(base, item.body);
    const text = await res.text();
    assert.equal(res.status, 400, `${item.name} 应 400：${text}`);
    const payload = JSON.parse(text) as { error: { code: string; param: string } };
    assert.equal(payload.error.code, 'invalid_request_error');
    assert.equal(payload.error.param, item.param, item.name);
  }
});

test('TAN-11100 Codex 首轮附加字段通过 Responses，字段值不进入上游或降级响应头', async (t) => {
  const seen: Recorded[] = [];
  const up = await loopbackUpstream(t, (body, _req, res) => {
    seen.push(body);
    sse(res, [chatChunk('ready'), chatChunk(null, 'stop')]);
  });
  const base = await daxeHttp(t, up);
  const clientHints = {
    prompt_cache_key: 'codex-loopback-cache',
    client_metadata: {
      session_id: 'local-fixture-session',
      'x-codex-turn-metadata': '{"origin":"loopback"}',
    },
  };
  for (const hints of [
    clientHints,
    { prompt_cache_key: null },
    { client_metadata: clientHints.client_metadata },
  ]) {
    const res = await post(base, { model: MODEL, input: 'hello', store: false, stream: true, ...hints });
    assert.equal(res.status, 200);
    const degraded = decodeURIComponent(res.headers.get('x-daex-responses-degraded') ?? '');
    assert.deepEqual(degraded.split(','), Object.keys(hints));
    assert.ok(parseEvents(await res.text()).some((event) => event.type === 'response.completed'));
  }

  assert.equal(seen.length, 3);
  for (const body of seen) {
    assert.equal(Object.hasOwn(body, 'prompt_cache_key'), false);
    assert.equal(Object.hasOwn(body, 'client_metadata'), false);
    assert.equal(JSON.stringify(body).includes('local-fixture-session'), false);
  }
});

test('TAN-11102 校验独立 function 定义，拒绝非 function、混合结构和命名空间回放', async (t) => {
  const seen: Recorded[] = [];
  const up = await loopbackUpstream(t, (body, _req, res) => {
    seen.push(body);
    sse(res, [chatChunk('ready'), chatChunk(null, 'stop')]);
  });
  const base = await daxeHttp(t, up);
  const definition = {
    name: 'lookup_fixture',
    description: 'Fetch a fixture by ID',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      additionalProperties: false,
    },
  };
  const flat = { type: 'function', ...definition, strict: true };
  const nested = { type: 'function', function: { ...definition, strict: true } };
  for (const tool of [flat, nested]) {
    const res = await post(base, { model: MODEL, input: 'test', tools: [tool], stream: true });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('x-daex-responses-degraded') ?? '', /tools\.strict/);
    await res.text();
    assert.deepEqual(seen.at(-1)?.['tools'], [{ type: 'function', function: definition }]);
  }

  const rejected = [
    [[], 'tools[0]'],
    [null, 'tools[0]'],
    [{ type: 'namespace', name: 'fixture', tools: [flat] }, 'tools[0].type'],
    [{ type: 'web_search' }, 'tools[0].type'],
    [{ type: 'tool_search' }, 'tools[0].type'],
    [{ type: 'custom' }, 'tools[0].type'],
    [{ ...flat, name: 'bad name' }, 'tools[0].name'],
    [{ ...flat, description: 42 }, 'tools[0].description'],
    [{ ...flat, parameters: [] }, 'tools[0].parameters'],
    [{ ...flat, strict: 'true' }, 'tools[0].strict'],
    [{ ...flat, defer_loading: true }, 'tools[0]'],
    [{ ...nested, function: [] }, 'tools[0].function'],
    [{ ...nested, name: 'conflicting_name' }, 'tools[0]'],
  ];
  for (const [tool, param] of rejected) {
    const res = await post(base, { model: MODEL, input: 'test', tools: [tool] });
    assert.equal(res.status, 400, String(param));
    const { error } = await res.json() as { error: { param: string; message: string } };
    assert.equal(error.param, param);
    if (param === 'tools[0].type') assert.match(error.message, /function.*namespace.*web_search/);
  }

  const namespacedCall = await post(base, {
    model: MODEL,
    input: [{ type: 'function_call', call_id: 'call_fixture', namespace: 'fixture', name: definition.name, arguments: '{}' }],
  });
  assert.equal(namespacedCall.status, 400);
  assert.equal(((await namespacedCall.json()) as { error: { param: string } }).error.param, 'input[0].namespace');
  assert.equal(seen.length, 2);
});

test('TAN-11100 附加字段的类型和大小受限，未知与有状态请求仍被拒绝', async (t) => {
  let upstreamCalls = 0;
  const up = await loopbackUpstream(t, (_body, _req, res) => {
    upstreamCalls++;
    res.end();
  });
  const base = await daxeHttp(t, up);
  const tooManyEntries = Object.fromEntries(
    Array.from({ length: 33 }, (_unused, index) => ['key-' + index, 'value']),
  );
  const cases = [
    { payload: { prompt_cache_key: 42 }, param: 'prompt_cache_key' },
    { payload: { prompt_cache_key: 'x'.repeat(513) }, param: 'prompt_cache_key' },
    { payload: { client_metadata: ['value'] }, param: 'client_metadata' },
    { payload: { client_metadata: { session_id: { id: 'nested' } } }, param: 'client_metadata.session_id' },
    { payload: { client_metadata: { session_id: 'x'.repeat(16_385) } }, param: 'client_metadata.session_id' },
    { payload: { client_metadata: tooManyEntries }, param: 'client_metadata' },
    { payload: { client_metadata: {}, unknown_field: 1 }, param: 'unknown_field' },
    { payload: { client_metadata: {}, store: true }, param: 'store' },
    { payload: { prompt_cache_key: null, previous_response_id: 'resp_fixture' }, param: 'previous_response_id' },
  ];
  for (const { payload, param } of cases) {
    const res = await post(base, { model: MODEL, input: 'hello', ...payload });
    assert.equal(res.status, 400, param);
    assert.equal(((await res.json()) as { error: { param: string } }).error.param, param);
  }
  assert.equal(upstreamCalls, 0);
});

test('TAN-11043 R3 工具结果来回两轮：function_call 事件 → function_call_output 回填', async (t) => {
  const seen: Array<Array<Recorded>> = [];
  const callId = 'call_loopback_1';
  const up = await loopbackUpstream(t, (body, _req, res) => {
    seen.push(body['messages'] as Array<Recorded>);
    const messages = body['messages'] as Array<Recorded>;
    const hasResult = messages.some((m) => m['role'] === 'tool' && m['tool_call_id'] === callId);
    if (hasResult) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'cmpl-2',
          created: 2,
          model: MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: '上海 26°C' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
      );
      return;
    }
    sse(res, [
      {
        id: 'cmpl-1',
        created: 1,
        model: MODEL,
        choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'get_weather', arguments: '{"city":' } }] }, finish_reason: null }],
      },
      {
        id: 'cmpl-1',
        created: 1,
        model: MODEL,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"上海"}' } }] }, finish_reason: null }],
      },
      {
        id: 'cmpl-1',
        created: 1,
        model: MODEL,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      },
    ]);
  });
  const base = await daxeHttp(t, up);
  const tool = {
    type: 'function',
    name: 'get_weather',
    description: '查天气',
    parameters: { type: 'object', properties: { city: { type: 'string' } } },
  };
  const first = await post(base, {
    model: MODEL,
    stream: true,
    store: false,
    instructions: '你是天气助手',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '上海天气' }] }],
    tools: [tool],
  });
  assert.equal(first.status, 200);
  const firstEvents = parseEvents(await first.text());
  const types = firstEvents.map((event) => event.type);
  assert.ok(types.includes('response.function_call_arguments.delta'));
  assert.ok(types.includes('response.function_call_arguments.done'));
  const added = firstEvents.find((event) => event.type === 'response.output_item.added');
  const item = added?.item as Recorded;
  assert.equal(item['type'], 'function_call');
  assert.equal(item['call_id'], callId);
  assert.equal(item['name'], 'get_weather');
  const done = firstEvents.find((event) => event.type === 'response.function_call_arguments.done');
  assert.equal(done?.['arguments'], '{"city":"上海"}');

  const second = await post(base, {
    model: MODEL,
    store: false,
    instructions: '你是天气助手',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '上海天气' }] },
      { type: 'function_call', call_id: callId, name: 'get_weather', arguments: '{"city":"上海"}' },
      { type: 'function_call_output', call_id: callId, output: '{"temp":26}' },
    ],
    tools: [tool],
  });
  assert.equal(second.status, 200);
  const secondBody = (await second.json()) as { output_text: string; output: Array<Recorded> };
  assert.equal(secondBody.output_text, '上海 26°C');
  assert.equal(secondBody.output[0]?.['type'], 'message');
  assert.equal(seen.length, 2);
  assert.equal(seen[0]?.[0]?.['role'], 'system');
  assert.ok(seen[1]?.some((m) => m['role'] === 'assistant' && Array.isArray(m['tool_calls'])));
  assert.ok(seen[1]?.some((m) => m['role'] === 'tool' && m['tool_call_id'] === callId));
});

test('TAN-11043 R4 取消：客户端断开只发 response.cancelled，不发 completed', async (t) => {
  let upstreamAborted = false;
  const events: Array<Recorded> = [];
  const up = await loopbackUpstream(t, (_body, req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(chatChunk('开始'))}\n\n`);
    const timer = setInterval(() => {
      res.write(`data: ${JSON.stringify(chatChunk('后续'))}\n\n`);
    }, 50);
    req.once('aborted', () => {
      upstreamAborted = true;
    });
    res.once('close', () => {
      if (!res.writableEnded) upstreamAborted = true;
      clearInterval(timer);
    });
  });
  const base = await daxeHttp(t, up, { onEvent: (event) => events.push(event) });
  const controller = new AbortController();
  const response = await fetch(`${base}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: true, store: false, input: '长回答' }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  await reader.read();
  controller.abort();
  const deadline = Date.now() + 3000;
  while (!events.some((event) => event['type'] === 'response.cancelled') && Date.now() < deadline) {
    await delay(25);
  }
  const types = events.map((event) => String(event['type']));
  assert.ok(types.includes('response.cancelled'), `缺少取消终态：${types.join(',')}`);
  assert.ok(!types.includes('response.completed'), `取消后不得伪造成功：${types.join(',')}`);
  const cancelled = events.find((event) => event['type'] === 'response.cancelled');
  assert.equal((cancelled?.['response'] as Recorded)['status'], 'cancelled');
  assert.equal(upstreamAborted, true, '客户端断开应传导至上游');
});

test('TAN-11043 R5 401/403/429：非流式保留状态码，流式以 failed 终态收口', async (t) => {
  const status = { value: 401 };
  const up = await loopbackUpstream(t, (_body, _req, res) => {
    res.writeHead(status.value, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `upstream ${status.value}` } }));
  });
  const base = await daxeHttp(t, up);
  for (const value of [401, 403, 429]) {
    status.value = value;
    const res = await post(base, { model: MODEL, store: false, input: 'x' });
    assert.equal(res.status, value, `${value} 应原样返回`);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, value === 429 ? 'rate_limit' : 'auth');
  }
  status.value = 429;
  const streamed = await post(base, { model: MODEL, stream: true, store: false, input: 'x' });
  assert.equal(streamed.status, 200);
  const types = parseEvents(await streamed.text()).map((event) => event.type);
  assert.ok(types.includes('response.error'));
  assert.ok(types.includes('response.failed'));
  assert.ok(!types.includes('response.completed'));
});

test('TAN-11043 R6 断流：上游无 finish_reason 即关闭，返回 incomplete 而非成功', async (t) => {
  const up = await loopbackUpstream(t, (_body, _req, res) => {
    sse(res, [chatChunk('半句')], true);
  });
  const base = await daxeHttp(t, up);
  const res = await post(base, { model: MODEL, stream: true, store: false, input: 'x' });
  assert.equal(res.status, 200);
  const events = parseEvents(await res.text());
  const terminal = events.find((event) => event.type.startsWith('response.completed') || event.type === 'response.incomplete' || event.type === 'response.failed');
  assert.equal(terminal?.type, 'response.incomplete');
  assert.deepEqual((terminal?.response as Recorded)['incomplete_details'], { reason: 'interrupted' });
  assert.ok(!events.some((event) => event.type === 'response.completed'));
});

test('TAN-11043 R7 跨团队连接 ID 拒绝：不可见 ID 不静默回落默认 provider', async (t) => {
  const up = await loopbackUpstream(t, (_body, _req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'cmpl-team',
        created: 1,
        model: MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content: '团队 A 可用' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      }),
    );
  });
  const connection: GatewayConnection = {
    id: 'conn-team-a',
    name: 'team-a',
    protocol: 'openai-compatible',
    baseUrl: up,
    deviceId: null,
    credentialRef: 'ref-1',
    modelAliases: { [MODEL]: MODEL },
    enabled: true,
  };
  const base = await daxeHttp(t, up, {
    connections: {
      list: (ownerKey) => (ownerKey === 'team:a' ? [connection] : []),
      resolve: () => TEST_KEY,
    },
    scope: (request) => {
      const team = request.headers['x-daex-team'];
      assert.equal(typeof team, 'string');
      return { teamId: team as string, ownerKey: `team:${team}`, deviceId: null };
    },
  });
  const rejected = await post(base, { model: MODEL, store: false, input: 'x' }, { 'x-daex-team': 'b', 'x-daex-connection': 'conn-team-a' });
  assert.equal(rejected.status, 403);
  assert.match(await rejected.text(), /不属于当前团队/);
  const allowed = await post(base, { model: MODEL, store: false, input: 'x' }, { 'x-daex-team': 'a', 'x-daex-connection': 'conn-team-a' });
  assert.equal(allowed.status, 200);
  assert.equal(((await allowed.json()) as { output_text: string }).output_text, '团队 A 可用');
});

test('TAN-11043 R8 WebSocket / 有状态会话显式不支持，Chat Completions 保持可用', async (t) => {
  const up = await loopbackUpstream(t, (_body, _req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'cmpl-chat',
        created: 1,
        model: MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content: 'chat ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  const base = await daxeHttp(t, up);
  const ws = await fetch(`${base}/responses`);
  assert.equal(ws.status, 405);
  assert.equal(ws.headers.get('x-daex-responses-websocket'), 'unsupported');
  const chat = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chat.status, 200);
  assert.equal(((await chat.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content, 'chat ok');
});

test('TAN-11043 R9 EasyInputMessage 可省略 type：普通/SSE/工具续轮均可用，未知类型仍拒绝', async (t) => {
  const plain = normalizeResponsesRequest({ model: 'fixture', input: [{ role: 'user', content: 'hello' }] });
  const explicit = normalizeResponsesRequest({
    model: 'fixture',
    input: [{ type: 'message', role: 'user', content: 'hello' }],
  });
  assert.deepEqual(plain.chat.messages, explicit.chat.messages);
  const badType = (input: unknown): boolean => {
    try {
      normalizeResponsesRequest({ model: 'fixture', input });
      return false;
    } catch (error) {
      return error instanceof ResponsesRequestError && error.param === 'input[0].type';
    }
  };
  assert.equal(badType([{ type: 'reasoning', summary: [] }]), true);
  assert.equal(badType([{ call_id: 'call-x' }]), true);

  const callId = 'call_easy_1';
  const seen: Array<Array<Recorded>> = [];
  const up = await loopbackUpstream(t, (body, _req, res) => {
    const messages = body['messages'] as Array<Recorded>;
    seen.push(messages);
    if (body['stream'] === true) {
      sse(res, [chatChunk('你好'), chatChunk(null, 'stop', { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 })]);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (!messages.some((m) => m['role'] === 'tool') && Array.isArray(body['tools'])) {
      res.end(
        JSON.stringify({
          id: 'cmpl-tool',
          created: 1,
          model: MODEL,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: callId, type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
        }),
      );
      return;
    }
    res.end(JSON.stringify(chatJson(messages.some((m) => m['role'] === 'tool') ? '上海 26°C' : '你好')));
  });
  const base = await daxeHttp(t, up);

  // 普通 POST：合法的 role/content（无 type）必须被接纳。
  const normal = await post(base, { model: MODEL, store: false, input: [{ role: 'user', content: 'hello' }] });
  assert.equal(normal.status, 200);
  assert.equal(((await normal.json()) as { output_text: string }).output_text, '你好');

  // SSE：content 分段 + 无 type 同样可用。
  const streamed = await post(base, {
    model: MODEL,
    stream: true,
    store: false,
    input: [{ role: 'user', content: [{ type: 'input_text', text: '你好' }] }],
  });
  assert.equal(streamed.status, 200);
  const events = parseEvents(await streamed.text());
  const completed = events.find((event) => event.type === 'response.completed');
  assert.equal(((completed?.['response'] as Recorded | undefined)?.['output_text']), '你好');

  // 工具续轮：第一轮省略 type 的用户消息触发 function_call；第二轮回填结果。
  const tool = {
    type: 'function',
    name: 'get_weather',
    description: '查天气',
    parameters: { type: 'object', properties: { city: { type: 'string' } } },
  };
  const first = await post(base, {
    model: MODEL,
    store: false,
    input: [{ role: 'user', content: '上海天气' }],
    tools: [tool],
  });
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as { output: Array<Recorded> };
  assert.equal(firstBody.output[0]?.['type'], 'function_call');
  assert.equal(firstBody.output[0]?.['call_id'], callId);
  const second = await post(base, {
    model: MODEL,
    store: false,
    input: [
      { role: 'user', content: '上海天气' },
      { type: 'function_call', call_id: callId, name: 'get_weather', arguments: '{"city":"上海"}' },
      { type: 'function_call_output', call_id: callId, output: '{"temp":26}' },
    ],
    tools: [tool],
  });
  assert.equal(second.status, 200);
  assert.equal(((await second.json()) as { output_text: string }).output_text, '上海 26°C');
  // 第二次请求重放 function_call / function_call_output，上游应看到 assistant tool_calls 与 tool 结果。
  assert.ok(seen.at(-1)?.some((m) => m['role'] === 'assistant' && Array.isArray(m['tool_calls'])));
  assert.ok(seen.at(-1)?.some((m) => m['role'] === 'tool' && m['tool_call_id'] === callId));

  const bad = await post(base, { model: MODEL, input: [{ type: 'reasoning', summary: [] }] });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { error: { param: string } }).error.param, 'input[0].type');
});

test('TAN-11043 R10 路由对齐 Chat：主备降级/预算拒绝/选定模型（本地假上游）', async (t) => {
  const seen: string[] = [];
  const up1 = await loopbackUpstream(t, (_body, _req, res) => {
    seen.push('p1');
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'p1 rate limit' } }));
  });
  const up2 = await loopbackUpstream(t, (body, _req, res) => {
    seen.push('p2');
    if (body['stream'] === true) {
      sse(res, [
        chatChunk('fallback ok'),
        chatChunk(null, 'stop', { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }),
      ]);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(chatJson('fallback ok', 'model-b')));
  });
  const providers = [
    { provider: 'p1', baseUrl: up1, model: 'model-a' },
    { provider: 'p2', baseUrl: up2, model: 'model-b' },
  ];
  const router = await routerFixture(t, {
    version: 1,
    rules: [
      {
        id: 'rule-11043',
        target: { provider: 'p1', model: 'model-a' },
        fallback: [{ provider: 'p2', model: 'model-b' }],
      },
    ],
  });
  const base = await daxeHttp(t, up2, { providers, router });

  // 非流式：逻辑模型交给 router 选主模型，429 后走 fallback。
  const normal = await post(base, { model: 'fixture-logical', store: false, input: 'x' });
  assert.equal(normal.status, 200);
  assert.equal(normal.headers.get('x-daex-provider'), 'p2');
  assert.equal(normal.headers.get('x-daex-model'), 'model-b');
  assert.equal(normal.headers.get('x-daex-fallback'), 'true');
  assert.equal(normal.headers.get('x-daex-routing-rule'), 'rule-11043');
  assert.equal(normal.headers.get('x-daex-attempts'), '2');
  assert.equal(((await normal.json()) as { output_text: string }).output_text, 'fallback ok');
  assert.ok(seen.includes('p1') && seen.includes('p2'), `实际调用：${seen.join(',')}`);

  // 流式：首块内容前失败可降级，不泄漏失败尝试的 error/failed 事件。
  seen.length = 0;
  const streamed = await post(base, {
    model: 'fixture-logical',
    stream: true,
    store: false,
    input: [{ role: 'user', content: 'x' }],
  });
  assert.equal(streamed.status, 200);
  assert.equal(streamed.headers.get('x-daex-fallback'), 'true');
  assert.equal(streamed.headers.get('x-daex-model'), 'model-b');
  const events = parseEvents(await streamed.text());
  assert.equal(events.filter((event) => event.type === 'response.created').length, 1);
  assert.ok(!events.some((event) => event.type === 'response.error' || event.type === 'response.failed'));
  assert.equal(
    ((events.find((event) => event.type === 'response.completed')?.['response'] as Recorded | undefined)?.['output_text']),
    'fallback ok',
  );
  assert.ok(seen.includes('p1') && seen.includes('p2'), `流式实际调用：${seen.join(',')}`);

  // 预算：与 Chat 相同返回 402，且完全不打上游。
  const before = seen.length;
  const budgetRouter = await routerFixture(t, {
    version: 1,
    rules: [
      {
        id: 'budget-rule',
        target: {
          provider: 'p1',
          model: 'model-a',
          price: { inputPerMTok: 1, outputPerMTok: 1 },
        },
        fallback: [],
        maxCostUsd: 0.000001,
      },
    ],
  });
  const budgetBase = await daxeHttp(t, up1, { providers, router: budgetRouter });
  const denied = await post(budgetBase, { model: 'fixture', input: 'x' });
  assert.equal(denied.status, 402);
  assert.equal(((await denied.json()) as { error: { code: string } }).error.code, 'BUDGET_EXCEEDED');
  assert.equal(seen.length, before);
});
