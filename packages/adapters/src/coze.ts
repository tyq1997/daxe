/**
 * Coze（扣子）Bot 适配器：走 OpenAPI v3，支持两种真实执行方式（TAN-11033）：
 *
 * - `stream`：`POST /v3/chat` + SSE，边生成边喂事件；
 * - `async`：`POST /v3/chat`（stream=false, auto_save_history=true）→ 轮询
 *   `GET /v3/chat/retrieve` → `GET /v3/chat/message/list` 取完整回复。
 *
 * 能力边界（与 docs/agent-integration/coze.md 一致，不要放宽）：
 * - 不读密钥库（由调用方注入 token），不写本地文件；
 * - `capabilities.toolCalls` 恒为 false：Bot 侧的插件/端插件在扣子运行，
 *   daxe 只把 function_call / tool_output 还原成 tool_call / tool_result 事件；
 *   端插件停在 requires_action 时**不代执行**，由调用方 `submitToolOutputs` 回传；
 * - 扣子失败时 HTTP 状态可能仍是 200，必须读响应体 `code`（如 4101）。
 */

import type { AgentAdapter, AgentCapabilities, AgentRunInput, AgentRunResult } from './types.ts';
import {
  parseSseStream,
  safeJson,
  COZE_DONE_FRAME,
  isCozeDoneFrame,
  type CozeSseEvent,
} from './coze-sse.ts';

export { parseSseStream, COZE_DONE_FRAME, isCozeDoneFrame, type CozeSseEvent };

export type CozeProbeStatus = 'ok' | 'unauthenticated' | 'unreachable' | 'misconfigured';

export interface CozeProbeResult {
  status: CozeProbeStatus;
  /** 可读说明（不含 token）。 */
  detail: string;
}

/** 执行方式：SSE 流式 / 非流式 + 轮询。 */
export type CozeMode = 'stream' | 'async';

export interface CozeConfig {
  /** 默认 https://api.coze.cn；自建/海外区可覆盖。 */
  apiBase?: string;
  botId: string;
  /** 由密钥库注入；为空即“未配置凭据”。 */
  token?: string;
  userId: string;
  /** 执行方式，默认 stream（保持既有行为）。 */
  mode?: CozeMode;
  /** 非流式轮询间隔（毫秒），默认 1000；文档建议 ≥1s。 */
  pollIntervalMs?: number;
  /** 单轮超时（毫秒），默认 120s。 */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 会话复用：按 run 记录 conversation_id，二次调用带上。 */
  conversationId?: string;
}

export const DEFAULT_COZE_API_BASE = 'https://api.coze.cn';
export const COZE_CHAT_ONLY = 'chat_only' as const;
export const DEFAULT_COZE_POLL_INTERVAL_MS = 1_000;

/** Coze 错误码/HTTP 状态 → 统一可判定 code。 */
export type CozeErrorCode =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'invalid_request'
  | 'upstream_error'
  | 'timeout'
  | 'canceled'
  | 'unreachable'
  | 'requires_action';

export class CozeError extends Error {
  readonly code: CozeErrorCode;
  readonly status?: number;
  /** 扣子响应体里的业务 code（HTTP 200 也可能带它）。 */
  readonly bodyCode?: number;
  readonly logId?: string;
  readonly retryable: boolean;

  constructor(
    code: CozeErrorCode,
    message: string,
    options: { status?: number; bodyCode?: number; logId?: string; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = 'CozeError';
    this.code = code;
    this.status = options.status;
    this.bodyCode = options.bodyCode;
    this.logId = options.logId;
    this.retryable = options.retryable ?? (code === 'rate_limited' || code === 'upstream_error');
  }
}

export function mapCozeError(status: number, message = ''): CozeError {
  if (status === 401)
    return new CozeError('unauthenticated', message || 'Coze 未授权（检查 token）', { status });
  if (status === 403) return new CozeError('forbidden', message || 'Coze 拒绝访问', { status });
  if (status === 404)
    return new CozeError('not_found', message || 'Coze 资源不存在（检查 botId）', { status });
  if (status === 429)
    return new CozeError('rate_limited', message || 'Coze 限流，请稍后重试', { status });
  if (status >= 500)
    return new CozeError('upstream_error', message || `Coze 上游错误 ${status}`, { status });
  return new CozeError('invalid_request', message || `Coze 请求失败 ${status}`, { status });
}

/**
 * 扣子响应体业务码 → 错误。
 *
 * 只映射**可核对**的码：4101（token 不正确，本机实测 HTTP 200 + code 4101）。
 * 其他码保留原始 msg 与 code，归为 upstream_error，避免猜语义。
 */
export function mapCozeBodyCode(
  code: number | string | undefined,
  message = '',
  options: { status?: number; logId?: string } = {},
): CozeError | null {
  if (code === undefined || code === null || code === 0 || code === '0') return null;
  const numeric = typeof code === 'number' ? code : Number(code);
  if (numeric === 4101) {
    return new CozeError('unauthenticated', message || 'Coze 访问令牌不正确（code 4101）', {
      ...options,
      bodyCode: numeric,
    });
  }
  if (numeric === 6003) {
    return new CozeError('forbidden', message || '需要扣子付费版能力（code 6003）', {
      ...options,
      bodyCode: numeric,
    });
  }
  return new CozeError(
    'upstream_error',
    message ? `${message}（code ${String(code)}）` : `Coze 业务失败（code ${String(code)}）`,
    { ...options, bodyCode: numeric, retryable: true },
  );
}

/** 端插件待执行调用（requires_action → submit_tool_outputs）。 */
export interface CozeToolCall {
  id: string;
  /** function（端插件） / reply_message（工作流问答节点）。 */
  type: string;
  name: string;
  arguments: string;
}

export interface CozeToolOutput {
  toolCallId: string;
  output: string;
}

export type CozeChatStatus =
  'created' | 'in_progress' | 'completed' | 'failed' | 'requires_action' | 'canceled';

export interface CozeChatDetail {
  id: string;
  conversationId: string;
  status: CozeChatStatus | string;
  usage?: { tokenCount?: number; inputCount?: number; outputCount?: number };
  lastError?: { code?: number | string; msg?: string } | null;
  requiredToolCalls?: CozeToolCall[];
}

/** 已发布 Bot 的真实配置（GET /v1/bot/get_online_info）。 */
export interface CozeBotInfo {
  botId: string;
  name: string | null;
  description: string | null;
  version: string | null;
  botMode: number | null;
  plugins: Array<{ id: string | null; name: string; tools: string[] }>;
  workflows: Array<{ id: string | null; name: string }>;
}

/** 真实连通性/工具绑定证据（供 /coze-verify 原样展示）。 */
export interface CozeVerifyResult {
  status: CozeProbeStatus;
  detail: string;
  httpStatus: number | null;
  logId: string | null;
  latencyMs: number;
  bot: CozeBotInfo | null;
  /** 插件里可调用的工具总数（Bot 侧“远程工具”的直接证据）。 */
  toolCount: number;
  checkedAt: string;
}

interface CozeDeltaPayload {
  id?: string;
  role?: string;
  type?: string;
  content?: string;
  content_type?: string;
}

interface CozeChatPayload {
  id?: string;
  chat_id?: string;
  conversation_id?: string;
  status?: string;
  type?: string;
  usage?: {
    token_count?: number;
    input_count?: number;
    output_tokens?: number;
    output_count?: number;
  };
  last_error?: { code?: number | string; msg?: string };
  required_action?: {
    type?: string;
    submit_tool_outputs?: {
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  };
}

interface CozeBody<T> {
  code?: number | string;
  msg?: string;
  data?: T;
  detail?: { logid?: string };
  logid?: string;
}

export interface CozeAdapter extends AgentAdapter {
  readonly degradation: typeof COZE_CHAT_ONLY;
  readonly mode: CozeMode;
  /** 探测凭据/可达性：无 token 直接 unauthenticated，不发请求。 */
  probe(): Promise<CozeProbeResult>;
  /** 真实读取 Bot 配置（含插件/工作流），作为「远程工具」证据。 */
  verify(): Promise<CozeVerifyResult>;
  /** 最近一轮拿到的 conversation_id，用于后半段复用。 */
  conversationId(): string | undefined;
  /** 最近一轮的 chat_id（非流式异步/工具回调都需要）。 */
  chatId(): string | undefined;
  /** requires_action 里待执行的端插件调用。 */
  pendingToolCalls(): CozeToolCall[];
  /** 回传端插件执行结果并继续对话（真实接口 /v3/chat/submit_tool_outputs）。 */
  submitToolOutputs(outputs: CozeToolOutput[]): Promise<CozeChatDetail>;
}

function parseToolCalls(payload: CozeChatPayload | undefined): CozeToolCall[] {
  const calls = payload?.required_action?.submit_tool_outputs?.tool_calls ?? [];
  return calls.map((call) => ({
    id: String(call.id ?? ''),
    type: String(call.type ?? 'function'),
    name: String(call.function?.name ?? ''),
    arguments: String(call.function?.arguments ?? ''),
  }));
}

function parseBotInfo(data: unknown): CozeBotInfo | null {
  const raw = data as
    | {
        bot_id?: string;
        name?: string;
        description?: string;
        version?: string;
        bot_mode?: number;
        plugin_info_list?: Array<{
          plugin_id?: string;
          name?: string;
          api_info_list?: Array<{ name?: string }>;
        }>;
        workflow_info_list?: Array<{ id?: string; name?: string }>;
      }
    | undefined;
  if (!raw?.bot_id) return null;
  return {
    botId: raw.bot_id,
    name: raw.name ?? null,
    description: raw.description ?? null,
    version: raw.version ?? null,
    botMode: typeof raw.bot_mode === 'number' ? raw.bot_mode : null,
    plugins: (raw.plugin_info_list ?? []).map((plugin) => ({
      id: plugin.plugin_id ?? null,
      name: plugin.name ?? '(未命名插件)',
      tools: (plugin.api_info_list ?? []).map((api) => api.name ?? '(未命名工具)'),
    })),
    workflows: (raw.workflow_info_list ?? []).map((flow) => ({
      id: flow.id ?? null,
      name: flow.name ?? '(未命名工作流)',
    })),
  };
}

export function createCozeAdapter(config: CozeConfig): CozeAdapter {
  const apiBase = (config.apiBase ?? DEFAULT_COZE_API_BASE).replace(/\/+$/, '');
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? 120_000;
  const mode: CozeMode = config.mode ?? 'stream';
  const pollIntervalMs = Math.max(500, config.pollIntervalMs ?? DEFAULT_COZE_POLL_INTERVAL_MS);
  const controllers = new Map<string, AbortController>();
  const canceledRuns = new Set<string>();
  let conversationId = config.conversationId;
  let chatId: string | undefined;
  let pending: CozeToolCall[] = [];
  /** function_call 消息 id，按顺序与 tool_output 配对。 */
  const observedCallIds: string[] = [];

  const capabilities = (): AgentCapabilities => ({
    streaming: true,
    // 插件/端插件都在扣子侧执行，不能落本机文件；派单侧据此不派文件类任务。
    toolCalls: false,
    resumable: false,
  });

  function authHeaders(): Record<string, string> {
    return {
      authorization: `Bearer ${config.token ?? ''}`,
      'content-type': 'application/json',
    };
  }

  /** 读取 JSON 响应并优先按业务 code 判定失败（HTTP 200 也可能是错误）。 */
  async function readBody<T>(response: Response, text?: string): Promise<CozeBody<T>> {
    const raw = text ?? (await response.text().catch(() => ''));
    const parsed = safeJson<CozeBody<T>>(raw) ?? {};
    const logId = parsed.detail?.logid ?? parsed.logid ?? null;
    if (!response.ok) {
      const mapped = mapCozeError(response.status, parsed.msg || raw.slice(0, 300));
      throw Object.assign(mapped, { logId });
    }
    const failure = mapCozeBodyCode(parsed.code, parsed.msg, {
      status: response.status,
      ...(logId ? { logId } : {}),
    });
    if (failure) throw failure;
    return parsed;
  }

  async function probe(): Promise<CozeProbeResult> {
    const result = await verify();
    return { status: result.status, detail: result.detail };
  }

  async function verify(): Promise<CozeVerifyResult> {
    const startedAt = Date.now();
    const checkedAt = new Date(startedAt).toISOString();
    const base = {
      httpStatus: null,
      logId: null,
      latencyMs: 0,
      bot: null,
      toolCount: 0,
      checkedAt,
    };
    if (!config.token?.trim()) {
      return {
        ...base,
        status: 'unauthenticated',
        detail: '未配置 Coze token（应来自密钥库）',
        latencyMs: Date.now() - startedAt,
      };
    }
    if (!config.botId.trim()) {
      return {
        ...base,
        status: 'misconfigured',
        detail: 'botId 为空',
        latencyMs: Date.now() - startedAt,
      };
    }
    try {
      // 该接口返回已发布 Bot 的配置，含插件与工作流：直接作为「工具已绑定」的证据。
      const response = await fetchImpl(
        `${apiBase}/v1/bot/get_online_info?bot_id=${encodeURIComponent(config.botId)}`,
        { method: 'GET', headers: authHeaders() },
      );
      const body = await readBody<unknown>(response);
      const bot = parseBotInfo(body.data);
      const toolCount = bot?.plugins.reduce((sum, plugin) => sum + plugin.tools.length, 0) ?? 0;
      const logId = body.detail?.logid ?? body.logid ?? null;
      return {
        status: bot ? 'ok' : 'misconfigured',
        detail: bot
          ? `Bot「${bot.name ?? bot.botId}」可达 · 版本 ${bot.version ?? '未知'} · 插件 ${bot.plugins.length} 个（工具 ${toolCount} 个）· 工作流 ${bot.workflows.length} 个`
          : 'Bot 信息为空（检查 botId 是否已发布到 API 渠道）',
        httpStatus: response.status,
        logId,
        latencyMs: Date.now() - startedAt,
        bot,
        toolCount,
        checkedAt,
      };
    } catch (error) {
      const mapped =
        error instanceof CozeError ? error : new CozeError('unreachable', (error as Error).message);
      return {
        ...base,
        status:
          mapped.code === 'unauthenticated'
            ? 'unauthenticated'
            : mapped.code === 'unreachable'
              ? 'unreachable'
              : 'misconfigured',
        detail: mapped.message,
        httpStatus: mapped.status ?? null,
        logId: mapped.logId ?? null,
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function emitChatEvents(input: AgentRunInput, detail: CozeChatPayload | undefined): void {
    const usage = detail?.usage;
    if (usage) {
      input.emit({
        type: 'usage',
        payload: {
          inputTokens: usage.input_count ?? 0,
          outputTokens: usage.output_count ?? usage.output_tokens ?? usage.token_count ?? 0,
        },
      });
    }
  }

  /** 非流式：创建对话 → 轮询 retrieve → 消息列表。 */
  async function runAsync(
    input: AgentRunInput,
    controller: AbortController,
  ): Promise<AgentRunResult> {
    const url = new URL(`${apiBase}/v3/chat`);
    if (conversationId) url.searchParams.set('conversation_id', conversationId);
    const created = await fetchImpl(url.toString(), {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        bot_id: config.botId,
        user_id: config.userId,
        stream: false,
        // 非流式必须保存历史，否则拿不到 status/messages，工具回传也会 5000。
        auto_save_history: true,
        additional_messages: [{ role: 'user', content: input.prompt, content_type: 'text' }],
      }),
      signal: controller.signal,
    });
    const createdBody = await readBody<CozeChatPayload>(created);
    const detail: CozeChatPayload = createdBody.data ?? {};
    chatId = detail.id ?? chatId;
    if (detail.conversation_id) conversationId = detail.conversation_id;
    input.emit({
      type: 'status',
      payload: { status: 'running', detail: `coze:async ${detail.status ?? 'created'}` },
    });
    if (!chatId || !conversationId) {
      throw new CozeError('upstream_error', 'Coze 未返回 chat_id/conversation_id');
    }

    let status = String(detail.status ?? 'created');
    let last = detail;
    while (status === 'created' || status === 'in_progress') {
      await sleep(pollIntervalMs, controller.signal);
      input.heartbeat();
      const query = new URLSearchParams({ chat_id: chatId, conversation_id: conversationId });
      const response = await fetchImpl(`${apiBase}/v3/chat/retrieve?${query.toString()}`, {
        method: 'GET',
        headers: authHeaders(),
        signal: controller.signal,
      });
      const body = await readBody<CozeChatPayload>(response);
      last = body.data ?? {};
      if (last.conversation_id) conversationId = last.conversation_id;
      const next = String(last.status ?? status);
      if (next !== status && (next === 'created' || next === 'in_progress')) {
        input.emit({
          type: 'status',
          payload: { status: 'running', detail: `coze:async ${next}` },
        });
      }
      status = next;
    }

    if (status === 'failed') {
      const message = last.last_error?.msg ?? 'Coze 对话失败';
      throw new CozeError('upstream_error', message);
    }
    if (status === 'canceled') {
      input.emit({ type: 'done', payload: { status: 'canceled', exitCode: null } });
      return { exitCode: null, signal: 'canceled' };
    }
    if (status === 'requires_action') {
      pending = parseToolCalls(last);
      emitRequiredToolCalls(input);
      // 不写 done：对话被扣子中断、等待端插件结果，属于挂起而不是完成/失败。
      return { exitCode: null, signal: 'requires_action' };
    }

    // completed：拉取消息列表还原文本与工具调用（answer / function_call / tool_response）。
    const query = new URLSearchParams({ chat_id: chatId, conversation_id: conversationId });
    const listResponse = await fetchImpl(`${apiBase}/v3/chat/message/list?${query.toString()}`, {
      method: 'GET',
      headers: authHeaders(),
      signal: controller.signal,
    });
    const listBody = await readBody<CozeDeltaPayload[]>(listResponse);
    for (const message of listBody.data ?? []) {
      emitMessage(input, message);
    }
    emitChatEvents(input, last);
    input.emit({ type: 'done', payload: { status: 'succeeded', exitCode: 0 } });
    return { exitCode: 0 };
  }

  function emitMessage(input: AgentRunInput, message: CozeDeltaPayload): void {
    const type = message.type ?? 'answer';
    const content = message.content ?? '';
    if (!content) return;
    if (type === 'answer') {
      input.emit({ type: 'text', payload: { text: content } });
      return;
    }
    if (type === 'function_call') {
      const parsed = safeJson<{ name?: string; arguments?: unknown }>(content);
      observedCallIds.push(String(message.id ?? ''));
      input.emit({
        type: 'tool_call',
        payload: {
          callId: String(message.id ?? ''),
          name: parsed?.name ?? '',
          arguments: parsed?.arguments ?? content,
        },
      });
      return;
    }
    if (type === 'tool_output' || type === 'tool_response') {
      // 消息列表里 tool_output 不带 tool_call_id，按出现顺序与 function_call 配对。
      const callId = observedCallIds.shift() ?? `coze-tool-output-${observedCallIds.length}`;
      input.emit({ type: 'tool_result', payload: { callId, ok: true, result: content } });
      return;
    }
    // verbose / follow_up / knowledge：不进正文，避免把中间态当模型回复。
  }

  /** 端插件待执行调用：每个 tool_call 一条事件；状态细节放 status.detail。 */
  function emitRequiredToolCalls(input: AgentRunInput): void {
    for (const call of pending) {
      input.emit({
        type: 'tool_call',
        payload: { callId: call.id, name: call.name, arguments: call.arguments },
      });
    }
    input.emit({
      type: 'status',
      payload: {
        status: 'running',
        detail: pending.length
          ? `requires_action：等待端插件结果 ${pending.map((item) => `${item.name}(${item.id})`).join(', ')}，需 submitToolOutputs 后继续`
          : 'requires_action：扣子要求补充执行结果，但未返回 tool_calls',
      },
    });
  }

  async function start(input: AgentRunInput): Promise<AgentRunResult> {
    if (!config.token?.trim()) {
      throw new CozeError('unauthenticated', '未配置 Coze token（应来自密钥库）');
    }

    const controller = new AbortController();
    controllers.set(input.runId, controller);
    const timer = setTimeout(() => controller.abort(new Error('coze timeout')), timeoutMs);
    const onAbort = (): void => controller.abort(new Error('canceled'));
    input.signal.addEventListener('abort', onAbort, { once: true });

    input.emit({ type: 'status', payload: { status: 'running', detail: `coze:${mode}` } });

    try {
      if (mode === 'async') return await runAsync(input, controller);

      const url = new URL(`${apiBase}/v3/chat`);
      if (conversationId) url.searchParams.set('conversation_id', conversationId);
      const response = await fetchImpl(url.toString(), {
        method: 'POST',
        headers: { ...authHeaders(), accept: 'text/event-stream' },
        body: JSON.stringify({
          bot_id: config.botId,
          user_id: config.userId,
          stream: true,
          auto_save_history: true,
          additional_messages: [{ role: 'user', content: input.prompt, content_type: 'text' }],
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => '');
        await readBody<unknown>(response, text);
        throw new CozeError('upstream_error', `Coze 流式响应不可读（HTTP ${response.status}）`);
      }

      let requiresAction = false;
      for await (const frame of parseSseStream(
        response.body as unknown as AsyncIterable<Uint8Array>,
      )) {
        input.heartbeat();
        if (frame.event === 'conversation.message.delta') {
          const payload = safeJson<CozeDeltaPayload>(frame.data);
          const text = payload?.content ?? '';
          if (text && (payload?.type ?? 'answer') === 'answer') {
            input.emit({ type: 'text', payload: { text } });
          }
          continue;
        }
        if (frame.event === 'conversation.message.completed') {
          const payload = safeJson<CozeDeltaPayload>(frame.data);
          // delta 已经拼过 answer；这里只补工具调用/结果这两类中间态。
          if (
            payload &&
            (payload.type === 'function_call' ||
              payload.type === 'tool_output' ||
              payload.type === 'tool_response')
          ) {
            emitMessage(input, payload);
          }
          continue;
        }
        if (
          frame.event === 'conversation.chat.created' ||
          frame.event === 'conversation.chat.in_progress'
        ) {
          const payload = safeJson<CozeChatPayload>(frame.data);
          if (payload?.conversation_id) conversationId = payload.conversation_id;
          if (payload?.id) chatId = payload.id;
          continue;
        }
        if (frame.event === 'conversation.chat.completed') {
          const payload = safeJson<CozeChatPayload>(frame.data);
          if (payload?.conversation_id) conversationId = payload.conversation_id;
          if (payload?.id) chatId = payload.id;
          emitChatEvents(input, payload);
          continue;
        }
        if (frame.event === 'conversation.chat.requires_action') {
          const payload = safeJson<CozeChatPayload>(frame.data);
          if (payload?.conversation_id) conversationId = payload.conversation_id;
          if (payload?.id) chatId = payload.id;
          pending = parseToolCalls(payload);
          emitRequiredToolCalls(input);
          requiresAction = true;
          continue;
        }
        if (frame.event === 'conversation.chat.failed') {
          const payload = safeJson<CozeChatPayload>(frame.data);
          const message = payload?.last_error?.msg ?? 'Coze 对话失败';
          throw new CozeError('upstream_error', message);
        }
        if (frame.event === 'error') {
          const payload = safeJson<{ code?: number | string; msg?: string }>(frame.data);
          const failure = mapCozeBodyCode(payload?.code, payload?.msg);
          throw failure ?? new CozeError('upstream_error', payload?.msg ?? 'Coze 流式错误');
        }
        if (frame.event === 'done') break;
      }

      if (requiresAction) {
        // 同 async：挂起，不补 done，等调用方 submitToolOutputs。
        return { exitCode: null, signal: 'requires_action' };
      }

      input.emit({ type: 'done', payload: { status: 'succeeded', exitCode: 0 } });
      return { exitCode: 0 };
    } catch (error) {
      if (controller.signal.aborted) {
        const canceled = canceledRuns.has(input.runId) || input.signal.aborted;
        const code = canceled ? 'canceled' : 'timeout';
        input.emit({
          type: 'error',
          payload: { code, message: canceled ? '已取消' : 'Coze 超时', retryable: !canceled },
        });
        input.emit({
          type: 'done',
          payload: { status: canceled ? 'canceled' : 'timeout', exitCode: null },
        });
        return { exitCode: null, signal: code };
      }
      const mapped =
        error instanceof CozeError ? error : new CozeError('unreachable', (error as Error).message);
      input.emit({
        type: 'error',
        payload: {
          code: mapped.code,
          message: mapped.message,
          retryable: mapped.retryable,
          ...(mapped.bodyCode !== undefined ? { bodyCode: mapped.bodyCode } : {}),
          ...(mapped.logId ? { logId: mapped.logId } : {}),
        },
      });
      input.emit({ type: 'done', payload: { status: 'failed', exitCode: 1 } });
      return { exitCode: 1 };
    } finally {
      clearTimeout(timer);
      controllers.delete(input.runId);
      canceledRuns.delete(input.runId);
      input.signal.removeEventListener('abort', onAbort);
    }
  }

  /** 端插件结果回传：真实接口，调用后对话继续（调用方再取 messages）。 */
  async function submitToolOutputs(outputs: CozeToolOutput[]): Promise<CozeChatDetail> {
    if (!config.token?.trim()) {
      throw new CozeError('unauthenticated', '未配置 Coze token（应来自密钥库）');
    }
    if (!chatId || !conversationId) {
      throw new CozeError(
        'invalid_request',
        '当前没有进行中的对话（缺少 chat_id / conversation_id）',
      );
    }
    if (outputs.length === 0) {
      throw new CozeError('invalid_request', 'tool_outputs 不能为空');
    }
    const query = new URLSearchParams({ chat_id: chatId, conversation_id: conversationId });
    const response = await fetchImpl(`${apiBase}/v3/chat/submit_tool_outputs?${query.toString()}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        stream: false,
        tool_outputs: outputs.map((item) => ({
          tool_call_id: item.toolCallId,
          output: item.output,
        })),
      }),
    });
    const body = await readBody<CozeChatPayload>(response);
    const detail = body.data ?? {};
    pending = [];
    return {
      id: String(detail.id ?? chatId),
      conversationId: String(detail.conversation_id ?? conversationId),
      status: String(detail.status ?? 'in_progress'),
      ...(detail.usage
        ? {
            usage: {
              tokenCount: detail.usage.token_count,
              inputCount: detail.usage.input_count,
              outputCount: detail.usage.output_count ?? detail.usage.output_tokens,
            },
          }
        : {}),
      lastError: detail.last_error ?? null,
      requiredToolCalls: parseToolCalls(detail),
    };
  }

  return {
    id: 'coze',
    name: 'Coze Bot',
    degradation: COZE_CHAT_ONLY,
    mode,
    capabilities,
    probe,
    verify,
    conversationId: () => conversationId,
    chatId: () => chatId,
    pendingToolCalls: () => pending,
    submitToolOutputs,
    detect: async () => (await probe()).status === 'ok',
    start,
    async cancel(runId: string): Promise<void> {
      canceledRuns.add(runId);
      controllers.get(runId)?.abort(new Error('canceled'));
    },
    async resume(): Promise<AgentRunResult> {
      throw new CozeError('invalid_request', 'Coze 适配器不支持断点续传（resumable=false）');
    },
  };
}
