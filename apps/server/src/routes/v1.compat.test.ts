import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { ChatGateway } from '../modules/gateway/service.ts';
import type { ProviderSettings } from '../modules/providers/settingsStore.ts';
import { registerGatewayRoutes } from './v1.ts';

// 测试只依赖 OpenAI SDK 的公开形态；不把 SDK 类型/密钥写进仓库代码或报告。
const require = createRequire(import.meta.url);
const OpenAI = require('openai').default as new (options: {
  apiKey: string;
  baseURL: string;
  maxRetries?: number;
}) => {
  chat: {
    completions: {
      create(body: Record<string, unknown> & { stream: true }): Promise<AsyncIterable<OpenAIStreamChunk>>;
      create(body: Record<string, unknown>): Promise<OpenAICompletion>;
    };
  };
};

interface OpenAIToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: string;
  content?: string | null;
  tool_calls?: OpenAIToolCall[];
}

interface OpenAICompletion {
  choices: Array<{ message: OpenAIMessage; finish_reason: string | null }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface OpenAIStreamChunk {
  choices: Array<{
    delta: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

const TEST_KEY = 'sk-placeholder-not-a-real-key';
const MODEL = 'hy4-flash';

function settings(): ProviderSettings {
  return {
    provider: 'p1',
    baseUrl: 'https://p1.test/v1',
    model: MODEL,
    note: '',
    isDefault: true,
    status: 'ok',
    latencyMs: null,
    testedModel: MODEL,
    errorMessage: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function gatewayWith(fetchImpl: typeof fetch): ChatGateway {
  return new ChatGateway({
    settings: { list: () => [settings()], get: () => settings() },
    vault: { list: () => [{ id: 'k1', provider: 'p1' }], resolve: () => TEST_KEY },
    fetchImpl,
    sleep: async () => undefined,
    timeoutMs: 5_000,
    streamIdleMs: 5_000,
  });
}

function appWith(t: TestContext, fetchImpl: typeof fetch): FastifyInstance {
  const app = Fastify({ logger: false });
  registerGatewayRoutes(app, { gateway: () => gatewayWith(fetchImpl) });
  t.after(() => app.close());
  return app;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(lines: string[]): Response {
  return new Response(
    lines.map((line) => `data: ${line}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

async function listen(t: TestContext, app: FastifyInstance): Promise<string> {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('无法取得测试端口');
  return `http://127.0.0.1:${address.port}/v1`;
}

function client(baseURL: string) {
  return new OpenAI({ apiKey: TEST_KEY, baseURL, maxRetries: 0 });
}

const WEATHER_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: '查询天气',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
};

test('TAN-11042 OpenAI SDK 非流式两轮工具链：tool_calls → tool_call_id 回填 → 最终回答', async (t) => {
  const calls: Array<Record<string, unknown>> = [];
  const firstCall = {
    id: 'call_weather_1',
    type: 'function',
    function: { name: 'get_weather', arguments: '{"city":"上海"}' },
  };
  const app = appWith(t, (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push(body);
    const messages = body.messages as Array<Record<string, unknown>>;
    const hasToolResult = messages.some(
      (message) => message.role === 'tool' && message.tool_call_id === firstCall.id,
    );
    return jsonResponse({
      id: 'cmpl-1',
      created: 1,
      model: MODEL,
      choices: hasToolResult
        ? [{ index: 0, message: { role: 'assistant', content: '上海今天 26°C' }, finish_reason: 'stop' }]
        : [
            {
              index: 0,
              message: { role: 'assistant', content: null, tool_calls: [firstCall] },
              finish_reason: 'tool_calls',
            },
          ],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    });
  }) as unknown as typeof fetch);
  const sdk = client(await listen(t, app));

  const first = await sdk.chat.completions.create({
    model: MODEL,
    messages: [{ role: 'user', content: '上海天气？' }],
    tools: [WEATHER_TOOL],
    tool_choice: 'auto',
  });
  const toolCall = first.choices[0]?.message.tool_calls?.[0];
  assert.equal(toolCall?.id, firstCall.id, 'SDK 应解析出带 id 的 tool_call');
  assert.equal(first.choices[0]?.finish_reason, 'tool_calls');
  assert.equal(first.usage?.total_tokens, 20, 'usage 应透传给 SDK');

  const second = await sdk.chat.completions.create({
    model: MODEL,
    messages: [
      { role: 'user', content: '上海天气？' },
      first.choices[0]!.message,
      { role: 'tool', tool_call_id: toolCall!.id, content: '{"temp":26}' },
    ],
  });
  assert.equal(second.choices[0]?.message.content, '上海今天 26°C');
  const upstreamSecond = calls[1]!.messages as Array<Record<string, unknown>>;
  assert.equal(upstreamSecond[2]?.tool_call_id, firstCall.id, 'tool_call_id 必须回传上游');
  assert.equal(upstreamSecond[2]?.name, 'get_weather', 'tool_call_id 应回填函数名供非 OpenAI 家族使用');
});

test('TAN-11042 OpenAI SDK 流式两轮工具链：并行 tool_calls 聚合 + usage', async (t) => {
  const calls: Array<Record<string, unknown>> = [];
  const streamFrames = [
    JSON.stringify({
      id: 'cmpl-s1',
      created: 1,
      model: MODEL,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '' } },
              { index: 1, id: 'call_b', type: 'function', function: { name: 'get_time', arguments: '' } },
            ],
          },
          finish_reason: null,
        },
      ],
    }),
    JSON.stringify({
      id: 'cmpl-s1',
      created: 1,
      model: MODEL,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: '{"city":"' } },
              { index: 1, function: { arguments: '{}' } },
            ],
          },
          finish_reason: null,
        },
      ],
    }),
    JSON.stringify({
      id: 'cmpl-s1',
      created: 1,
      model: MODEL,
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '上海"}' } }] },
          finish_reason: 'stop',
        },
      ],
    }),
    JSON.stringify({
      id: 'cmpl-s1',
      created: 1,
      model: MODEL,
      choices: [],
      usage: { prompt_tokens: 9, completion_tokens: 6, total_tokens: 15 },
    }),
    '[DONE]',
  ];
  const app = appWith(t, (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push(body);
    if (body.stream === true) return sseResponse(streamFrames);
    const messages = body.messages as Array<Record<string, unknown>>;
    const toolIds = messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.tool_call_id)
      .join(',');
    return jsonResponse({
      id: 'cmpl-s2',
      created: 2,
      model: MODEL,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: `工具完成：${toolIds}` },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    });
  }) as unknown as typeof fetch);
  const sdk = client(await listen(t, app));

  const stream = await sdk.chat.completions.create({
    model: MODEL,
    messages: [{ role: 'user', content: '天气和时间' }],
    tools: [WEATHER_TOOL, { type: 'function', function: { name: 'get_time', parameters: { type: 'object' } } }],
    stream: true,
  });
  const accumulated = new Map<number, { id?: string; name?: string; arguments: string }>();
  let usage: OpenAIStreamChunk['usage'] | undefined;
  let finishReason: string | null = null;
  for await (const chunk of stream) {
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    for (const delta of choice.delta.tool_calls ?? []) {
      const index = delta.index ?? 0;
      const current = accumulated.get(index) ?? { arguments: '' };
      if (delta.id) current.id = delta.id;
      if (delta.function?.name) current.name = delta.function.name;
      if (delta.function?.arguments) current.arguments += delta.function.arguments;
      accumulated.set(index, current);
    }
  }

  assert.equal(accumulated.size, 2, '并行工具调用必须按 index 分成两路');
  assert.equal(accumulated.get(0)?.id, 'call_a');
  assert.equal(accumulated.get(0)?.name, 'get_weather');
  assert.equal(accumulated.get(0)?.arguments, '{"city":"上海"}');
  assert.equal(accumulated.get(1)?.id, 'call_b', '后续分片应回填首片的 tool_call_id');
  assert.equal(accumulated.get(1)?.arguments, '{}');
  assert.equal(finishReason, 'tool_calls', '上游 stop + tool_calls 应归一为 tool_calls');
  assert.equal(usage?.total_tokens, 15, '流式 usage 应透传给 SDK');

  const assistantToolCalls = [...accumulated.entries()].map(([index, call]) => ({
    id: call.id!,
    type: 'function',
    function: { name: call.name!, arguments: call.arguments },
    // 用 index 保序，便于断言。
    index,
  }));
  const second = await sdk.chat.completions.create({
    model: MODEL,
    messages: [
      { role: 'user', content: '天气和时间' },
      { role: 'assistant', content: null, tool_calls: assistantToolCalls },
      { role: 'tool', tool_call_id: 'call_a', content: '{"temp":26}' },
      { role: 'tool', tool_call_id: 'call_b', content: '{"time":"12:00"}' },
    ],
  });
  assert.equal(second.choices[0]?.message.content, '工具完成：call_a,call_b');
});

test('TAN-11042 Unicode 跨 chunk 切包：不丢字、不乱码', async () => {
  const text = '你好🌍';
  const line = `data: ${JSON.stringify({
    id: 'cmpl-u1',
    created: 1,
    model: MODEL,
    choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
  })}`; // 故意不带换行，覆盖 decoder.flush 与尾行解析
  const bytes = new TextEncoder().encode(line);
  const marker = new TextEncoder().encode('你');
  const cut = bytes.findIndex(
    (byte, index) => byte === marker[0] && bytes[index + 1] === marker[1] && bytes[index + 2] === marker[2],
  );
  assert.ok(cut >= 0, '测试数据应包含多字节字符');
  const splitAt = cut + 1; // 从「你」的 UTF-8 中间切开
  const gateway = gatewayWith((async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, splitAt));
          controller.enqueue(bytes.slice(splitAt));
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )) as unknown as typeof fetch);

  const chunks: string[] = [];
  await gateway.stream({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, (chunk) => {
    const content = chunk.choices[0]?.delta.content;
    if (content) chunks.push(content);
  });
  assert.equal(chunks.join(''), text);
});

test('TAN-11042 客户端断开：上游 signal 被取消，服务仍可用', async (t) => {
  let upstreamSignal: AbortSignal | undefined;
  const app = appWith(t, (async (_url: string, init: RequestInit) => {
    upstreamSignal = init.signal ?? undefined;
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"index":0,"delta":{"content":"a"},"finish_reason":null}]}\n\n'),
          );
        },
        cancel() {
          // 上游被取消
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  }) as unknown as typeof fetch);
  const baseURL = await listen(t, app);
  const controller = new AbortController();
  const response = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  await reader.read();
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(upstreamSignal?.aborted, true, '客户端断开必须传到上游');
  const models = await fetch(`${baseURL}/models`);
  assert.equal(models.status, 200, '断开不应影响服务继续响应');
});

test('TAN-11042 429：非流式返回 OpenAI 错误结构，流式写错误帧', async (t) => {
  const rateLimited = () => jsonResponse({ error: { message: 'rate limited' } }, 429);
  const app = appWith(t, rateLimited as unknown as typeof fetch);

  const normal = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(normal.statusCode, 429, normal.body);
  const body = normal.json() as { error: { code: string; type: string; param: string | null; message: string } };
  assert.equal(body.error.code, 'rate_limit');
  assert.equal(body.error.type, 'rate_limit_error');
  assert.equal(body.error.param, null);

  const streamed = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true },
  });
  assert.equal(streamed.statusCode, 200, streamed.body);
  assert.match(streamed.body, /"code":"rate_limit"/);
  assert.doesNotMatch(streamed.body, /\[DONE\]/);
});

test('TAN-11042 历史请求与不支持参数：旧字段不转发，分段 content 归一，图片分段明确拒绝', async (t) => {
  const upstreamBodies: Array<Record<string, unknown>> = [];
  const app = appWith(t, (async (_url: string, init: RequestInit) => {
    upstreamBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return jsonResponse({
      id: 'cmpl-h1',
      created: 1,
      model: MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
  }) as unknown as typeof fetch);

  const legacy = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: {
      model: MODEL,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '你' },
            { type: 'text', text: '好' },
          ],
        },
      ],
      functions: [{ name: 'legacy' }],
      function_call: 'auto',
      user: 'legacy-user',
      n: 1,
      stream_options: { include_usage: false },
    },
  });
  assert.equal(legacy.statusCode, 200, legacy.body);
  const upstream = upstreamBodies[0]!;
  assert.equal((upstream.messages as Array<{ content: string }>)[0]?.content, '你好');
  for (const unused of ['functions', 'function_call', 'user', 'n', 'stream_options']) {
    assert.equal(upstream[unused], undefined, `${unused} 不应透传上游`);
  }

  const unsupported = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: {
      model: MODEL,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'about:blank' } }] }],
    },
  });
  assert.equal(unsupported.statusCode, 400, unsupported.body);
  const error = (unsupported.json() as { error: { code: string; type: string; param: string } }).error;
  assert.equal(error.code, 'VALIDATION_ERROR');
  assert.equal(error.type, 'invalid_request_error');
  assert.equal(error.param, 'messages[0].content[0]');

  const models = await app.inject({ method: 'GET', url: '/v1/models' });
  assert.equal(models.statusCode, 200, models.body);
});
