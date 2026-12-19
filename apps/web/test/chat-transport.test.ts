import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatTransport } from '../src/features/chat/sseTransport.ts';
import type { ToolPayload } from '../src/features/chat/chatStore.ts';

function sseResponse(chunks: string[], init: { status?: number } = {}): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function collector() {
  const deltas: string[] = [];
  const tools: ToolPayload[] = [];
  return {
    deltas,
    tools,
    handlers: {
      onDelta: (delta: string) => deltas.push(delta),
      onTool: (tool: ToolPayload) => tools.push(tool),
    },
  };
}

test('默认 transport：首个 delta 即回调，[DONE] 正常结束', async () => {
  const { deltas, handlers } = collector();
  const transport = createChatTransport({
    fetchImpl: (async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
        'data: [DONE]\n\n',
      ])) as unknown as typeof fetch,
    getToken: () => 'dev-token',
  });

  await transport.send('hi', { ...handlers, signal: new AbortController().signal });
  assert.deepEqual(deltas, ['你', '好']);
});

test('默认 transport：tool_calls 解析成工具卡片事件', async () => {
  const { tools, handlers } = collector();
  const transport = createChatTransport({
    fetchImpl: (async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]}}]}\n\n',
        'data: [DONE]\n\n',
      ])) as unknown as typeof fetch,
    getToken: () => '',
  });

  await transport.send('读文件', { ...handlers, signal: new AbortController().signal });
  assert.deepEqual(tools, [{ callId: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }]);
});

test('默认 transport：error 事件抛出可读错误（供 UI 标记并重试）', async () => {
  const { handlers } = collector();
  const transport = createChatTransport({
    fetchImpl: (async () =>
      sseResponse(['data: {"error":{"message":"额度不足"}}\n\n'])) as unknown as typeof fetch,
    getToken: () => '',
  });

  await assert.rejects(
    () => transport.send('hi', { ...handlers, signal: new AbortController().signal }),
    /额度不足/,
  );
});

test('默认 transport：HTTP 429 抛错', async () => {
  const { handlers } = collector();
  const transport = createChatTransport({
    fetchImpl: (async () => new Response('rate limited', { status: 429 })) as unknown as typeof fetch,
    getToken: () => '',
  });

  await assert.rejects(
    () => transport.send('hi', { ...handlers, signal: new AbortController().signal }),
    /HTTP 429/,
  );
});

test('默认 transport：signal abort 中断读取（停止生成）', async () => {
  const { deltas, handlers } = collector();
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n'));
      // 保持流打开，模拟上游还在生成
    },
  });

  const abort = new AbortController();
  const transport = createChatTransport({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      init.signal?.addEventListener('abort', () => {
        controllerRef?.error(new DOMException('aborted', 'AbortError'));
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch,
    getToken: () => '',
  });

  const pending = transport.send('hi', { ...handlers, signal: abort.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  abort.abort();

  await assert.rejects(() => pending);
  assert.deepEqual(deltas, ['第一段'], '中断前已收到的增量保留');
});
test('默认 transport：tool_calls 参数分片聚合，只在 finish 时发一张完整卡片', async () => {
  const { tools, handlers } = collector();
  const transport = createChatTransport({
    fetchImpl: (async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ])) as unknown as typeof fetch,
    getToken: () => '',
  });

  await transport.send('读文件', { ...handlers, signal: new AbortController().signal });
  assert.equal(tools.length, 1, '分片不应产生多张半截卡片');
  assert.deepEqual(tools[0], { callId: 'c1', name: 'read_file', arguments: { path: 'a.ts' } });
});

test('默认 transport：不写死 model（由网关默认路由）', async () => {
  let body: Record<string, unknown> | null = null;
  const transport = createChatTransport({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return sseResponse(['data: [DONE]\n\n']);
    }) as unknown as typeof fetch,
    getToken: () => '',
  });

  await transport.send('hi', { onDelta: () => {}, signal: new AbortController().signal });
  assert.equal('model' in (body ?? {}), false, '未显式配置时不应发送 model');
  assert.equal((body as Record<string, unknown>)['stream'], true);
});
