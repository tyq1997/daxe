import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { ChatGateway, type UsageContext } from '../modules/gateway/service.ts';
import type { ChatCompletionChunk, ChatCompletionRequest, Usage } from '../modules/gateway/types.ts';
import type { ProviderSettings } from '../modules/providers/settingsStore.ts';
import { ModelRouter } from '../modules/routing/router.ts';
import { RoutingStore } from '../modules/routing/store.ts';
import type { RoutingConfig } from '../modules/routing/types.ts';
import { registerGatewayRoutes, SseBackpressureWriter, type GatewayRoutesDeps } from './v1.ts';

/**
 * TAN-11106 返修：HTTP SSE 背压与断开。
 *
 * 真实部分：Fastify 监听本机端口、Node HTTP 客户端、SSE 解析、abort 传播、ServerResponse.writableNeedDrain。
 * 模拟部分：上游为本地合成 SSE 服务器，凭据为 sk-test 占位；不接触真实平台/生产库。
 * 同步方式：上游栅栏 + 显式 cork + writableNeedDrain + 计数停止增长；不依赖固定 sleep 证明背压。
 */

const TEST_KEY = 'sk-test-backpressure-not-a-real-key';
const MODEL = 'hy4-flash';
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await delay(10);
  assert.ok(predicate(), message);
}

// ---------------------------------------------------------------------------
// 1. 确定性单元测试：writer 的 drain 等待、监听器拆除、abort 打断
// ---------------------------------------------------------------------------

class FakeRaw extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  readonly writes: string[] = [];
  private readonly results: boolean[];

  constructor(results: boolean[]) {
    super();
    this.results = results;
  }

  write(frame: string): boolean {
    this.writes.push(frame);
    return this.results.shift() ?? true;
  }

  writeHead(): void {}

  end(): void {
    this.writableEnded = true;
  }
}

test('TAN-11106 U1 write=false 等待 drain；abort 立即结束并拆除 drain/close 监听器', async () => {
  const raw = new FakeRaw([false, true]);
  const controller = new AbortController();
  const writer = new SseBackpressureWriter(raw as unknown as ServerResponse, controller.signal);

  let settled = false;
  const pending = writer.write('data: first\n\n').then((value) => {
    settled = true;
    return value;
  });
  await Promise.resolve();
  assert.equal(settled, false, 'write=false 时不得立即 settle');
  assert.equal(raw.listenerCount('drain'), 1, '应挂载 drain 监听器');
  assert.equal(raw.listenerCount('close'), 1, '应挂载 close 监听器');

  controller.abort();
  assert.equal(await pending, false, 'abort 后写入应放弃');
  assert.equal(raw.listenerCount('drain'), 0, '等待结束必须拆除 drain 监听器');
  assert.equal(raw.listenerCount('close'), 0, '等待结束必须拆除 close 监听器');
  assert.equal(raw.listenerCount('abort'), 0, '等待结束必须拆除 abort 监听器');
  assert.equal(raw.writes.length, 1, '不得在放弃后重复写入');
});

test('TAN-11106 U2 drain 恢复后可继续写入；aborted 后不再写入', async () => {
  const raw = new FakeRaw([false, true, true]);
  const controller = new AbortController();
  const writer = new SseBackpressureWriter(raw as unknown as ServerResponse, controller.signal);

  const first = writer.write('data: a\n\n');
  await Promise.resolve();
  assert.equal(raw.listenerCount('drain'), 1);
  raw.emit('drain');
  assert.equal(await first, true, 'drain 后写入应成功');
  assert.equal(raw.listenerCount('drain'), 0);

  assert.equal(await writer.write('data: b\n\n'), true);
  controller.abort();
  assert.equal(await writer.write('data: c\n\n'), false, '断开后必须拒绝写入');
  assert.deepEqual(raw.writes, ['data: a\n\n', 'data: b\n\n']);
  writer.dispose();
});

// ---------------------------------------------------------------------------
// 2. 本地合成上游 + 计数网关
// ---------------------------------------------------------------------------

interface Upstream {
  baseUrl: string;
  calls: number;
  finished: Promise<void>;
  disconnected: Promise<void>;
}

async function syntheticUpstream(
  t: TestContext,
  handler: (
    body: Record<string, unknown>,
    req: IncomingMessage,
    res: ServerResponse,
    signals: { finish: () => void },
  ) => void | Promise<void>,
): Promise<Upstream> {
  let markFinished!: () => void;
  let markDisconnected!: () => void;
  const finished = new Promise<void>((resolve) => {
    markFinished = resolve;
  });
  const disconnected = new Promise<void>((resolve) => {
    markDisconnected = resolve;
  });
  const state: Upstream = { baseUrl: '', calls: 0, finished, disconnected };

  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const part of req) raw += String(part);
      state.calls += 1;
      req.once('aborted', markDisconnected);
      res.once('close', () => {
        if (!res.writableEnded) markDisconnected();
      });
      await handler(JSON.parse(raw || '{}') as Record<string, unknown>, req, res, {
        finish: markFinished,
      });
    })().catch((error: unknown) => {
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.end(String(error));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return state;
}

/**
 * 可控上游：先写一小帧打开下游 HTTP 头，然后停在栅栏上。
 * 测试先 cork 下游 socket，再放行大批量帧；这样进入 drain 的时刻是显式同步的。
 * keepOpen=true 时不结束上游响应，用于验证客户端断开确实取消在途 fetch。
 */
async function gatedTextUpstream(
  t: TestContext,
  total: number,
  options: { keepOpen?: boolean } = {},
): Promise<Upstream & { ready: Promise<void>; open: () => void; ended: () => boolean }> {
  const ready = deferred();
  const go = deferred();
  let ended = false;
  const state = await syntheticUpstream(t, async (_body, _req, res, signals) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chatFrame(0, total));
    ready.resolve();
    await go.promise;
    for (let index = 1; index < total; index += 1) res.write(chatFrame(index, total));
    if (!options.keepOpen) {
      res.write('data: [DONE]\n\n');
      res.end();
      ended = true;
      signals.finish();
    }
  });
  return Object.assign(state, { ready: ready.promise, open: go.resolve, ended: () => ended });
}

function settingsFor(
  providers: Array<{ provider: string; baseUrl: string }>,
): ProviderSettings[] {
  return providers.map((item, index) => ({
    provider: item.provider,
    baseUrl: item.baseUrl,
    model: MODEL,
    note: '',
    isDefault: index === 0,
    status: 'ok',
    latencyMs: null,
    testedModel: MODEL,
    errorMessage: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  }));
}

/** 包装真实 ChatGateway，仅统计路由层实际收到的 chunk 数，不改生产代码。 */
class CountingGateway extends ChatGateway {
  chunks = 0;

  override async stream(
    request: ChatCompletionRequest,
    onChunk: (chunk: ChatCompletionChunk) => void | Promise<void>,
    options: { provider?: string; signal?: AbortSignal; meta?: UsageContext } = {},
  ): Promise<{ provider: string; usage: Usage | null }> {
    return super.stream(
      request,
      (chunk) => {
        this.chunks += 1;
        return onChunk(chunk);
      },
      options,
    );
  }
}

function makeGateway(
  providers: Array<{ provider: string; baseUrl: string }>,
  onUsage?: (record: { requestId?: string }) => void,
  onFetchSignal?: (signal: AbortSignal | undefined) => void,
): CountingGateway {
  const configured = settingsFor(providers);
  return new CountingGateway({
    settings: {
      list: () => configured,
      get: (provider) => configured.find((item) => item.provider === provider),
    },
    vault: {
      list: (provider) =>
        configured
          .filter((item) => !provider || item.provider === provider)
          .map((item) => ({ id: `k-${item.provider}`, provider: item.provider })),
      resolve: () => TEST_KEY,
    },
    fetchImpl: ((url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      onFetchSignal?.(init?.signal ?? undefined);
      return fetch(url, init);
    }) as typeof fetch,
    sleep: async () => undefined,
    timeoutMs: 8_000,
    streamIdleMs: 4_000,
    ...(onUsage ? { onUsage: onUsage as never } : {}),
  });
}

interface DaxeServer {
  base: string;
  /** 服务端侧下游 socket；测试用 cork()/uncork() 精确控制写入缓冲。 */
  socket: () => Socket | undefined;
  /** 服务端侧 ServerResponse；writableNeedDrain 是进入背压的明确证据。 */
  response: () => ServerResponse | undefined;
  /** 服务端实际写出的帧；用于验证断开后没有 [DONE]。 */
  writes: () => string[];
}

async function daxeServer(
  t: TestContext,
  gateway: CountingGateway,
  options: { onEvent?: (event: unknown) => void; router?: () => ModelRouter | undefined } = {},
): Promise<DaxeServer> {
  const app: FastifyInstance = Fastify({ logger: false });
  let downstream: Socket | undefined;
  let downstreamResponse: ServerResponse | undefined;
  const writes: string[] = [];
  // 在请求到达前挂接：第一个连接即本次测试的下游客户端。
  app.server.on('connection', (socket) => {
    downstream ??= socket;
  });
  app.addHook('onRequest', async (_request, reply) => {
    downstreamResponse ??= reply.raw;
    const originalWrite = reply.raw.write.bind(reply.raw);
    reply.raw.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      writes.push(String(chunk));
      return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as unknown as typeof reply.raw.write;
  });
  const deps: GatewayRoutesDeps = {
    gateway: () => gateway,
    router: options.router,
    ...(options.onEvent ? { onResponsesEvent: options.onEvent } : {}),
  };
  registerGatewayRoutes(app, deps);
  t.after(async () => {
    // cork 过的连接会阻塞 app.close；先销毁再关闭，保证测试自然退出。
    if (downstream && !downstream.destroyed) downstream.destroy();
    await app.close();
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  return {
    base: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/v1`,
    socket: () => downstream,
    response: () => downstreamResponse,
    writes: () => writes,
  };
}

function chatFrame(index: number, total: number, size = 2048): string {
  const content = `${String(index).padStart(4, '0')}:${'x'.repeat(size)}`;
  const chunk = {
    id: 'cmpl-bp',
    created: 1_700_000_000,
    model: MODEL,
    choices: [
      {
        index: 0,
        delta: { role: 'assistant', content },
        finish_reason: index === total - 1 ? 'stop' : null,
      },
    ],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function postPaused(
  base: string,
  path: string,
  body: unknown,
): Promise<{ res: IncomingMessage; destroy: () => void }> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    }, (res) => {
      res.pause();
      resolve({ res, destroy: () => req.destroy() });
    });
    req.once('error', reject);
    req.end(JSON.stringify(body));
  });
}

async function readAll(res: IncomingMessage): Promise<string> {
  let text = '';
  for await (const part of res) text += String(part);
  return text;
}

/** 客户端持续读取；下游被 destroy 时不让迭代器异常变成未处理拒绝。 */
function readAllQuietly(res: IncomingMessage): Promise<string> {
  return readAll(res).catch(() => '');
}

function dataFrames(text: string): string[] {
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: '))
    .map((block) => block.slice(6));
}

/** 明确证明服务端写入已进入 drain，并且上游读取/事件产生在此之后停止增长。 */
async function waitBackpressure(
  raw: ServerResponse,
  observed: () => number,
  label: string,
): Promise<number> {
  await waitFor(() => raw.writableNeedDrain, `${label}：服务端 write 应返回 false 并进入 drain 等待`);
  await delay(60);
  const paused = observed();
  await delay(60);
  assert.equal(observed(), paused, `${label}：背压等待期间不得继续增长`);
  return paused;
}

// ---------------------------------------------------------------------------
// 3. 真实 HTTP 背压：栅栏放行 → 有界读取 → 恢复 → 顺序与尾帧
// ---------------------------------------------------------------------------

test('TAN-11106 H1 chat/completions：背压等待期间上游读取有界，恢复后顺序与 [DONE] 正确（真实 HTTP + 合成上游）', async (t) => {
  const TOTAL = 300;
  const up = await gatedTextUpstream(t, TOTAL);
  const gateway = makeGateway([{ provider: 'p1', baseUrl: up.baseUrl }]);
  const { base, socket, response } = await daxeServer(t, gateway);

  const { res } = await postPaused(base, '/chat/completions', {
    model: MODEL,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
  assert.equal(res.statusCode, 200);
  await up.ready;
  const clientSocket = socket();
  const raw = response();
  assert.ok(clientSocket, '应捕获到下游连接');
  assert.ok(raw, '应捕获到服务端 ServerResponse');

  // 先 cork，再放行上游批量帧：进入背压的时刻由栅栏确定，不依赖固定 sleep。
  clientSocket!.cork();
  up.open();
  const pausedChunks = await waitBackpressure(raw!, () => gateway.chunks, 'chat/completions');
  assert.ok(
    pausedChunks > 0 && pausedChunks < TOTAL / 2,
    `背压暂停期间上游读取必须有界：${pausedChunks}/${TOTAL}`,
  );
  clientSocket!.uncork();

  await up.finished;
  const text = await readAll(res);
  assert.equal(gateway.chunks, TOTAL, '恢复后应消费全部帧');
  const frames = dataFrames(text);
  assert.equal(frames.length, TOTAL + 1, '应保留全部帧与 [DONE]');
  const contents = frames.slice(0, TOTAL).map((frame) => {
    const parsed = JSON.parse(frame) as { choices: Array<{ delta: { content: string } }> };
    return parsed.choices[0]!.delta.content.slice(0, 4).trim();
  });
  assert.deepEqual(
    contents,
    Array.from({ length: TOTAL }, (_, index) => String(index).padStart(4, '0')),
    '恢复后事件顺序必须保持',
  );
  assert.equal(frames[TOTAL], '[DONE]', '尾帧必须是 [DONE]');
});

test('TAN-11106 H2 responses：背压等待期间事件产生有界，恢复后 delta 序列与终态正确（真实 HTTP + 合成上游）', async (t) => {
  const TOTAL = 300;
  const up = await gatedTextUpstream(t, TOTAL);
  const gateway = makeGateway([{ provider: 'p1', baseUrl: up.baseUrl }]);
  const events: Array<Record<string, unknown>> = [];
  const { base, socket, response } = await daxeServer(t, gateway, {
    onEvent: (event) => events.push(event as Record<string, unknown>),
  });

  const { res } = await postPaused(base, '/responses', {
    model: MODEL,
    stream: true,
    store: false,
    input: 'hi',
  });
  assert.equal(res.statusCode, 200);
  await up.ready;
  const clientSocket = socket();
  const raw = response();
  assert.ok(clientSocket, '应捕获到下游连接');
  assert.ok(raw, '应捕获到服务端 ServerResponse');

  clientSocket!.cork();
  up.open();
  const dropped = await waitBackpressure(
    raw!,
    () => events.filter((event) => event['type'] === 'response.output_text.delta').length,
    'responses',
  );
  assert.ok(dropped > 0 && dropped < TOTAL / 2, `背压暂停期间事件产生必须有界：${dropped}/${TOTAL}`);
  clientSocket!.uncork();

  await up.finished;
  const text = await readAll(res);
  const frames = dataFrames(text);
  const parsed = frames
    .filter((frame) => frame !== '[DONE]')
    .map((frame) => JSON.parse(frame) as Record<string, unknown>);
  const deltas = parsed
    .filter((event) => event['type'] === 'response.output_text.delta')
    .map((event) => String(event['delta']).slice(0, 4).trim());
  assert.deepEqual(
    deltas,
    Array.from({ length: TOTAL }, (_, index) => String(index).padStart(4, '0')),
    'Responses delta 序列必须保持',
  );
  const types = parsed.map((event) => String(event['type'] ?? ''));
  assert.ok(types.includes('response.completed'), '必须有 completed 终态');
  assert.equal(frames[frames.length - 1], '[DONE]', '尾帧必须是 [DONE]');
  const sequences = parsed
    .map((event) => event['sequence_number'])
    .filter((value): value is number => typeof value === 'number');
  assert.equal(sequences.length, frames.length - 1, '每个 Responses 事件都应带序号');
  assert.deepEqual(
    sequences,
    Array.from({ length: sequences.length }, (_, index) => index),
    'sequence_number 必须从 0 严格递增且无重复',
  );
});

// ---------------------------------------------------------------------------
// 4. 背压等待阶段断开：上游取消、无备用调用、无未处理拒绝、自然退出
// ---------------------------------------------------------------------------

function watchRejections(t: TestContext): unknown[] {
  const seen: unknown[] = [];
  const listener = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  return seen;
}

async function assertDisconnect(
  t: TestContext,
  path: string,
  body: unknown,
): Promise<void> {
  const TOTAL = 300;
  const unhandled = watchRejections(t);
  // 主上游保持未完成：只有真实断开才能取消在途 fetch；备用上游配置为真实第二候选。
  const up1 = await gatedTextUpstream(t, TOTAL, { keepOpen: true });
  const up2 = await syntheticUpstream(t, (_body, _req, res, signals) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chatFrame(0, 1));
    res.write('data: [DONE]\n\n');
    res.end();
    signals.finish();
  });
  const seenUsage: unknown[] = [];
  const fetchSignals: Array<AbortSignal | undefined> = [];
  const gateway = makeGateway(
    [
      { provider: 'p1', baseUrl: up1.baseUrl },
      { provider: 'p2', baseUrl: up2.baseUrl },
    ],
    (record) => {
      seenUsage.push(record);
    },
    (signal) => {
      fetchSignals.push(signal);
    },
  );
  const { base, socket, response } = await daxeServer(t, gateway, {
    router: await routerFixture(t, fallbackConfig()),
  });
  const { destroy } = await postPaused(base, path, body);
  await up1.ready;
  const clientSocket = socket();
  const raw = response();
  assert.ok(clientSocket, '应捕获到下游连接');
  assert.ok(raw, '应捕获到服务端 ServerResponse');

  clientSocket!.cork();
  up1.open();
  const before = await waitBackpressure(raw!, () => gateway.chunks, path);
  assert.equal(up1.ended(), false, '主上游在断开前必须保持未完成');

  destroy();
  await waitFor(() => fetchSignals[0]?.aborted === true, '客户端断开必须取消上游 fetch signal');
  await Promise.race([
    up1.disconnected,
    delay(3_000).then(() => {
      throw new Error('合成上游未观察到连接断开');
    }),
  ]);
  await delay(60);
  assert.equal(up1.calls, 1, '主上游只调用一次');
  assert.equal(up2.calls, 0, '断开后不得请求备用上游');
  assert.equal(gateway.chunks, before, '断开后不得继续消费上游');
  assert.equal(seenUsage.length, 0, '合成流无终态 usage，不应记账');
  assert.deepEqual(unhandled, [], '断开不得产生未处理拒绝');
  if (!clientSocket!.destroyed) clientSocket!.uncork();
}

test('TAN-11106 H3 chat/completions 背压等待中断开：取消上游且不请求备用上游', async (t) => {
  await assertDisconnect(t, '/chat/completions', {
    model: MODEL,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
});

test('TAN-11106 H4 responses 背压等待中断开：取消上游且不请求备用上游', async (t) => {
  await assertDisconnect(t, '/responses', {
    model: MODEL,
    stream: true,
    store: false,
    input: 'hi',
  });
});

// ---------------------------------------------------------------------------
// 5. 收口帧等待背压时断开：只收口一次 cancelled（审核返修复现）
// ---------------------------------------------------------------------------

test('TAN-11106 H8 Responses 收口帧等待背压时断开：只产生一次 cancelled（真实 HTTP + 合成上游）', async (t) => {
  const TOTAL = 16;
  const unhandled = watchRejections(t);
  const up = await syntheticUpstream(t, (_body, _req, res, signals) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let index = 0; index < TOTAL; index += 1) res.write(chatFrame(index, TOTAL, 8 * 1024));
    res.end();
    signals.finish();
  });
  const gateway = makeGateway([{ provider: 'p1', baseUrl: up.baseUrl }]);
  const events: Array<Record<string, unknown>> = [];
  let textDoneSeen = false;
  const { base, socket, response, writes } = await daxeServer(t, gateway, {
    onEvent: (event) => {
      events.push(event as Record<string, unknown>);
      // 审核复现：在 output_text.done 处 cork 下游 socket，制造收口帧的背压等待。
      if ((event as { type?: string }).type === 'response.output_text.done') {
        textDoneSeen = true;
        const clientSocket = socket();
        if (clientSocket && !clientSocket.destroyed) clientSocket.cork();
      }
    },
  });
  const { res, destroy } = await postPaused(base, '/responses', {
    model: MODEL,
    stream: true,
    store: false,
    input: 'hi',
  });
  assert.equal(res.statusCode, 200);
  const reading = readAllQuietly(res);

  await waitFor(() => textDoneSeen, '服务端应产生 response.output_text.done');
  const raw = response();
  assert.ok(raw, '应捕获到服务端 ServerResponse');
  await waitFor(() => raw!.writableNeedDrain, 'output_text.done 写入应进入 drain 等待');
  assert.equal(
    events.some((event) => event['type'] === 'response.content_part.done'),
    false,
    '背压等待期间不得产生 content_part.done',
  );

  const before = events.length;
  destroy();
  await waitFor(
    () => events.slice(before).some((event) => event['type'] === 'response.cancelled'),
    '断开后必须收口一次 response.cancelled',
  );
  await delay(60);
  const after = events.slice(before);
  assert.equal(
    after.filter((event) => event['type'] === 'response.cancelled').length,
    1,
    '只能产生一次 response.cancelled',
  );
  for (const forbidden of [
    'response.output_text.delta',
    'response.content_part.done',
    'response.output_item.done',
    'response.completed',
    'response.incomplete',
    'response.failed',
  ]) {
    assert.equal(
      after.some((event) => event['type'] === forbidden),
      false,
      `断开后不得产生 ${forbidden}`,
    );
  }
  assert.equal(
    writes().some((frame) => frame.includes('[DONE]')),
    false,
    '断开后不得写出 [DONE]',
  );
  await reading;
  assert.deepEqual(unhandled, [], '收口帧断开不得产生未处理拒绝');
});

test('TAN-11106 H9 Responses 工具收口帧等待背压时断开：只产生一次 cancelled（真实 HTTP + 合成上游）', async (t) => {
  const unhandled = watchRejections(t);
  // 大参数让 function_call_arguments.done 本身就超过写缓冲高水位，形成明确的 drain 等待点。
  const bigArguments = JSON.stringify({ city: '上海', padding: 'y'.repeat(64 * 1024) });
  const up = await syntheticUpstream(t, (_body, _req, res, signals) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const tool = {
      id: 'cmpl-tool-bp',
      created: 1,
      model: MODEL,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: bigArguments } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    };
    res.write(`data: ${JSON.stringify(tool)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    signals.finish();
  });
  const gateway = makeGateway([{ provider: 'p1', baseUrl: up.baseUrl }]);
  const events: Array<Record<string, unknown>> = [];
  let argsDoneSeen = false;
  const { base, socket, response, writes } = await daxeServer(t, gateway, {
    onEvent: (event) => {
      events.push(event as Record<string, unknown>);
      if ((event as { type?: string }).type === 'response.function_call_arguments.done') {
        argsDoneSeen = true;
        const clientSocket = socket();
        if (clientSocket && !clientSocket.destroyed) clientSocket.cork();
      }
    },
  });
  const { res, destroy } = await postPaused(base, '/responses', {
    model: MODEL,
    stream: true,
    store: false,
    input: 'hi',
  });
  assert.equal(res.statusCode, 200);
  const reading = readAllQuietly(res);

  await waitFor(() => argsDoneSeen, '服务端应产生 response.function_call_arguments.done');
  const raw = response();
  assert.ok(raw, '应捕获到服务端 ServerResponse');
  await waitFor(() => raw!.writableNeedDrain, '工具收口帧写入应进入 drain 等待');
  assert.equal(
    events.some((event) => event['type'] === 'response.output_item.done'),
    false,
    '背压等待期间不得产生 output_item.done',
  );

  const before = events.length;
  destroy();
  await waitFor(
    () => events.slice(before).some((event) => event['type'] === 'response.cancelled'),
    '断开后必须收口一次 response.cancelled',
  );
  await delay(60);
  const after = events.slice(before);
  assert.equal(
    after.filter((event) => event['type'] === 'response.cancelled').length,
    1,
    '只能产生一次 response.cancelled',
  );
  for (const forbidden of [
    'response.function_call_arguments.done',
    'response.output_item.done',
    'response.completed',
    'response.incomplete',
    'response.failed',
  ]) {
    assert.equal(
      after.some((event) => event['type'] === forbidden),
      false,
      `断开后不得产生 ${forbidden}`,
    );
  }
  assert.equal(
    writes().some((frame) => frame.includes('[DONE]')),
    false,
    '断开后不得写出 [DONE]',
  );
  await reading;
  assert.deepEqual(unhandled, [], '工具收口断开不得产生未处理拒绝');
});

// ---------------------------------------------------------------------------
// 6. 原降级/副作用回归：429 首包前降级；有输出后失败不切上游
// ---------------------------------------------------------------------------

async function routerFixture(t: TestContext, config: RoutingConfig): Promise<() => ModelRouter> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-11106-route-'));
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

function fallbackConfig(): RoutingConfig {
  return {
    version: 1,
    rules: [
      {
        id: 'bp-fallback',
        target: { provider: 'p1', model: MODEL },
        fallback: [{ provider: 'p2', model: MODEL }],
      },
    ],
  } as RoutingConfig;
}

test('TAN-11106 H5 429 首包前仍降级（真实 HTTP + 合成上游）', async (t) => {
  const up1 = await syntheticUpstream(t, (_body, _req, res, signals) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
    signals.finish();
  });
  const up2 = await syntheticUpstream(t, (_body, _req, res, signals) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chatFrame(0, 1));
    res.write('data: [DONE]\n\n');
    res.end();
    signals.finish();
  });
  const gateway = makeGateway([
    { provider: 'p1', baseUrl: up1.baseUrl },
    { provider: 'p2', baseUrl: up2.baseUrl },
  ]);
  const { base } = await daxeServer(t, gateway, { router: await routerFixture(t, fallbackConfig()) });

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /0000:/, '429 后应降级到 p2 并产出内容');
  assert.match(text, /data: \[DONE\]/);
  assert.ok(up1.calls >= 1 && up2.calls >= 1, '应先打 p1 再降级到 p2');
});

test('TAN-11106 H7 输出后上游中断：保留已有输出且不切换备用上游（真实 HTTP + 合成上游）', async (t) => {
  const up1 = await syntheticUpstream(t, (_body, _req, res, signals) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chatFrame(0, 2)); // 无 finish_reason，随后强制中断连接
    setTimeout(() => res.socket?.destroy(), 20);
    signals.finish();
  });
  const up2 = await syntheticUpstream(t, (_body, _req, res, signals) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chatFrame(0, 1));
    res.write('data: [DONE]\n\n');
    res.end();
    signals.finish();
  });
  const gateway = makeGateway([
    { provider: 'p1', baseUrl: up1.baseUrl },
    { provider: 'p2', baseUrl: up2.baseUrl },
  ]);
  const { base } = await daxeServer(t, gateway, { router: await routerFixture(t, fallbackConfig()) });

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /0000:/, '已输出内容必须保留');
  assert.equal(up2.calls, 0, '已有输出后不得切换备用上游');
});

test('TAN-11106 H6 工具帧/用量副作用：断开后不重复记账（真实 HTTP + 合成上游）', async (t) => {
  const usages: unknown[] = [];
  const up = await syntheticUpstream(t, (_body, _req, res, signals) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const tool = {
      id: 'cmpl-tool',
      created: 1,
      model: MODEL,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
    };
    res.write(`data: ${JSON.stringify(tool)}\n\n`);
    const usage = {
      id: 'cmpl-tool',
      created: 1,
      model: MODEL,
      choices: [],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    };
    res.write(`data: ${JSON.stringify(usage)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    signals.finish();
  });
  const gateway = makeGateway([{ provider: 'p1', baseUrl: up.baseUrl }], (record) => usages.push(record));
  const { base } = await daxeServer(t, gateway);

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: '天气' }],
      stream: true,
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /get_weather/, '工具帧必须写出');
  assert.equal(usages.length, 1, '单次完整流只记一次用量');
  assert.equal(up.calls, 1, '工具帧后不得切换上游');
});
