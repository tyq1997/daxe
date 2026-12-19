import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { appError } from '../http/errors.ts';
import {
  GatewayError,
  openAiErrorPayload,
  type ChatCompletionRequest,
} from '../modules/gateway/types.ts';
import { normalizeChatRequest, UnsupportedMessageError } from '../modules/gateway/normalize.ts';
import type { ChatGateway, UsageContext } from '../modules/gateway/service.ts';
import {
  gatewayErrorInfo,
  normalizeResponsesRequest,
  RESPONSES_CONTRACT_VERSION,
  ResponsesGateway,
  ResponsesRequestError,
  type NormalizedResponsesRequest,
  type ResponsesResult,
} from '../modules/gateway/responses.ts';
import type { ModelRouter } from '../modules/routing/router.ts';
import { RoutingError, type RouteRequest } from '../modules/routing/types.ts';
import { joinUpstreamUrl } from '../lib/upstream-url.ts';
import { isNoKeyCredential } from '../lib/self-hosted.ts';

/**
 * TAN-11106：HTTP SSE 下游背压写入器。
 *
 * - 逐帧写：write() 返回 false 时等待 'drain'，期间调用方停止读取上游/产生新帧；
 * - 等待可被下游 'close' 或客户端 abort 打断，并立即拆除 drain/abort 监听器；
 * - 不使用无限队列；断开后所有写入（含 [DONE]）都被丢弃。
 */
export class SseBackpressureWriter {
  private readonly raw: ServerResponse;
  private readonly signal: AbortSignal;
  private readonly onAbort: () => void;
  private closed = false;
  private waiting: Promise<void> | undefined;
  private finishWait: (() => void) | undefined;

  constructor(raw: ServerResponse, signal: AbortSignal) {
    this.raw = raw;
    this.signal = signal;
    this.onAbort = () => {
      this.closed = true;
    };
    if (signal.aborted || raw.destroyed || raw.writableEnded) {
      this.closed = true;
    } else {
      signal.addEventListener('abort', this.onAbort, { once: true });
    }
  }

  get aborted(): boolean {
    return this.closed || this.signal.aborted || this.raw.destroyed || this.raw.writableEnded;
  }

  /** 写一帧；返回 false 表示下游已关闭/取消，调用方应停止后续写入与读取。 */
  async write(frame: string): Promise<boolean> {
    if (this.aborted) return false;
    const accepted = this.raw.write(frame);
    if (!accepted) await this.waitDrain();
    return !this.aborted;
  }

  /** 请求结束时释放监听器；重复调用安全。 */
  dispose(): void {
    this.closed = true;
    this.signal.removeEventListener('abort', this.onAbort);
    this.detachDrain();
  }

  private waitDrain(): Promise<void> {
    if (this.waiting) return this.waiting;
    this.waiting = new Promise<void>((resolve) => {
      const finish = (): void => {
        if (this.finishWait !== finish) return;
        this.detachDrain();
        this.waiting = undefined;
        resolve();
      };
      this.finishWait = finish;
      this.raw.once('drain', finish);
      this.raw.once('close', finish);
      this.signal.addEventListener('abort', finish, { once: true });
      if (this.aborted) finish();
    });
    return this.waiting;
  }

  private detachDrain(): void {
    const finish = this.finishWait;
    if (!finish) return;
    this.raw.off('drain', finish);
    this.raw.off('close', finish);
    this.signal.removeEventListener('abort', finish);
    this.finishWait = undefined;
  }
}

const ChatRequestSchema = z
  .object({
    model: z.string().max(200).optional(),
    messages: z
      .array(
        z.object({
          role: z.enum(['system', 'user', 'assistant', 'tool']),
          content: z.unknown().optional(),
          name: z.string().optional(),
          tool_call_id: z.string().optional(),
          tool_calls: z.array(z.unknown()).optional(),
        }),
      )
      .min(1),
    stream: z.boolean().optional(),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.number().int().min(1).max(200_000).optional(),
    tools: z.array(z.unknown()).optional(),
  })
  .passthrough();

const EmbeddingRequestSchema = z.object({
  model: z.string().max(200).optional(),
  input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(256)]),
});

export interface GatewayRoutesDeps {
  /** 懒取 gateway：避免 /health 等基础路由在启动时就打开数据库/主密钥。 */
  gateway: () => ChatGateway;
  /** 可选路由：配置了就按 `agentId/taskType` 选模型并沿 fallback 降级；未配置时保持旧行为。 */
  router?: () => ModelRouter | undefined;
  /** 测试注入：embeddings 转发用。 */
  fetchImpl?: typeof fetch;
  /** TAN-11053 返修：设备绑定连接的真实上游代理。 */
  deviceProxy?: (
    deviceId: string,
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => Promise<Response>;
  /** 从已验证的身份解析团队、连接和设备共用的范围，授权失败时抛错。 */
  scope?: (request: FastifyRequest) => { teamId: string | null; ownerKey: string; deviceId: string | null };
  /** TAN-11043：可选 Responses 事件探针（审计/测试），不改变 SSE 输出内容。 */
  onResponsesEvent?: (event: unknown) => void;
  /**
   * TAN-11096：团队预算入口守卫。由 app 从可信上下文解析归属；
   * 未注入时保持旧行为（无团队预算判断）。
   */
  budgetGuard?: (teamId: string) => {
    allowed: boolean;
    message?: string;
  };
  /**
   * TAN-10096：按 agentId 选择智能体（校验存在/启用，并用其 modelRef 作为默认模型）。
   * 由 app 注入真实 DB 查询；未注入时视为未启用智能体路由。
   */
  agent?: (id: string) => {
    id: string;
    name: string;
    adapterType: string;
    enabled: boolean;
    modelRef: string | null;
  } | null;
}

/** 粗略估算输入 token（4 字符 ≈ 1 token），用于路由上下文/预算判断。 */
function estimateTokens(body: ChatCompletionRequest): number {
  const text = body.messages
    .map((message) => (typeof message.content === 'string' ? message.content : ''))
    .join('\n');
  return Math.max(1, Math.ceil(text.length / 4));
}

/** usage 归属上下文：run/agent/project 从请求头透传（可空）。 */
function usageContext(request: FastifyRequest): UsageContext {
  const pick = (name: string): string | undefined =>
    typeof request.headers[name] === 'string' && request.headers[name]
      ? (request.headers[name] as string)
      : undefined;
  return {
    ...(pick('x-daex-run-id') ? { runId: pick('x-daex-run-id') as string } : {}),
    ...(pick('x-daex-agent-id') ? { agentId: pick('x-daex-agent-id') as string } : {}),
    ...(pick('x-daex-project-id') ? { projectId: pick('x-daex-project-id') as string } : {}),
    // TAN-11095 返修：x-request-id 是允许业务方复用的追踪值，不能当写入幂等键。
    // 每次实际网关请求只在服务端生成内部 ID；流式事件与 fallback 共用同一个 ctx，因此共用该 ID。
    requestId: `gw-${randomUUID()}`,
  };
}

/** 在路由计划和 SSE 响应开始之前核对实际连接，再检查同一范围的预算。 */
function prepareGatewayRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: GatewayRoutesDeps,
  checkBudget: boolean,
): { ctx: UsageContext; provider: string | undefined } | null {
  const scope = deps.scope?.(request);
  const ctx = usageContext(request);
  if (scope) {
    ctx.deviceId = scope.deviceId;
    ctx.teamId = scope.teamId;
  }
  let provider = (request.query as { provider?: string } | undefined)?.provider;
  const header = request.headers['x-daex-connection'];
  if (header !== undefined) {
    if (typeof header !== 'string' || !header.trim()) throw appError('FORBIDDEN', '连接范围无效');
    if (!scope) throw appError('VALIDATION_ERROR', '服务端未启用连接路由');
    provider = header.trim();
    try {
      deps.gateway().requireConnection(provider, scope.ownerKey, scope.deviceId);
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      reply.status(error.status).send(error.toJSON());
      return null;
    }
    ctx.ownerKey = scope.ownerKey;
  }

  const decision = checkBudget && ctx.teamId ? deps.budgetGuard?.(ctx.teamId) : undefined;
  if (decision && !decision.allowed) {
    reply.status(402).send(
      openAiErrorPayload('BUDGET_EXCEEDED', decision.message ?? '团队预算已耗尽', {
        type: 'invalid_request_error',
      }),
    );
    return null;
  }
  return { ctx, provider };
}

function routeRequest(request: { headers: Record<string, unknown> }, body: ChatCompletionRequest): RouteRequest {
  const agentId = typeof request.headers['x-daex-agent-id'] === 'string' ? request.headers['x-daex-agent-id'] : undefined;
  const taskType =
    typeof request.headers['x-daex-task-type'] === 'string' ? request.headers['x-daex-task-type'] : undefined;
  return {
    ...(agentId ? { agentId } : {}),
    ...(taskType ? { taskType } : {}),
    estimatedInputTokens: estimateTokens(body),
    maxOutputTokens: body.max_tokens ?? 1024,
  };
}

function routingErrorReply(reply: { status: (code: number) => { send: (body: unknown) => unknown } }, error: RoutingError) {
  const status = error.code === 'BUDGET_EXCEEDED' ? 402 : error.code === 'NO_MODEL_FITS' ? 422 : 400;
  return reply.status(status).send(
    openAiErrorPayload(error.code, error.message, {
      type: 'invalid_request_error',
      ...(error.details ? { details: error.details } : {}),
    }),
  );
}

/**
 * OpenAI 兼容入口。
 *
 * - `POST /v1/chat/completions`：stream=false 返回 JSON，stream=true 返回 SSE；
 *   配置了 `router` 时**先 plan（预算/上下文检查）再按 provider/model 调 gateway**，
 *   429/网络/上游失败自动沿 fallback 链降级，并在响应头标注实际模型与是否降级。
 * - `GET /v1/models`：已配置 provider 的模型清单。
 *
 * 鉴权沿用控制台的 `x-daex-token`（registerAuth 已全局注册），不额外引入第二套 token。
 */
export function registerGatewayRoutes(app: FastifyInstance, deps: GatewayRoutesDeps): void {
  app.get('/v1/models', async () => ({
    object: 'list',
    data: deps.gateway().listModels(),
  }));

  // TAN-11043：Responses API 是无状态 POST；WebSocket / 会话续接明确不支持。
  let responsesGatewayInstance: ResponsesGateway | undefined;
  const getResponsesGateway = (): ResponsesGateway =>
    (responsesGatewayInstance ??= new ResponsesGateway(deps.gateway()));

  app.get('/v1/responses', async (_request, reply) =>
    reply
      .status(405)
      .header('allow', 'POST')
      .header('x-daex-responses-websocket', 'unsupported')
      .header('x-daex-responses-contract', RESPONSES_CONTRACT_VERSION)
      .send(
        openAiErrorPayload(
          'unsupported',
          'WebSocket / 有状态 Responses 会话不支持：请使用 POST /v1/responses，在 input 中携带完整历史并设置 store=false',
          { type: 'invalid_request_error' },
        ),
      ),
  );

  app.post('/v1/responses', async (request, reply) => {
    let body: NormalizedResponsesRequest;
    try {
      body = normalizeResponsesRequest(request.body ?? {});
    } catch (error) {
      if (error instanceof ResponsesRequestError) {
        return reply.status(error.status).send(
          openAiErrorPayload(error.code, error.message, { param: error.param }),
        );
      }
      throw error;
    }

    const degradedHeader = body.degraded.map((item) => encodeURIComponent(item)).join(',');
    const setResponsesHeaders = (target: {
      header: (name: string, value: string) => unknown;
    }): void => {
      void target.header('x-daex-responses-contract', RESPONSES_CONTRACT_VERSION);
      void target.header('x-daex-responses-store', 'false');
      void target.header('x-daex-responses-mode', 'translated-chat-completions');
      if (degradedHeader) void target.header('x-daex-responses-degraded', degradedHeader);
    };
    setResponsesHeaders(reply);

    // 与 Chat Completions 共用 agent 校验：存在/启用/默认模型与响应头一致。
    const headerAgentId =
      typeof request.headers['x-daex-agent-id'] === 'string' ? request.headers['x-daex-agent-id'] : '';
    if (headerAgentId) {
      if (!deps.agent) throw appError('VALIDATION_ERROR', '服务端未启用智能体路由');
      const agent = deps.agent(headerAgentId);
      if (!agent) throw appError('NOT_FOUND', `智能体不存在：${headerAgentId}`);
      if (!agent.enabled) throw appError('CONFLICT', `智能体已停用：${agent.name}`);
      void reply.header('x-daex-agent', agent.id);
      void reply.header('x-daex-agent-adapter', agent.adapterType);
      if (!body.chat.model && agent.modelRef) {
        body.chat.model = agent.modelRef;
      }
    }

    const scope = prepareGatewayRequest(request, reply, deps, true);
    if (!scope) return reply;
    const { ctx, provider: effectiveProvider } = scope;
    const responsesGateway = getResponsesGateway();
    const router = deps.router?.();
    // 与 Chat Completions 相同：无规则或显式连接时保持直连；有规则时遵循主备/预算/选定模型。
    const routingActive = !ctx.ownerKey && Boolean(router?.hasRules());

    if (!body.stream) {
      try {
        const routed =
          router && routingActive
            ? await router.execute(routeRequest(request, body.chat), async (target) =>
                responsesGateway.complete(
                  { ...body, chat: { ...body.chat, model: target.model } },
                  target.provider,
                  ctx,
                ),
              )
            : undefined;
        const result: ResponsesResult = routed
          ? routed.value
          : await responsesGateway.complete(body, effectiveProvider, ctx);
        void reply.header('x-daex-provider', routed?.provider ?? result.provider);
        void reply.header('x-daex-attempts', String(routed ? routed.attempts.length + 1 : result.attempts));
        if (routed) {
          void reply.header('x-daex-model', routed.model);
          void reply.header('x-daex-fallback', String(routed.usedFallback));
          void reply.header('x-daex-routing-rule', routed.plan.ruleId);
        }
        void reply.header('x-daex-responses-status', result.response.status);
        return result.response;
      } catch (error) {
        if (error instanceof RoutingError) return routingErrorReply(reply, error);
        if (error instanceof GatewayError) {
          // 上游 403 与 401 区分返回；既有 Chat Completions 归一化不改。
          const status = error.code === 'auth' && error.message.includes('403') ? 403 : error.status;
          return reply.status(status).send(error.toJSON());
        }
        throw error;
      }
    }

    let chain: Array<{ provider: string; model: string }>;
    let ruleId = 'direct';
    if (router && routingActive) {
      try {
        const plan = router.plan(routeRequest(request, body.chat));
        chain = plan.chain.map((target) => ({ provider: target.provider, model: target.model }));
        ruleId = plan.ruleId;
      } catch (error) {
        if (error instanceof RoutingError) return routingErrorReply(reply, error);
        throw error;
      }
    } else {
      chain = [
        {
          provider: effectiveProvider ?? '',
          model: body.chat.model ?? '',
        },
      ];
    }

    reply.hijack();
    const signal = toAbortSignal(request.raw, reply.raw);
    const writer = new SseBackpressureWriter(reply.raw, signal);
    let started = false;
    let doneWritten = false;
    const buffered: unknown[] = [];
    let active = {
      provider: chain[0]?.provider ?? '',
      model: chain[0]?.model ?? body.chat.model ?? '',
      fallback: false,
    };

    const writeRaw = async (event: unknown): Promise<boolean> =>
      writer.write(`data: ${JSON.stringify(event)}\n\n`);
    // created/in_progress/error/failed 先暂存：首块内容到达前失败可沿 router 的 fallback 链换模型，
    // 不把失败尝试的 response.id 或 error/failed 事件泄漏给客户端。
    const isProvisional = (event: unknown): boolean => {
      const type = (event as { type?: unknown } | null)?.type;
      return (
        type === 'response.created' ||
        type === 'response.in_progress' ||
        type === 'response.error' ||
        type === 'response.failed'
      );
    };
    const startStream = async (): Promise<void> => {
      if (started) return;
      started = true;
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-daex-responses-contract': RESPONSES_CONTRACT_VERSION,
        'x-daex-responses-store': 'false',
        'x-daex-responses-mode': 'translated-chat-completions',
        ...(degradedHeader ? { 'x-daex-responses-degraded': degradedHeader } : {}),
        'x-daex-provider': active.provider,
        'x-daex-model': active.model,
        'x-daex-fallback': String(active.fallback),
        'x-daex-routing-rule': ruleId,
      });
      // 逐帧等待背压，不让暂存的多帧在一个网络块内绕过背压。
      for (const pending of buffered.splice(0)) {
        if (!(await writeRaw(pending))) break;
      }
    };
    const writeEvent = async (event: unknown): Promise<void> => {
      deps.onResponsesEvent?.(event);
      if (writer.aborted) return;
      if (!started) {
        buffered.push(event);
        if (!isProvisional(event)) await startStream();
        return;
      }
      await writeRaw(event);
    };
    const writeDone = async (): Promise<void> => {
      if (doneWritten || writer.aborted) return;
      doneWritten = true;
      await writer.write('data: [DONE]\n\n');
    };
    const writeError = async (error: unknown): Promise<void> => {
      const info = gatewayErrorInfo(error);
      const payload =
        error instanceof GatewayError
          ? error.toJSON()
          : openAiErrorPayload(info.code, info.message, { type: 'api_error' });
      await startStream();
      await writeRaw(payload);
    };

    try {
      for (const [index, target] of chain.entries()) {
        // 下游已断开：不再尝试下一上游，也不重复记账。
        if (signal.aborted) break;
        active = { provider: target.provider, model: target.model, fallback: index > 0 };
        buffered.length = 0;
        let result;
        try {
          result = await responsesGateway.stream(body, writeEvent, {
            ...(target.provider ? { provider: target.provider } : {}),
            signal,
            meta: ctx,
            model: target.model || body.chat.model || undefined,
          });
        } catch (error) {
          if (writer.aborted) break;
          await writeError(error);
          break;
        }
        if (writer.aborted) break;
        const canFallback = index < chain.length - 1;
        // 与 Chat 流式一致：只在首块内容前失败且非鉴权错误时降级。
        if (!started && result.status === 'failed' && canFallback && result.error?.code !== 'auth') {
          continue;
        }
        await startStream();
        void reply.header('x-daex-responses-status', result.status);
        await writeDone();
        return reply;
      }
    } finally {
      await writeDone();
      writer.dispose();
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    }
  });

  app.post('/v1/embeddings', async (request, reply) => {
    const parsed = EmbeddingRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const details = parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
      throw appError('VALIDATION_ERROR', '请求参数校验失败', details);
    }
    const inputs = Array.isArray(parsed.data.input) ? parsed.data.input : [parsed.data.input];
    const scope = prepareGatewayRequest(request, reply, deps, false);
    if (!scope) return reply;
    const requestedModel = parsed.data.model;
    let resolved;
    try {
      resolved = deps
        .gateway()
        .resolveProvider(
          scope.provider,
          scope.ctx.ownerKey ?? undefined,
          scope.ctx.deviceId,
        );
    } catch (error) {
      if (error instanceof GatewayError) return reply.status(error.status).send(error.toJSON());
      throw error;
    }
    const model = requestedModel
      ? (resolved.modelAliases?.[requestedModel] ?? requestedModel)
      : resolved.model;
    const deviceId = resolved.deviceId;
    const proxy = deps.deviceProxy;
    if (deviceId && !proxy) {
      const error = new GatewayError('upstream', '设备模型隧道不可用', { status: 503 });
      return reply.status(error.status).send(error.toJSON());
    }
    const fetchImpl: typeof fetch = deviceId && proxy
      ? (input, init) => proxy(deviceId, input, init)
      : (deps.fetchImpl ?? fetch);
    const res = await fetchImpl(joinUpstreamUrl(resolved.baseUrl, 'embeddings'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(isNoKeyCredential(resolved.apiKey) ? {} : { authorization: `Bearer ${resolved.apiKey}` }),
      },
      body: JSON.stringify({ model, input: inputs }),
    });
    const text = await res.text();
    if (!res.ok) {
      return reply.status(res.status).send(
        openAiErrorPayload(res.status === 429 ? 'rate_limit' : 'upstream', text.slice(0, 500), {
          type: res.status === 429 ? 'rate_limit_error' : 'api_error',
          provider: resolved.provider,
        }),
      );
    }
    const payload = JSON.parse(text) as { data?: Array<{ embedding?: number[] }>; model?: string };
    const data = (payload.data ?? []).map((item, index) => ({
      object: 'embedding' as const,
      index,
      embedding: item.embedding ?? [],
    }));
    void reply.header('x-daex-provider', resolved.provider);
    return {
      object: 'list',
      model: payload.model ?? model,
      data,
      usage: { prompt_tokens: 0, total_tokens: 0 },
    };
  });
  app.post('/v1/chat/completions', async (request, reply) => {
    const parsed = ChatRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      return reply.status(400).send(
        openAiErrorPayload('VALIDATION_ERROR', '请求参数校验失败', { details }),
      );
    }

    let body: ChatCompletionRequest;
    try {
      body = normalizeChatRequest(parsed.data as unknown as ChatCompletionRequest);
    } catch (error) {
      if (error instanceof UnsupportedMessageError) {
        return reply.status(400).send(
          openAiErrorPayload('VALIDATION_ERROR', error.message, { param: error.path }),
        );
      }
      throw error;
    }
    // TAN-10096：agentId 进入真实请求（body 或 x-daex-agent-id 头）。
    // 服务端校验智能体存在且启用，注入其默认模型，并回写响应头供前端/审计确认。
    const headerAgentId =
      typeof request.headers['x-daex-agent-id'] === 'string' ? request.headers['x-daex-agent-id'] : '';
    const bodyAgentId = (body as unknown as { agentId?: unknown }).agentId;
    const requestedAgentId =
      typeof bodyAgentId === 'string' && bodyAgentId.trim() ? bodyAgentId.trim() : headerAgentId.trim();
    if (requestedAgentId) {
      if (!deps.agent) throw appError('VALIDATION_ERROR', '服务端未启用智能体路由');
      const agent = deps.agent(requestedAgentId);
      if (!agent) throw appError('NOT_FOUND', `智能体不存在：${requestedAgentId}`);
      if (!agent.enabled) throw appError('CONFLICT', `智能体已停用：${agent.name}`);
      void reply.header('x-daex-agent', agent.id);
      void reply.header('x-daex-agent-adapter', agent.adapterType);
      if (!body.model && agent.modelRef) body.model = agent.modelRef;
    }
    const scope = prepareGatewayRequest(request, reply, deps, true);
    if (!scope) return reply;
    const { ctx, provider: effectiveProvider } = scope;
    const router = deps.router?.();
    // 无路由规则或显式指定连接时 bypass 路由器，保持网关原有直连行为。
    const routingActive = !ctx.ownerKey && Boolean(router?.hasRules());

    if (body.stream !== true) {
      // ---- 非流式：路由 + 降级 ----
      if (!router || !routingActive) {
        try {
          const { response, attempts, provider: used } = await deps.gateway().complete(
            body,
            effectiveProvider,
            ctx,
          );
          void reply.header('x-daex-provider', used);
          void reply.header('x-daex-attempts', String(attempts));
          return response;
        } catch (error) {
          if (error instanceof GatewayError) return reply.status(error.status).send(error.toJSON());
          throw error;
        }
      }

      try {
        const result = await router.execute(routeRequest(request, body), async (target) =>
          deps.gateway().complete(
            { ...body, model: target.model },
            target.provider,
            ctx,
          ),
        );
        void reply.header('x-daex-provider', result.provider);
        void reply.header('x-daex-model', result.model);
        void reply.header('x-daex-fallback', String(result.usedFallback));
        void reply.header('x-daex-attempts', String(result.attempts.length + 1));
        void reply.header('x-daex-routing-rule', result.plan.ruleId);
        return result.value.response;
      } catch (error) {
        if (error instanceof RoutingError) return routingErrorReply(reply, error);
        if (error instanceof GatewayError) {
          return reply.status(error.status).send(error.toJSON());
        }
        throw error;
      }
    }

    // ---- 流式：先 plan（预算/上下文），再按链尝试；第一块到达前失败可继续 fallback ----
    let chain: Array<{ provider: string; model: string }>;
    let ruleId = 'direct';
    if (router && routingActive) {
      try {
        const plan = router.plan(routeRequest(request, body));
        chain = plan.chain.map((target) => ({ provider: target.provider, model: target.model }));
        ruleId = plan.ruleId;
      } catch (error) {
        if (error instanceof RoutingError) return routingErrorReply(reply, error);
        throw error;
      }
    } else {
      chain = effectiveProvider
        ? [{ provider: effectiveProvider, model: body.model ?? '' }]
        : [{ provider: '', model: body.model ?? '' }];
    }

    reply.hijack();
    const signal = toAbortSignal(request.raw, reply.raw);
    const writer = new SseBackpressureWriter(reply.raw, signal);
    let started = false;
    const buffered: unknown[] = [];

    const startStream = async (provider: string, model: string, usedFallback: boolean): Promise<void> => {
      if (started) return;
      started = true;
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-daex-provider': provider,
        'x-daex-model': model,
        'x-daex-fallback': String(usedFallback),
        'x-daex-routing-rule': ruleId,
      });
      // 逐帧等待背压，不让暂存的多帧在一个网络块内绕过背压。
      for (const chunk of buffered.splice(0)) {
        if (!(await writer.write(`data: ${JSON.stringify(chunk)}\n\n`))) break;
      }
    };

    const writeError = async (error: unknown): Promise<void> => {
      const payload =
        error instanceof GatewayError
          ? error.toJSON()
          : openAiErrorPayload('upstream', error instanceof Error ? error.message : '上游失败', {
              type: 'api_error',
            });
      if (!started) {
        started = true;
        reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      }
      await writer.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      for (const [index, target] of chain.entries()) {
        // 下游已断开：不再尝试下一上游，也不重复记账。
        if (signal.aborted) break;
        try {
          await deps.gateway().stream(
            { ...body, ...(target.model ? { model: target.model } : {}) },
            async (chunk) => {
              if (writer.aborted) return;
              if (!started) {
                buffered.push(chunk);
                if (buffered.length === 1) await startStream(target.provider, target.model, index > 0);
              } else {
                await writer.write(`data: ${JSON.stringify(chunk)}\n\n`);
              }
            },
            {
              ...(target.provider ? { provider: target.provider } : {}),
              signal,
              meta: ctx,
            },
          );
          // 等待背压期间下游断开：不写 [DONE]、不降级。
          if (writer.aborted) break;
          if (!started) await startStream(target.provider, target.model, index > 0);
          await writer.write('data: [DONE]\n\n');
          return reply;
        } catch (error) {
          // 断开造成的上游错误：不写错误帧、不切换上游。
          if (writer.aborted) break;
          if (started) {
            await writeError(error);
            return reply;
          }
          // 还没输出任何数据：继续下一个 fallback
          if (index === chain.length - 1) {
            await writeError(error);
            return reply;
          }
        }
      }
      return reply;
    } finally {
      writer.dispose();
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    }
  });
}

/** 客户端断开（含浏览器关闭标签）时触发 abort；不能监听 request close（POST 读完即触发）。 */
function toAbortSignal(raw: IncomingMessage, response: ServerResponse): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => {
    if (!response.writableEnded) controller.abort();
  };
  raw.once('aborted', abort);
  response.once('close', abort);
  return controller.signal;
}
