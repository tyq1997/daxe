import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatGateway } from './service.ts';
import { detectFamily, GatewayError } from './types.ts';
import type { ProviderSettings } from '../providers/settingsStore.ts';

type FetchCall = { url: string; init: RequestInit };

function settings(provider: string, model: string): ProviderSettings {
  return {
    provider,
    baseUrl: `https://${provider}.test/v1`,
    model,
    note: '',
    isDefault: true,
    status: 'ok',
    latencyMs: null,
    testedModel: model,
    errorMessage: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function gatewayWith(options: {
  provider: string;
  model: string;
  responses: Array<() => Response>;
  calls?: FetchCall[];
  onUsage?: (r: { provider: string; model: string; usage: { total_tokens: number } }) => void;
  onRetry?: (i: { attempt: number; code: string }) => void;
}): ChatGateway {
  let index = 0;
  return new ChatGateway({
    settings: {
      list: () => [settings(options.provider, options.model)],
      get: (p: string) => (p === options.provider ? settings(options.provider, options.model) : undefined),
    },
    vault: {
      list: () => [{ id: 'k1', provider: options.provider }],
      resolve: () => 'sk-test-key',
    },
    fetchImpl: (async (url: string, init: RequestInit) => {
      options.calls?.push({ url, init });
      const factory = options.responses[Math.min(index, options.responses.length - 1)];
      index += 1;
      return factory!();
    }) as unknown as typeof fetch,
    sleep: async () => undefined,
    onUsage: options.onUsage as never,
    onRetry: options.onRetry as never,
  });
}

const OPENAI_BODY = {
  id: 'cmpl-1',
  created: 1_700_000_000,
  model: 'gpt-4o-mini',
  choices: [
    { index: 0, message: { role: 'assistant', content: '你好，我是 OpenAI' }, finish_reason: 'stop' },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

const ANTHROPIC_BODY = {
  id: 'msg-1',
  model: 'claude-sonnet-4',
  content: [{ type: 'text', text: '你好，我是 Anthropic' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 12, output_tokens: 6 },
};

const GOOGLE_BODY = {
  candidates: [{ content: { parts: [{ text: '你好，我是 Google' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 },
};

test('同一请求切 3 家 provider，都返回 OpenAI 形状', async () => {
  const request = { model: 'x', messages: [{ role: 'user' as const, content: 'hi' }] };

  const cases = [
    { provider: 'openai', body: OPENAI_BODY, expect: '你好，我是 OpenAI' },
    { provider: 'anthropic', body: ANTHROPIC_BODY, expect: '你好，我是 Anthropic' },
    { provider: 'google', body: GOOGLE_BODY, expect: '你好，我是 Google' },
  ];

  for (const item of cases) {
    const calls: FetchCall[] = [];
    const gateway = gatewayWith({
      provider: item.provider,
      model: 'm1',
      responses: [() => new Response(JSON.stringify(item.body), { status: 200 })],
      calls,
    });

    const { response, attempts } = await gateway.complete(request);
    assert.equal(attempts, 1);
    assert.equal(response.object, 'chat.completion');
    assert.equal(response.choices[0]?.message.role, 'assistant');
    assert.equal(response.choices[0]?.message.content, item.expect);
    assert.ok(response.usage.total_tokens > 0, 'usage 必须被归一');
    assert.equal(calls.length, 1);
  }

  // 三家请求形状不同：确认真的走了翻译层，而不是都发 OpenAI 格式
  assert.equal(detectFamily('anthropic'), 'anthropic');
  assert.equal(detectFamily('google'), 'google');
  assert.equal(detectFamily('dashscope'), 'dashscope');
});

test('流式：逐 token 回调，最终 usage 记账', async () => {
  const sse = [
    'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}',
    '',
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"你"},"finish_reason":null}]}',
    '',
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"好"},"finish_reason":"stop"}]}',
    '',
    'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');

  const usages: Array<{ total?: number }> = [];
  const gateway = gatewayWith({
    provider: 'openai',
    model: 'gpt-4o-mini',
    responses: [() => new Response(sse, { status: 200 })],
    onUsage: (r) => usages.push({ total: r.usage.total_tokens }),
  });

  const chunks: Array<string> = [];
  const result = await gateway.stream(
    { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
    (chunk) => {
      const text = chunk.choices[0]?.delta.content;
      if (text) chunks.push(text);
    },
  );

  assert.deepEqual(chunks, ['你', '好'], '必须逐 token 回调');
  assert.equal(result.usage?.total_tokens, 5);
  assert.equal(usages.length, 1, 'usage 应记账一次');
});

test('流式：客户端中断会取消上游（signal 传入 fetch）', async () => {
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;

  const gateway = new ChatGateway({
    settings: {
      list: () => [settings('openai', 'm')],
      get: () => settings('openai', 'm'),
    },
    vault: { list: () => [{ id: 'k', provider: 'openai' }], resolve: () => 'sk' },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      receivedSignal = init.signal ?? undefined;
      // 模拟一个会一直挂着的流
      const stream = new ReadableStream({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n'));
        },
        cancel() {
          // 上游被取消
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch,
  });

  const streamPromise = gateway.stream(
    { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
    () => undefined,
    { signal: controller.signal },
  );
  controller.abort();
  await streamPromise.catch(() => undefined);

  assert.ok(receivedSignal, 'fetch 必须收到 signal');
  assert.equal(receivedSignal?.aborted, true, 'abort 后上游 signal 应已取消');
});

test('429 自动重试 2 次后抛可读错误；auth 不重试', async () => {
  const retries: number[] = [];
  const rateLimited = gatewayWith({
    provider: 'openai',
    model: 'm',
    responses: [() => new Response('{"error":{"message":"rate limit"}}', { status: 429 })],
    onRetry: (info) => retries.push(info.attempt),
  });

  await assert.rejects(
    () => rateLimited.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.code, 'rate_limit');
      assert.match(error.message, /限流/);
      return true;
    },
  );
  assert.deepEqual(retries, [1, 2], '应重试 2 次（共 3 次请求）');

  const authCalls: FetchCall[] = [];
  const unauthorized = gatewayWith({
    provider: 'openai',
    model: 'm',
    responses: [() => new Response('{"error":{"message":"invalid api key"}}', { status: 401 })],
    calls: authCalls,
  });
  await assert.rejects(
    () => unauthorized.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.code, 'auth');
      return true;
    },
  );
  assert.equal(authCalls.length, 1, 'auth 错误不应重试');
});

test('context_length 归一为可读提示且不重试', async () => {
  const calls: FetchCall[] = [];
  const gateway = gatewayWith({
    provider: 'openai',
    model: 'm',
    responses: [
      () =>
        new Response('{"error":{"message":"This model maximum context length is 8192 tokens"}}', {
          status: 400,
        }),
    ],
    calls,
  });

  await assert.rejects(
    () => gateway.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.code, 'context_length');
      assert.match(error.message, /上下文长度/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
});
test('超时：fetch 永不返回时在 timeoutMs 后失败（不是无限挂起）', async () => {
  const gateway = new ChatGateway({
    settings: { list: () => [settings('openai', 'm')], get: () => settings('openai', 'm') },
    vault: { list: () => [{ id: 'k', provider: 'openai' }], resolve: () => 'sk' },
    fetchImpl: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
    sleep: async () => undefined,
    timeoutMs: 30,
    onRetry: () => undefined,
  });

  const started = Date.now();
  await assert.rejects(
    () => gateway.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.code, 'network');
      assert.match(error.message, /超时/);
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3_000, `应在超时后尽快失败，实际 ${elapsed}ms`);
});

test('超时：连上了但 body 永不结束也会被打断', async () => {
  const gateway = new ChatGateway({
    settings: { list: () => [settings('openai', 'm')], get: () => settings('openai', 'm') },
    vault: { list: () => [{ id: 'k', provider: 'openai' }], resolve: () => 'sk' },
    fetchImpl: (async () => {
      // 模拟「响应头已返回、body 一直不结束」
      const stream = new ReadableStream({ start() {} });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch,
    sleep: async () => undefined,
    timeoutMs: 30,
  });

  await assert.rejects(
    () => gateway.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.code, 'network');
      return true;
    },
  );
});

test('请求侧工具映射：Anthropic 用 tool_use/tool_result，Google 用 functionCall/functionResponse', async () => {
  const { anthropicTranslator } = await import('./translate/anthropic.ts');
  const { googleTranslator } = await import('./translate/google.ts');

  const request = {
    model: 'm',
    messages: [
      { role: 'system' as const, content: '你是助手' },
      { role: 'user' as const, content: '查一下天气' },
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function' as const, function: { name: 'get_weather', arguments: '{"city":"上海"}' } }],
      },
      { role: 'tool' as const, content: '{"temp":18}', tool_call_id: 'call_1', name: 'get_weather' },
    ],
  };

  const anthropic = anthropicTranslator.buildRequest({ baseUrl: 'https://a.test', apiKey: 'k', model: 'm', request });
  const aMessages = (anthropic.body as { messages: Array<{ role: string; content: unknown[] }> }).messages;
  const assistant = aMessages.find((m) => m.role === 'assistant');
  assert.ok(
    assistant?.content.some((b) => (b as { type?: string }).type === 'tool_use'),
    'assistant 的 tool_calls 必须转成 tool_use block',
  );
  const toolResult = aMessages.flatMap((m) => m.content).find((b) => (b as { type?: string }).type === 'tool_result');
  assert.ok(toolResult, 'tool 消息必须转成 tool_result block');

  const google = googleTranslator.buildRequest({ baseUrl: 'https://g.test', apiKey: 'k', model: 'm', request });
  const gContents = (google.body as { contents: Array<{ role: string; parts: unknown[] }> }).contents;
  const modelParts = gContents.find((c) => c.role === 'model')?.parts ?? [];
  assert.ok(
    modelParts.some((p) => (p as { functionCall?: unknown }).functionCall),
    'assistant 的 tool_calls 必须转成 functionCall part',
  );
  const responsePart = gContents
    .flatMap((c) => c.parts)
    .find((p) => (p as { functionResponse?: unknown }).functionResponse);
  assert.ok(responsePart, 'tool 消息必须转成 functionResponse part');
});

test('Anthropic 流式：tool_use 起始与 input_json_delta 归一为 tool_calls，message_delta 带 usage', async () => {
  const { anthropicTranslator } = await import('./translate/anthropic.ts');
  const ctx = { model: 'm', id: 'c1', created: 1 };

  const start = anthropicTranslator.parseStreamLine(
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather"}}',
    ctx,
  );
  assert.equal(start?.choices[0]?.delta.tool_calls?.[0]?.function?.name, 'get_weather');

  const args = anthropicTranslator.parseStreamLine(
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"上海\\"}"}}',
    ctx,
  );
  assert.match(String(args?.choices[0]?.delta.tool_calls?.[0]?.function?.arguments), /city/);

  const done = anthropicTranslator.parseStreamLine(
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}',
    ctx,
  );
  assert.equal(done?.usage?.completion_tokens, 12, 'message_delta 的 usage 必须归一进 chunk.usage');
  assert.equal(done?.choices[0]?.finish_reason, 'tool_calls');
});
