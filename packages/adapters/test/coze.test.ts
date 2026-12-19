import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COZE_DONE_FRAME,
  createCozeAdapter,
  isCozeDoneFrame,
  mapCozeError,
  parseSseStream,
  type CozeSseEvent,
} from '../src/coze.ts';
import type { CozeError } from '../src/coze.ts';
import type { RunEventInput } from '@daex/protocol';

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function sseFrame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<CozeSseEvent[]> {
  const events: CozeSseEvent[] = [];
  for await (const event of parseSseStream(stream)) events.push(event);
  return events;
}

function inputOf(prompt: string): {
  events: RunEventInput[];
  input: {
    runId: string;
    prompt: string;
    signal: AbortSignal;
    emit: (event: RunEventInput) => void;
    heartbeat: () => void;
  };
} {
  const events: RunEventInput[] = [];
  const controller = new AbortController();
  return {
    events,
    input: {
      runId: 'run-1',
      prompt,
      signal: controller.signal,
      emit: (event) => events.push(event),
      heartbeat: () => undefined,
    },
  };
}

test('无 token 时 probe 返回 unauthenticated，且不发请求', async () => {
  let calls = 0;
  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: '',
    fetchImpl: (async () => {
      calls += 1;
      return new Response('{}');
    }) as unknown as typeof fetch,
  });

  const result = await adapter.probe();
  assert.equal(result.status, 'unauthenticated');
  assert.equal(calls, 0);
  assert.equal(await adapter.detect(), false);
});

test('probe 401 → unauthenticated，500 → misconfigured，网络错误 → unreachable', async () => {
  const withStatus = (status: number) =>
    createCozeAdapter({
      botId: 'bot-1',
      userId: 'u1',
      token: 'tok',
      fetchImpl: (async () => new Response('nope', { status })) as unknown as typeof fetch,
    });

  assert.equal((await withStatus(401).probe()).status, 'unauthenticated');
  assert.equal((await withStatus(500).probe()).status, 'misconfigured');

  const broken = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    fetchImpl: (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch,
  });
  assert.equal((await (await broken).probe()).status, 'unreachable');
});

test('HTTP 状态映射为统一错误码', () => {
  assert.equal(mapCozeError(401).code, 'unauthenticated');
  assert.equal(mapCozeError(403).code, 'forbidden');
  assert.equal(mapCozeError(404).code, 'not_found');
  assert.equal(mapCozeError(429).code, 'rate_limited');
  assert.equal(mapCozeError(422).code, 'invalid_request');
  assert.equal(mapCozeError(503).code, 'upstream_error');
  assert.equal(mapCozeError(429).retryable, true);
  assert.equal(mapCozeError(401).retryable, false);
});

test('SSE 解析：多帧、分块截断、多行 data、注释行', async () => {
  const frames = [
    `: keep-alive\n\nevent: conversation.message.delta\ndata: {"content":"你"}\n\n`,
    `event: conversation.message.delta\ndata: {"content":"好"}\n\nevent: conversation.chat.completed\ndata: {"conversation_id":"c-1","usage":{"input_count":3,"output_count":2}}`,
  ];
  const events = await collect(streamOf(frames[0]!.slice(0, 20), frames[0]!.slice(20), frames[1]!));
  assert.deepEqual(
    events.map((event) => event.event),
    ['conversation.message.delta', 'conversation.message.delta', 'conversation.chat.completed'],
  );
  assert.equal(events[0]?.data, '{"content":"你"}');

  const multiLine = await collect(streamOf('event: x\ndata: a\ndata: b\n\n'));
  assert.equal(multiLine[0]?.data, 'a\nb');
  assert.equal(isCozeDoneFrame({ event: 'message', data: COZE_DONE_FRAME }), true);
  assert.equal(isCozeDoneFrame({ event: 'message', data: 'x' }), false);
});

test('mock SSE：delta 顺序、usage、conversation_id 复用与 done', async () => {
  const seenUrls: string[] = [];
  const sse =
    sseFrame('conversation.chat.created', { conversation_id: 'conv-1' }) +
    sseFrame('conversation.message.delta', { content: '你好' }) +
    sseFrame('conversation.message.delta', { content: '，我是 Coze' }) +
    sseFrame('conversation.chat.completed', {
      conversation_id: 'conv-1',
      usage: { input_count: 11, output_count: 7 },
    });

  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    fetchImpl: (async (url: string) => {
      seenUrls.push(String(url));
      return new Response(streamOf(sse), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch,
  });

  const first = inputOf('hi');
  const result = await adapter.start(first.input);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    first.events.map((event) => event.type),
    ['status', 'text', 'text', 'usage', 'done'],
  );
  const texts = first.events.filter((event) => event.type === 'text').map((event) => event.payload);
  assert.deepEqual(texts, [{ text: '你好' }, { text: '，我是 Coze' }]);
  const usage = first.events.find((event) => event.type === 'usage')?.payload as {
    inputTokens: number;
    outputTokens: number;
  };
  assert.equal(usage.inputTokens, 11);
  assert.equal(usage.outputTokens, 7);
  assert.equal(adapter.conversationId(), 'conv-1');

  // 第二轮必须带 conversation_id。
  await adapter.start(inputOf('again').input);
  assert.equal(seenUrls.length, 2);
  assert.match(seenUrls[1]!, /conversation_id=conv-1/);
});

test('chat.failed 事件 → error + done(failed)', async () => {
  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    fetchImpl: (async () =>
      new Response(
        streamOf(
          sseFrame('conversation.chat.failed', { last_error: { code: 4000, msg: 'bot 不存在' } }),
        ),
        { status: 200 },
      )) as unknown as typeof fetch,
  });

  const { events, input } = inputOf('hi');
  const result = await adapter.start(input);
  assert.equal(result.exitCode, 1);
  const error = events.find((event) => event.type === 'error')?.payload as {
    code: string;
    message: string;
    retryable: boolean;
  };
  assert.equal(error.code, 'upstream_error');
  assert.equal(error.message, 'bot 不存在');
  assert.equal(error.retryable, true);
  assert.equal(events.at(-1)?.type, 'done');
  assert.deepEqual(events.at(-1)?.payload, { status: 'failed', exitCode: 1 });
});

test('HTTP 401 → unauthenticated error 事件并结束', async () => {
  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    fetchImpl: (async () =>
      new Response('unauthorized', { status: 401 })) as unknown as typeof fetch,
  });
  const { events, input } = inputOf('hi');
  const result = await adapter.start(input);
  assert.equal(result.exitCode, 1);
  const error = events.find((event) => event.type === 'error')?.payload as { code: string };
  assert.equal(error.code, 'unauthenticated');
});

test('cancel 会中断流并产出 canceled', async () => {
  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    fetchImpl: (async (_url: string, init: { signal: AbortSignal }) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(sseFrame('conversation.message.delta', { content: 'x' })),
          );
          init.signal.addEventListener('abort', () => controller.error(new Error('canceled')), {
            once: true,
          });
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch,
  });

  const { events, input } = inputOf('hi');
  const running = adapter.start(input);
  setImmediate(() => void adapter.cancel('run-1'));
  const result = await running;
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, 'canceled');
  assert.equal(events.at(-1)?.type, 'done');
  assert.deepEqual(events.at(-1)?.payload, { status: 'canceled', exitCode: null });
});

test('无 token 调 start 直接抛 unauthenticated；resume 不支持', async () => {
  const adapter = createCozeAdapter({ botId: 'bot-1', userId: 'u1', token: '' });
  await assert.rejects(
    () => adapter.start(inputOf('hi').input),
    (error: CozeError) => {
      assert.equal(error.code, 'unauthenticated');
      return true;
    },
  );
  await assert.rejects(() => adapter.resume('run-1', 0, inputOf('hi').input), /不支持断点续传/);
});

test('能力降级：纯对话（toolCalls=false，degradation=chat_only）', () => {
  const adapter = createCozeAdapter({ botId: 'bot-1', userId: 'u1', token: 'tok' });
  assert.deepEqual(adapter.capabilities(), { streaming: true, toolCalls: false, resumable: false });
  assert.equal(adapter.degradation, 'chat_only');
  assert.equal(adapter.id, 'coze');
});

// —— TAN-11033：非流式异步执行 / 端插件工具调用 / 真实 Bot 探针 ——

interface Recorded {
  url: string;
  method: string;
  body: unknown;
}

function jsonBody(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function routerFetch(routes: Array<{ match: RegExp; handler: (recorded: Recorded) => Response }>) {
  const calls: Recorded[] = [];
  const impl = (async (url: string, init?: { method?: string; body?: string }) => {
    const recorded: Recorded = {
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(recorded);
    const route = routes.find((item) => item.match.test(recorded.url));
    if (!route) throw new Error(`unexpected url: ${recorded.url}`);
    return route.handler(recorded);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test('async 模式：非流式发起 + retrieve 轮询 + message/list 还原文本/工具/usage', async () => {
  let polls = 0;
  const { impl, calls } = routerFetch([
    {
      match: /\/v3\/chat$/,
      handler: () =>
        jsonBody({
          code: 0,
          msg: '',
          data: { id: 'chat-1', conversation_id: 'conv-1', status: 'in_progress', bot_id: 'bot-1' },
        }),
    },
    {
      match: /\/v3\/chat\/retrieve/,
      handler: () => {
        polls += 1;
        return jsonBody({
          code: 0,
          data: {
            id: 'chat-1',
            conversation_id: 'conv-1',
            status: polls < 2 ? 'in_progress' : 'completed',
            usage: { token_count: 30, input_count: 20, output_count: 10 },
          },
        });
      },
    },
    {
      match: /\/v3\/chat\/message\/list/,
      handler: () =>
        jsonBody({
          code: 0,
          data: [
            { type: 'function_call', content: '{"name":"search_docs","arguments":{"q":"coze"}}' },
            { type: 'tool_response', content: '{"hits":2}' },
            { type: 'verbose', content: '{"msg_type":"generate_answer_finish"}' },
            { type: 'answer', content: '共 2 条结果。' },
          ],
        }),
    },
  ]);

  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    mode: 'async',
    pollIntervalMs: 500,
    fetchImpl: impl,
  });

  const { events, input } = inputOf('查一下 coze 文档');
  const result = await adapter.start(input);

  assert.equal(result.exitCode, 0);
  assert.equal(adapter.chatId(), 'chat-1');
  assert.equal(adapter.conversationId(), 'conv-1');
  // 创建请求必须是 stream=false 且保存历史，否则拿不到 status 与工具回传。
  const created = calls.find((call) => /\/v3\/chat$/.test(call.url));
  assert.deepEqual(
    {
      stream: (created?.body as { stream: boolean }).stream,
      auto: (created?.body as { auto_save_history: boolean }).auto_save_history,
    },
    { stream: false, auto: true },
  );
  assert.equal(polls, 2);
  assert.deepEqual(
    events.map((event) => event.type),
    ['status', 'status', 'tool_call', 'tool_result', 'text', 'usage', 'done'],
  );
  const toolCall = events.find((event) => event.type === 'tool_call')?.payload as { name: string };
  assert.equal(toolCall.name, 'search_docs');
  assert.equal(events.at(-1)?.type, 'done');
  assert.deepEqual(events.at(-1)?.payload, { status: 'succeeded', exitCode: 0 });
});

test('async 模式 requires_action：上报 tool_call 并挂起（不写 done，不代执行）', async () => {
  const { impl } = routerFetch([
    {
      match: /\/v3\/chat$/,
      handler: () =>
        jsonBody({
          code: 0,
          data: { id: 'chat-2', conversation_id: 'conv-2', status: 'in_progress' },
        }),
    },
    {
      match: /\/v3\/chat\/retrieve/,
      handler: () =>
        jsonBody({
          code: 0,
          data: {
            id: 'chat-2',
            conversation_id: 'conv-2',
            status: 'requires_action',
            required_action: {
              type: 'submit_tool_outputs',
              submit_tool_outputs: {
                tool_calls: [
                  {
                    id: 'call-1',
                    type: 'function',
                    function: { name: 'toggle_light', arguments: '{"on":true}' },
                  },
                ],
              },
            },
          },
        }),
    },
  ]);

  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    mode: 'async',
    pollIntervalMs: 500,
    fetchImpl: impl,
  });
  const { events, input } = inputOf('开灯');
  const result = await adapter.start(input);

  assert.equal(result.exitCode, null);
  assert.equal(result.signal, 'requires_action');
  assert.deepEqual(adapter.pendingToolCalls(), [
    { id: 'call-1', type: 'function', name: 'toggle_light', arguments: '{"on":true}' },
  ]);
  assert.equal(events.filter((event) => event.type === 'tool_call').length, 1);
  const tool = events.find((event) => event.type === 'tool_call')?.payload as {
    callId: string;
    name: string;
  };
  assert.deepEqual(tool, { callId: 'call-1', name: 'toggle_light', arguments: '{"on":true}' });
  // 挂起语义：不补 done，避免把「等待外部执行」伪装成成功或失败。
  assert.equal(
    events.some((event) => event.type === 'done'),
    false,
  );
  const status = events.at(-1)?.payload as { status: string; detail: string };
  assert.equal(status.status, 'running');
  assert.match(status.detail, /requires_action.*toggle_light/);
});

test('submitToolOutputs：真实调用 /v3/chat/submit_tool_outputs 并带上 tool_call_id', async () => {
  const { impl, calls } = routerFetch([
    {
      match: /\/v3\/chat$/,
      handler: () =>
        jsonBody({
          code: 0,
          data: { id: 'chat-3', conversation_id: 'conv-3', status: 'in_progress' },
        }),
    },
    {
      match: /\/v3\/chat\/retrieve/,
      handler: () =>
        jsonBody({
          code: 0,
          data: {
            id: 'chat-3',
            conversation_id: 'conv-3',
            status: 'requires_action',
            required_action: {
              submit_tool_outputs: { tool_calls: [{ id: 'call-9', function: { name: 'f' } }] },
            },
          },
        }),
    },
    {
      match: /\/v3\/chat\/submit_tool_outputs/,
      handler: () =>
        jsonBody({
          code: 0,
          data: { id: 'chat-3', conversation_id: 'conv-3', status: 'in_progress' },
        }),
    },
  ]);

  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    mode: 'async',
    pollIntervalMs: 500,
    fetchImpl: impl,
  });
  await adapter.start(inputOf('开灯').input);

  const detail = await adapter.submitToolOutputs([{ toolCallId: 'call-9', output: 'ok' }]);
  assert.equal(detail.status, 'in_progress');
  assert.deepEqual(adapter.pendingToolCalls(), []);
  const submitted = calls.find((call) => /submit_tool_outputs/.test(call.url));
  assert.match(submitted?.url ?? '', /chat_id=chat-3/);
  assert.deepEqual((submitted?.body as { tool_outputs: unknown }).tool_outputs, [
    { tool_call_id: 'call-9', output: 'ok' },
  ]);

  await assert.rejects(
    () =>
      createCozeAdapter({ botId: 'b', userId: 'u', token: 't' }).submitToolOutputs([
        { toolCallId: 'x', output: 'y' },
      ]),
    /没有进行中的对话/,
  );
});

test('HTTP 200 + body code 4101 视为未授权（扣子错误不一定走 HTTP 状态码）', async () => {
  const { impl } = routerFetch([
    {
      match: /\/v3\/chat$/,
      handler: () => jsonBody({ code: 4101, msg: 'The token you entered is incorrect.' }),
    },
  ]);
  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'bad',
    mode: 'async',
    fetchImpl: impl,
  });
  const { events, input } = inputOf('hi');
  const result = await adapter.start(input);
  assert.equal(result.exitCode, 1);
  const error = events.find((event) => event.type === 'error')?.payload as {
    code: string;
    bodyCode: number;
    message: string;
  };
  assert.equal(error.code, 'unauthenticated');
  assert.equal(error.bodyCode, 4101);
  assert.match(error.message, /token/i);
});

test('verify：读取已发布 Bot 配置，统计插件工具数与工作流（远程工具证据）', async () => {
  const { impl, calls } = routerFetch([
    {
      match: /\/v1\/bot\/get_online_info/,
      handler: () =>
        jsonBody({
          code: 0,
          data: {
            bot_id: 'bot-1',
            name: '协作助手',
            version: '171638852****',
            bot_mode: 0,
            plugin_info_list: [
              {
                plugin_id: 'p1',
                name: '新闻',
                api_info_list: [{ name: 'getNews' }, { name: 'getHot' }],
              },
            ],
            workflow_info_list: [{ id: 'w1', name: '每周汇总' }],
          },
          detail: { logid: 'log-1' },
        }),
    },
  ]);
  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    fetchImpl: impl,
  });
  const result = await adapter.verify();

  assert.equal(result.status, 'ok');
  assert.equal(calls[0]?.url.includes('bot_id=bot-1'), true);
  assert.equal(result.bot?.name, '协作助手');
  assert.equal(result.bot?.plugins.length, 1);
  assert.equal(result.bot?.workflows.length, 1);
  assert.equal(result.toolCount, 2);
  assert.equal(result.logId, 'log-1');
  assert.match(result.detail, /插件 1 个（工具 2 个）/);
});

test('verify：无 token 不发请求；body 4101 映射为 unauthenticated', async () => {
  let calls = 0;
  const noToken = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: '',
    fetchImpl: (async () => {
      calls += 1;
      return jsonBody({ code: 0 });
    }) as unknown as typeof fetch,
  });
  assert.equal((await noToken.verify()).status, 'unauthenticated');
  assert.equal(calls, 0);

  const { impl } = routerFetch([
    { match: /get_online_info/, handler: () => jsonBody({ code: 4101, msg: 'token incorrect' }) },
  ]);
  const bad = createCozeAdapter({ botId: 'bot-1', userId: 'u1', token: 'bad', fetchImpl: impl });
  const result = await bad.verify();
  assert.equal(result.status, 'unauthenticated');
});

test('stream 模式 requires_action 事件同样上报 tool_call 并等待回调', async () => {
  const sse =
    sseFrame('conversation.chat.created', { id: 'chat-9', conversation_id: 'conv-9' }) +
    sseFrame('conversation.chat.requires_action', {
      id: 'chat-9',
      conversation_id: 'conv-9',
      required_action: {
        submit_tool_outputs: { tool_calls: [{ id: 'c9', function: { name: 'read_file' } }] },
      },
    }) +
    `event: done\ndata: [DONE]\n\n`;
  const adapter = createCozeAdapter({
    botId: 'bot-1',
    userId: 'u1',
    token: 'tok',
    fetchImpl: (async () =>
      new Response(streamOf(sse), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch,
  });
  const { events, input } = inputOf('读文件');
  const result = await adapter.start(input);
  assert.equal(result.signal, 'requires_action');
  assert.equal(adapter.chatId(), 'chat-9');
  assert.equal(events.filter((event) => event.type === 'tool_call').length, 1);
});
