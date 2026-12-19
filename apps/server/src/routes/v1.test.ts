import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { ChatGateway } from '../modules/gateway/service.ts';
import { ModelRouter } from '../modules/routing/router.ts';
import { RoutingStore } from '../modules/routing/store.ts';
import type { ProviderSettings } from '../modules/providers/settingsStore.ts';
import { registerGatewayRoutes } from './v1.ts';

function settings(provider: string, model: string, isDefault = false): ProviderSettings {
  return {
    provider,
    baseUrl: `https://${provider}.test/v1`,
    model,
    note: '',
    isDefault,
    status: 'ok',
    latencyMs: null,
    testedModel: model,
    errorMessage: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const OK_BODY = {
  id: 'cmpl-fallback',
  created: 1_700_000_000,
  model: 'model-b',
  choices: [{ index: 0, message: { role: 'assistant', content: '来自 fallback' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

interface Harness {
  app: ReturnType<typeof Fastify>;
  urls: string[];
}

function harness(
  t: TestContext,
  options: {
    config?: unknown;
    price?: { inputPerMTok: number; outputPerMTok: number };
    responses?: Array<() => Response>;
    respond?: (url: string) => Response;
    agents?: Record<string, { id: string; name: string; adapterType: string; enabled: boolean; modelRef: string | null }>;
  },
): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'daex-v1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routingPath = join(dir, 'routing.json');
  // config 为 undefined 时不写文件：模拟未配置路由的新用户。
  if (options.config !== undefined) writeFileSync(routingPath, JSON.stringify(options.config), 'utf8');

  const urls: string[] = [];
  let index = 0;
  const responses = options.responses ?? [
    () => new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 }),
    () => new Response(JSON.stringify(OK_BODY), { status: 200, headers: { 'content-type': 'application/json' } }),
  ];

  const gateway = new ChatGateway({
    settings: {
      list: () => [settings('p1', 'model-a', true), settings('p2', 'model-b')],
      get: (provider) =>
        provider === 'p1' ? settings('p1', 'model-a', true) : provider === 'p2' ? settings('p2', 'model-b') : undefined,
    },
    vault: { list: () => [{ id: 'k1', provider: 'p1' }], resolve: () => 'sk-test' },
    fetchImpl: (async (url: string) => {
      urls.push(String(url));
      if (options.respond) return options.respond(String(url));
      const factory = responses[Math.min(index, responses.length - 1)];
      index += 1;
      return factory!();
    }) as unknown as typeof fetch,
    sleep: async () => undefined,
  });

  const store = new RoutingStore(routingPath);
  const router = new ModelRouter({
    store,
    lookup: () => ({ contextWindow: 128_000, price: options.price ?? { inputPerMTok: 0, outputPerMTok: 0 } }),
    complete: async () => undefined,
  });

  const app = Fastify({ logger: false });
  registerGatewayRoutes(app, {
    gateway: () => gateway,
    router: () => router,
    agent: (id) => options.agents?.[id] ?? null,
  });
  t.after(async () => {
    await app.close();
  });
  return { app, urls };
}

const payload = {
  model: 'model-a',
  messages: [{ role: 'user', content: '你好' }],
  max_tokens: 100,
};

test('/v1 非流式：主模型 429 → 自动 fallback 到 p2，响应头标注', async (t) => {
  const { app, urls } = harness(t, {
    config: {
      version: 1,
      rules: [
        {
          id: 'default',
          target: { provider: 'p1', model: 'model-a' },
          fallback: [{ provider: 'p2', model: 'model-b' }],
        },
      ],
    },
    respond: (url) =>
      url.includes('p1.test')
        ? new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
        : new Response(JSON.stringify(OK_BODY), { status: 200, headers: { 'content-type': 'application/json' } }),
  });

  const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['x-daex-fallback'], 'true');
  assert.equal(res.headers['x-daex-provider'], 'p2');
  assert.equal(res.headers['x-daex-model'], 'model-b');
  assert.equal(res.headers['x-daex-routing-rule'], 'default');
  assert.equal((res.json() as { model: string }).model, 'model-b');
  // 网关对 429 自己重试 2 次，所以 p1 共 3 次，最后 1 次落到 p2。
  assert.equal(urls.length, 4, 'p1 重试 3 次后降级到 p2');
  assert.ok(urls.slice(0, 3).every((url) => url.includes('p1.test')));
  assert.ok(urls[3]?.includes('p2.test'));
});

test('/v1 非流式：超预算在真实请求路径上直接 402，且不打上游', async (t) => {
  const { app, urls } = harness(t, {
    price: { inputPerMTok: 1000, outputPerMTok: 1000 },
    config: {
      version: 1,
      rules: [
        {
          id: 'budget',
          target: { provider: 'p1', model: 'model-a' },
          fallback: [],
          maxCostUsd: 0.001,
        },
      ],
    },
  });

  const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
  assert.equal(res.statusCode, 402, res.body);
  assert.match(res.body, /超过预算/);
  assert.equal(urls.length, 0, '超预算不应发起上游请求');
});

test('/v1 非流式：401 auth 不降级且保留 auth 错误码', async (t) => {
  const { app } = harness(t, {
    config: {
      version: 1,
      rules: [
        {
          id: 'default',
          target: { provider: 'p1', model: 'model-a' },
          fallback: [{ provider: 'p2', model: 'model-b' }],
        },
      ],
    },
    responses: [() => new Response(JSON.stringify({ error: { message: 'invalid key' } }), { status: 401 })],
  });

  const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
  assert.equal(res.statusCode, 401, res.body);
  assert.match(res.body, /"code":"auth"/);
});

test('/v1 流式：首个模型失败后切 fallback，SSE 返回 fallback 内容', async (t) => {
  const sse = [
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'model-b', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  const { app } = harness(t, {
    config: {
      version: 1,
      rules: [
        {
          id: 'default',
          target: { provider: 'p1', model: 'model-a' },
          fallback: [{ provider: 'p2', model: 'model-b' }],
        },
      ],
    },
    respond: (url) =>
      url.includes('p1.test')
        ? new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
        : new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { ...payload, stream: true },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.body, /hi/);
  assert.match(res.body, /\[DONE\]/);
});

test('无 routing.json：/v1 非流式直连网关成功（不被 422 打挂）', async (t) => {
  const { app, urls } = harness(t, {
    config: undefined,
    respond: () => new Response(JSON.stringify(OK_BODY), { status: 200, headers: { 'content-type': 'application/json' } }),
  });

  const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['x-daex-fallback'], undefined, '未配置路由时不应出现 fallback 标注');
  assert.equal(urls.length, 1, '应只调用一次上游，不经过路由器');
});

test('空规则配置（rules: []）：流式仍直连成功', async (t) => {
  const sse = [
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'model-a', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  const { app } = harness(t, {
    config: { version: 1, rules: [] },
    respond: () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { ...payload, stream: true },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.body, /ok/);
  assert.match(res.body, /\[DONE\]/);
});

test('/v1/embeddings：按 provider 解析密钥并转发，返回 OpenAI 形状', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-embed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const calls: Array<{ url: string; body: unknown; auth: string }> = [];
  const gateway = new ChatGateway({
    settings: {
      list: () => [settings('p1', 'model-a', true)],
      get: () => settings('p1', 'model-a', true),
    },
    vault: { list: () => [{ id: 'k1', provider: 'p1' }], resolve: () => 'sk-embed' },
  });

  const app = Fastify({ logger: false });
  registerGatewayRoutes(app, {
    gateway: () => gateway,
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init.body)),
        auth: String((init.headers as Record<string, string>)['authorization']),
      });
      return new Response(JSON.stringify({ model: 'embed-x', data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3, 0.4] }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });
  t.after(async () => {
    await app.close();
  });

  const res = await app.inject({
    method: 'POST',
    url: '/v1/embeddings',
    payload: { model: 'embed-x', input: ['第一段', '第二段'] },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { data: Array<{ embedding: number[]; index: number }>; model: string };
  assert.equal(body.data.length, 2);
  assert.deepEqual(body.data[1]?.embedding, [0.3, 0.4]);
  assert.equal(body.model, 'embed-x');
  assert.equal(res.headers['x-daex-provider'], 'p1');
  assert.equal(calls[0]?.url, 'https://p1.test/v1/embeddings');
  assert.equal(calls[0]?.auth, 'Bearer sk-embed');
  assert.deepEqual((calls[0]?.body as { input: string[] }).input, ['第一段', '第二段']);
});

test('TAN-10096 agentId：服务端校验并选中智能体；未知/停用分别 404/409', async (t) => {
  const { app } = harness(t, {
    config: undefined,
    agents: {
      'agent-1': {
        id: 'agent-1',
        name: '设计助手',
        adapterType: 'codex',
        enabled: true,
        modelRef: 'model-agent',
      },
      'agent-off': {
        id: 'agent-off',
        name: '停用助手',
        adapterType: 'dsh',
        enabled: false,
        modelRef: null,
      },
    },
    respond: () =>
      new Response(JSON.stringify(OK_BODY), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  const ok = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-daex-agent-id': 'agent-1' },
    payload: { ...payload },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.headers['x-daex-agent'], 'agent-1');
  assert.equal(ok.headers['x-daex-agent-adapter'], 'codex');

  // body 里的 agentId 与头等价
  const viaBody = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { ...payload, agentId: 'agent-1' },
  });
  assert.equal(viaBody.statusCode, 200, viaBody.body);
  assert.equal(viaBody.headers['x-daex-agent'], 'agent-1');

  const unknown = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { ...payload, agentId: 'nope' },
  });
  assert.equal(unknown.statusCode, 404, unknown.body);

  const disabled = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { ...payload, agentId: 'agent-off' },
  });
  assert.equal(disabled.statusCode, 409, disabled.body);
});

test('TAN-11039 非流式直连：上游错误归一为 502，不再落成 500 INTERNAL', async (t) => {
  const { app } = harness(t, {
    config: undefined,
    respond: () => new Response(JSON.stringify({ error: { message: 'upstream down' } }), { status: 500 }),
  });

  const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
  assert.equal(res.statusCode, 502, res.body);
  const body = res.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'upstream');
});

test('TAN-11039 /v1/embeddings：未配置 provider 返回 503，不再落成 500 INTERNAL', async (t) => {
  const gateway = new ChatGateway({
    settings: { list: () => [], get: () => undefined },
    vault: { list: () => [], resolve: () => '' },
  });
  const app = Fastify({ logger: false });
  registerGatewayRoutes(app, { gateway: () => gateway });
  t.after(async () => {
    await app.close();
  });

  const res = await app.inject({
    method: 'POST',
    url: '/v1/embeddings',
    payload: { input: 'hello' },
  });
  assert.equal(res.statusCode, 503, res.body);
  const body = res.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'upstream');
});
