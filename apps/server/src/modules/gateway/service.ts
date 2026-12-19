import { randomUUID } from 'node:crypto';
import type { ProviderSettings } from '../providers/settingsStore.ts';
import { SecretVaultError } from '../secrets/vault.ts';
import { validateUpstreamBaseUrl } from '../../lib/upstream-url.ts';
import {
  detectFamily,
  GatewayError,
  type ChatCompletionChunk,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type Usage,
} from './types.ts';
import { networkError, normalizeError, translatorFor } from './translate/index.ts';
import { withRetry } from './retry.ts';
import { createStreamChunkState, normalizeChatRequest, normalizeStreamChunk } from './normalize.ts';

/** 默认非流式/单次请求超时。上游连上但不返回时靠它兜底，避免无限挂起。 */
export const DEFAULT_TIMEOUT_MS = 120_000;
/** 流式空闲超时：两个 chunk 之间超过这个时间没有数据即判定上游挂死。 */
export const DEFAULT_STREAM_IDLE_MS = 60_000;

/** TAN-11040：连接记录只读视图；作用域由调用方从 JWT/团队头推导。 */
export interface GatewayConnection {
  id: string;
  name: string;
  protocol: string;
  baseUrl: string;
  /** 非空表示回环地址属于该设备；网关必须经隧道访问，不能在服务端本机请求。 */
  deviceId: string | null;
  credentialRef: string;
  modelAliases: Record<string, string>;
  enabled: boolean;
}

/** 网关依赖：provider 设置（M4-1）、密钥保险库（M4-2）、可注入的 fetch 与时钟。 */
export interface GatewayDeps {
  settings: {
    list(): ProviderSettings[];
    get(provider: string): ProviderSettings | undefined;
  };
  vault: {
    list(provider?: string): Array<{ id: string; provider: string }>;
    resolve(id: string): string;
  };
  /** 可选连接源：未注入或 ownerKey 为空时完全保持旧 provider 行为。 */
  connections?: {
    list(ownerKey: string): GatewayConnection[];
    resolve(ownerKey: string, connection: GatewayConnection): string;
  };
  fetchImpl?: typeof fetch;
  /** TAN-11053 返修：设备原生上游代理；只对 deviceId 非空的连接使用。 */
  deviceProxy?: (
    deviceId: string,
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** 单次请求超时（含响应体读取）；缺省 120s。 */
  timeoutMs?: number;
  /** 流式空闲超时（相邻 chunk 间隔）；缺省 60s，且不超过 timeoutMs。 */
  streamIdleMs?: number;
  onUsage?: (record: UsageRecord) => void;
  onRetry?: (info: { provider: string; attempt: number; delayMs: number; code: string }) => void;
}

export interface UsageRecord {
  provider: string;
  /** 旧 `model` 列沿用原语义（上游回读优先、缺则回退请求模型），保持价格/汇总行为不变。 */
  model: string;
  usage: Usage;
  stream: boolean;
  createdAt: string;
  /** 调用方上下文：run 编排 / 智能体 / 项目（可空）。 */
  runId?: string | null;
  agentId?: string | null;
  projectId?: string | null;
  /** TAN-11095：仅服务端生成的用量幂等键（HTTP 侧由 v1 路由生成并贯穿流式/fallback；直连时为网关生成 ID）。 */
  requestId?: string;
  /** TAN-11095：请求模型别名；无别名/未知为 null（0/空串不混用）。 */
  modelAlias?: string | null;
  /** TAN-11095：已解析模型（实际发给上游的那个）。 */
  resolvedModel?: string | null;
  /** TAN-11095：上游确认模型；无回读为 null，不回退成已解析模型。 */
  upstreamModel?: string | null;
  /** TAN-11095：可信上下文解析出的连接 ID；仅本地审计，不进公开查询。 */
  connectionId?: string | null;
  /** TAN-11095：网关侧实测耗时（毫秒）。 */
  latencyMs?: number | null;
  /** TAN-11096：服务端可信上下文解析出的团队预算归属；NULL/缺省为无归属。 */
  teamId?: string | null;
}

/** 调用方上下文，用于把 usage 归属到 run/agent/project。 */
export interface UsageContext {
  runId?: string | null;
  agentId?: string | null;
  projectId?: string | null;
  /** TAN-11040：`x-daex-connection` 请求的连接作用域（不写入 usage 表）。 */
  ownerKey?: string | null;
  /** TAN-11053 返修：服务端从可信凭证推导的发起设备 ID。 */
  deviceId?: string | null;
  /** TAN-11095：仅服务端生成的用量幂等键；不得使用可复用的 x-request-id 追踪值。 */
  requestId?: string | null;
  /** TAN-11096：服务端从登录团队/已授权连接/可信设备解析的预算归属。 */
  teamId?: string | null;
}

export interface ResolvedProvider {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  /** 非空时上游在设备本机，fetch 必须走设备隧道。 */
  deviceId?: string | null;
  /** 连接模型别名；旧 provider 配置为空对象。 */
  modelAliases?: Record<string, string>;
  /** TAN-11095：可信连接作用域下真正选中的连接 ID；provider 配置路径为空。 */
  connectionId?: string | null;
}

/** 连接模型别名 → 上游模型名；旧 provider 配置没有别名时原样透传。 */
function upstreamModel(resolved: ResolvedProvider, requested: string | undefined): string {
  if (!requested) return resolved.model;
  return resolved.modelAliases?.[requested] ?? requested;
}

/**
 * TAN-11095：请求模型别名只在「请求值确实是连接别名键」时记录。
 * 未选连接、直接给上游模型名或别名不存在 → null（未知），不能把模型名伪装成别名。
 */
function requestedAlias(resolved: ResolvedProvider, requested: string | undefined): string | null {
  if (!requested || !resolved.modelAliases) return null;
  return Object.prototype.hasOwnProperty.call(resolved.modelAliases, requested) ? requested : null;
}

/**
 * 统一模型网关。
 *
 * 职责边界：解析 provider/key → 翻译请求 → 带重试+超时调用 → 归一成 OpenAI 形状。
 * 不做计费扣款（M4-5），只通过 `onUsage` 把 usage 交出去。
 */
export class ChatGateway {
  private readonly deps: GatewayDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly streamIdleMs: number;

  constructor(deps: GatewayDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => new Date());
    this.timeoutMs = Math.max(1, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.streamIdleMs = Math.max(1, Math.min(deps.streamIdleMs ?? DEFAULT_STREAM_IDLE_MS, this.timeoutMs));
  }

  listModels(): Array<{ id: string; object: 'model'; owned_by: string; created: number }> {
    const created = Math.floor(this.now().getTime() / 1000);
    const out: Array<{ id: string; object: 'model'; owned_by: string; created: number }> = [];
    const seen = new Set<string>();
    for (const settings of this.deps.settings.list()) {
      if (!settings.model || seen.has(settings.model)) continue;
      seen.add(settings.model);
      out.push({ id: settings.model, object: 'model', owned_by: settings.provider, created });
    }
    return out;
  }

  /** 显式连接必须命中已授权作用域，并与发起设备的实际绑定一致。 */
  requireConnection(requestedProvider: string, ownerKey: string, requestDeviceId?: string | null): GatewayConnection {
    const connections = this.deps.connections?.list(ownerKey) ?? [];
    const connection =
      connections.find((item) => item.id === requestedProvider || item.name === requestedProvider) ??
      connections.find((item) => Object.prototype.hasOwnProperty.call(item.modelAliases, requestedProvider));
    if (!connection) throw new GatewayError('auth', '连接不存在或不属于当前团队或个人范围', { status: 403 });
    if (connection.deviceId && requestDeviceId !== connection.deviceId) {
      throw new GatewayError('auth', '该连接绑定了设备，只能由绑定设备使用', {
        status: 403,
        provider: connection.protocol,
      });
    }
    return connection;
  }

  resolveProvider(
    requestedProvider?: string,
    ownerKey?: string,
    requestDeviceId?: string | null,
  ): ResolvedProvider {
    // TAN-11040：显式指定连接时优先走连接记录；未指定则完全保持旧配置行为。
    if (ownerKey && requestedProvider) {
      const connection = this.requireConnection(requestedProvider, ownerKey, requestDeviceId);
      if (!connection.enabled) {
        throw new GatewayError('upstream', `连接 ${connection.name} 已停用`, {
          status: 409,
          provider: connection.protocol,
        });
      }
      const checked = validateUpstreamBaseUrl(connection.baseUrl);
      if (!checked.ok || !checked.root) {
        throw new GatewayError('upstream', checked.message ?? '连接地址不合法', {
          status: 400,
          provider: connection.protocol,
        });
      }
      let apiKey: string;
      try {
        // requireConnection 只从已配置的连接源返回记录。
        apiKey = this.deps.connections!.resolve(ownerKey, connection);
      } catch (error) {
        if (error instanceof SecretVaultError || (error as { code?: string })?.code === 'NOT_FOUND') {
          throw new GatewayError('auth', `连接 ${connection.name} 的凭据不可用`, {
            status: 401,
            provider: connection.protocol,
          });
        }
        throw error;
      }
      return {
        provider: connection.protocol,
        baseUrl: checked.root,
        deviceId: connection.deviceId,
        model: connection.modelAliases[requestedProvider] ?? Object.values(connection.modelAliases)[0] ?? '',
        apiKey,
        modelAliases: connection.modelAliases,
        // TAN-11095：只从可信 ownerKey 命中的连接对象取标识，不读请求体/不可信头。
        connectionId: connection.id,
      };
    }

    const settings = this.deps.settings.list();
    if (settings.length === 0) {
      throw new GatewayError('upstream', '尚未配置任何模型 provider，请先在设置里添加并测试连接', {
        status: 503,
        retryable: false,
      });
    }

    const chosen =
      (requestedProvider ? this.deps.settings.get(requestedProvider) : undefined) ??
      settings.find((s) => s.isDefault) ??
      settings[0];

    if (!chosen) {
      throw new GatewayError('upstream', '未找到可用的 provider', { status: 503 });
    }
    if (!chosen.baseUrl.trim()) {
      throw new GatewayError('upstream', `provider ${chosen.provider} 缺少 baseUrl`, {
        status: 503,
        provider: chosen.provider,
      });
    }

    const key = this.deps.vault.list(chosen.provider)[0];
    if (!key) {
      throw new GatewayError('auth', `provider ${chosen.provider} 没有可用的 API Key`, {
        status: 401,
        provider: chosen.provider,
      });
    }

    return {
      provider: chosen.provider,
      baseUrl: chosen.baseUrl,
      model: chosen.model,
      apiKey: this.deps.vault.resolve(key.id),
    };
  }

  /** 非流式：带重试与超时，返回 OpenAI 形状。 */
  async complete(
    request: ChatCompletionRequest,
    providerName?: string,
    meta?: UsageContext,
  ): Promise<{ response: ChatCompletionResponse; attempts: number; provider: string }> {
    const normalizedRequest = normalizeChatRequest(request);
    const resolved = this.resolveProvider(
      providerName,
      meta?.ownerKey ?? undefined,
      meta?.deviceId ?? undefined,
    );
    const translator = translatorFor(detectFamily(resolved.provider));
    const id = `chatcmpl-${randomUUID()}`;
    const startedMs = this.now().getTime();
    const created = Math.floor(startedMs / 1000);
    const model = upstreamModel(resolved, normalizedRequest.model);

    const upstream = translator.buildRequest({
      baseUrl: resolved.baseUrl,
      apiKey: resolved.apiKey,
      model,
      request: normalizedRequest,
    });

    const outcome = await withRetry(
      () =>
        this.postJson(
          upstream.url,
          upstream.headers,
          upstream.body,
          resolved.provider,
          this.upstreamFetch(resolved),
        ),
      {
        ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
        onRetry: (info) =>
          this.deps.onRetry?.({
            provider: resolved.provider,
            attempt: info.attempt,
            delayMs: info.delayMs,
            code: info.error.code,
          }),
      },
    );

    const parsed = translator.parseResponse(outcome.value, {
      model,
      id,
      created,
    });
    this.deps.onUsage?.({
      ...(meta
        ? {
            runId: meta.runId ?? null,
            agentId: meta.agentId ?? null,
            projectId: meta.projectId ?? null,
            teamId: meta.teamId ?? null,
          }
        : {}),
      provider: resolved.provider,
      // 旧 model 列保持原语义（价格/汇总不变）；新列分别记录已解析与上游确认模型。
      model: parsed.model,
      usage: parsed.usage,
      stream: false,
      createdAt: this.now().toISOString(),
      requestId: meta?.requestId || id,
      modelAlias: requestedAlias(resolved, normalizedRequest.model),
      resolvedModel: model,
      upstreamModel: parsed.upstreamModel ?? null,
      connectionId: resolved.connectionId ?? null,
      latencyMs: Math.max(0, this.now().getTime() - startedMs),
    });
    return { response: parsed, attempts: outcome.attempts, provider: resolved.provider };
  }

  /** 设备绑定连接走隧道代理，其余连接保持原有 fetch 行为。 */
  private upstreamFetch(resolved: ResolvedProvider): typeof fetch {
    if (!resolved.deviceId) return this.fetchImpl;
    const deviceId = resolved.deviceId;
    const proxy = this.deps.deviceProxy;
    if (!proxy) {
      throw new GatewayError('upstream', '设备模型隧道不可用', { status: 503 });
    }
    return (input: Parameters<typeof fetch>[0], init?: RequestInit) => proxy(deviceId, input, init);
  }

  /**
   * 一次性完成 fetch + 读取响应体，整体受 timeoutMs 约束。
   *
   * 用 Promise.race 而不是只依赖 AbortSignal：注入的 fetch（测试/某些 polyfill）
   * 可能不响应 abort，race 能保证「永不 resolve」也一定在 deadline 抛错。
   */
  private async postJson(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    provider: string,
    fetchImpl: typeof fetch = this.fetchImpl,
  ): Promise<unknown> {
    return this.runWithDeadline(
      async (signal) => {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw normalizeError(response.status, text, provider);
        }
        return response.json();
      },
      {
        provider,
        timeoutMs: this.timeoutMs,
        message: `上游超时（${this.timeoutMs}ms 未返回完整响应）`,
      },
    );
  }

  /** 给一段异步操作加 deadline：超时同时 abort 并拒绝；操作正常结束则清理 timer。 */
  private runWithDeadline<T>(
    work: (signal: AbortSignal) => Promise<T>,
    options: { provider: string; timeoutMs: number; message: string },
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new GatewayError('network', options.message, {
            status: 504,
            provider: options.provider,
            retryable: true,
          }),
        );
      }, options.timeoutMs);
    });

    const task = work(controller.signal).catch((error: unknown) => {
      if (error instanceof GatewayError) throw error;
      throw networkError(error, options.provider);
    });

    return Promise.race([task, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    }) as Promise<T>;
  }

  /**
   * 流式：逐行解析上游 SSE，翻译成 OpenAI chunk 回调。
   *
   * 超时：除客户端 abort 外还有**空闲超时** —— 首字节与相邻两次读取都用 race 加 deadline，
   * 超时即 abort 并抛 network 错误（不会无限等一个不返回的上游）。
   *
   * TAN-11106：回调可返回 Promise（同步回调仍兼容）。逐行 await 回调后才继续读取，
   * 让下游 HTTP SSE 的 write() 背压能暂停上游消费；等待中客户端断开则由 options.signal 终止。
   */
  async stream(
    request: ChatCompletionRequest,
    onChunk: (chunk: ChatCompletionChunk) => void | Promise<void>,
    options: { provider?: string; signal?: AbortSignal; meta?: UsageContext } = {},
  ): Promise<{ provider: string; usage: Usage | null }> {
    const normalizedRequest = normalizeChatRequest(request);
    const resolved = this.resolveProvider(
      options.provider,
      options.meta?.ownerKey ?? undefined,
      options.meta?.deviceId ?? undefined,
    );
    const translator = translatorFor(detectFamily(resolved.provider));
    const id = `chatcmpl-${randomUUID()}`;
    const startedMs = this.now().getTime();
    const created = Math.floor(startedMs / 1000);
    const model = upstreamModel(resolved, normalizedRequest.model);
    const streamRequest: ChatCompletionRequest = { ...normalizedRequest, stream: true, model };
    const streamState = createStreamChunkState();

    const upstream = translator.buildRequest({
      baseUrl: resolved.baseUrl,
      apiKey: resolved.apiKey,
      model,
      request: streamRequest,
    });

    const controller = new AbortController();
    const onClientAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onClientAbort, { once: true });

    try {
      let response: Response;
      try {
        response = await this.raceStream(
          this.upstreamFetch(resolved)(upstream.url, {
            method: 'POST',
            headers: upstream.headers,
            body: JSON.stringify(upstream.body),
            signal: controller.signal,
          }),
          controller,
          resolved.provider,
          '上游首字节超时',
        );
      } catch (error) {
        if (options.signal?.aborted) {
          throw new GatewayError('network', '客户端已断开', { status: 499, retryable: false });
        }
        throw error;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw normalizeError(response.status, text, resolved.provider);
      }
      if (!response.body) {
        throw new GatewayError('upstream', '上游未返回流式响应体', {
          status: 502,
          provider: resolved.provider,
        });
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let usage: Usage | null = null;
      let upstreamModel: string | undefined;
      let usageRecorded = false;
      const emitLine = async (line: string): Promise<void> => {
        const parsedChunk = translator.parseStreamLine(line, {
          model,
          id,
          created,
        });
        if (!parsedChunk) return;
        const chunk = normalizeStreamChunk(parsedChunk, streamState);
        if (chunk.usage) usage = chunk.usage;
        // 终态帧的回读优先；其余帧回读作为兜底。没有回读时保持 undefined（未知）。
        if (chunk.upstreamModel && (chunk.usage || !upstreamModel)) upstreamModel = chunk.upstreamModel;
        // TAN-11106：逐行等待回调，回调内的下游背压等待会暂停这里的上游读取。
        await onChunk(chunk);
      };
      const recordUsageOnce = (finalUsage: Usage): void => {
        if (usageRecorded) return;
        usageRecorded = true;
        this.deps.onUsage?.({
          ...(options.meta
            ? {
                runId: options.meta.runId ?? null,
                agentId: options.meta.agentId ?? null,
                projectId: options.meta.projectId ?? null,
                teamId: options.meta.teamId ?? null,
              }
            : {}),
          provider: resolved.provider,
          model,
          usage: finalUsage,
          stream: true,
          createdAt: this.now().toISOString(),
          requestId: options.meta?.requestId || id,
          modelAlias: requestedAlias(resolved, normalizedRequest.model),
          resolvedModel: model,
          upstreamModel: upstreamModel ?? null,
          connectionId: resolved.connectionId ?? null,
          latencyMs: Math.max(0, this.now().getTime() - startedMs),
        });
      };

      try {
        while (true) {
          if (options.signal?.aborted) break;
          const { done, value } = await this.raceStream(
            reader.read(),
            controller,
            resolved.provider,
            '上游空闲超时',
          );
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let newlineIndex = buffer.indexOf('\n');
          while (newlineIndex >= 0) {
            const line = buffer.slice(0, newlineIndex);
            buffer = buffer.slice(newlineIndex + 1);
            await emitLine(line);
            // 回调等待 drain 期间下游可能断开：不再处理本块剩余行，也不再读取上游。
            if (options.signal?.aborted) break;
            newlineIndex = buffer.indexOf('\n');
          }
        }
        // flush 多字节字符的尾随字节；Unicode 在 chunk 边界切开时不能丢字。
        buffer += decoder.decode();
        if (buffer.trim().length > 0 && !options.signal?.aborted) await emitLine(buffer);

        if (streamState.sawToolCalls && !streamState.sawFinish && !options.signal?.aborted) {
          await onChunk({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          });
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }

      // 只有拿到终态 usage 才记账：部分流/无终态不产生 usage 行；
      // 同一终态重复通知由 usageRecorded + 数据库 request_id 唯一索引双重去重。
      if (usage) recordUsageOnce(usage);
      return { provider: resolved.provider, usage };
    } finally {
      options.signal?.removeEventListener('abort', onClientAbort);
    }
  }

  /**
   * 流式操作的 deadline。
   *
   * 用 race 而不是只 abort：注入的 fetch/自定义 ReadableStream 可能不响应 abort，
   * race 保证「不返回」也一定在 streamIdleMs 后抛错，而不是把请求挂死。
   */
  private raceStream<T>(
    promise: Promise<T>,
    controller: AbortController,
    provider: string,
    label: string,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new GatewayError('network', `${label}（${this.streamIdleMs}ms 无数据）`, {
            status: 504,
            provider,
            retryable: false,
          }),
        );
      }, this.streamIdleMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    }) as Promise<T>;
  }
}
