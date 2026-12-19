import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ChatGateway, UsageContext } from './service.ts';
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ToolCall,
  Usage,
} from './types.ts';
import { GatewayError } from './types.ts';

/**
 * Codex / OpenAI Responses API 兼容层（TAN-11043）。
 *
 * 设计边界（与 TAN-11041/11042 的既有网关一致）：
 * - 有状态能力一律明确拒绝：store=true、previous_response_id、WebSocket；
 * - input/output item、function_call 两轮、SSE 事件顺序、usage、取消与终态由本层实现；
 * - 上游统一走既有 ChatGateway（provider_settings + model_connections + SecretVault +
 *   设备隧道 + 路由/预算 + usage 审计），不另造第二套凭据体系；
 * - 接受但无法透传的字段写入 x-daex-responses-degraded 响应头，绝不静默丢弃。
 */

export const RESPONSES_CONTRACT_VERSION = 'responses-v1-daxe-tan-11043';
export const RESPONSES_SUPPORTED_TOOL_TYPES = ['function'] as const;

export class ResponsesRequestError extends Error {
  readonly param: string;
  readonly code: string;
  readonly status: number;

  constructor(param: string, message: string, code = 'invalid_request_error', status = 400) {
    super(message);
    this.name = 'ResponsesRequestError';
    this.param = param;
    this.code = code;
    this.status = status;
  }
}

// Codex uses a flat string map for client-local metadata. These values stay at the request boundary.
const CodexClientMetadata = z
  .record(z.string().min(1).max(128), z.string().max(16_384))
  .refine((fields) => Object.keys(fields).length <= 32, 'client_metadata 最多包含 32 项');

const ResponsesSchema = z.strictObject({
  model: z.string().min(1).max(200).optional(),
  input: z.union([z.string(), z.array(z.unknown())]),
  instructions: z.string().optional(),
  tools: z.array(z.unknown()).optional(),
  tool_choice: z.unknown().optional(),
  stream: z.boolean().optional(),
  store: z.boolean().optional(),
  previous_response_id: z.string().optional(),
  max_output_tokens: z.number().int().min(1).max(200_000).optional(),
  max_tokens: z.number().int().min(1).max(200_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  parallel_tool_calls: z.boolean().optional(),
  reasoning: z.unknown().optional(),
  include: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  prompt_cache_key: z.string().max(512).nullable().optional(),
  client_metadata: CodexClientMetadata.optional(),
  user: z.string().optional(),
  background: z.boolean().optional(),
  truncation: z.string().optional(),
});

export interface NormalizedResponsesRequest {
  chat: ChatCompletionRequest;
  stream: boolean;
  degraded: string[];
  /** 显式 store=false；Daxe 网关无状态，响应中始终回显 false。 */
  store: false;
}

const INCLUDE_ALLOWED = new Set(['reasoning.encrypted_content']);

function degrade(degraded: string[], field: string): void {
  if (!degraded.includes(field)) degraded.push(field);
}

function textOf(value: unknown, param: string): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  throw new ResponsesRequestError(param, `${param} 必须是字符串或可序列化对象`);
}

function normalizeContentPart(part: unknown, param: string): string {
  if (typeof part === 'string') return part;
  if (!part || typeof part !== 'object') {
    throw new ResponsesRequestError(param, 'content 分段必须是对象或字符串');
  }
  const item = part as Record<string, unknown>;
  if ((item['type'] === 'input_text' || item['type'] === 'output_text') && typeof item['text'] === 'string') {
    return item['text'];
  }
  throw new ResponsesRequestError(param, `暂不支持该 content 分段类型：${String(item['type'])}`);
}

function normalizeMessageContent(value: unknown, param: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw new ResponsesRequestError(param, 'content 必须是字符串或分段数组');
  return value.map((part, index) => normalizeContentPart(part, `${param}[${index}]`)).join('');
}

function normalizeInput(input: string | unknown[], instructions: string | undefined): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (instructions !== undefined && instructions.trim()) {
    messages.push({ role: 'system', content: instructions });
  }

  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else {
    let pendingCalls: ToolCall[] = [];
    const flushCalls = (): void => {
      if (pendingCalls.length === 0) return;
      messages.push({ role: 'assistant', content: null, tool_calls: pendingCalls });
      pendingCalls = [];
    };

    input.forEach((raw, index) => {
      const param = `input[${index}]`;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ResponsesRequestError(param, 'input item 必须是对象');
      }
      const item = raw as Record<string, unknown>;
      const type = item['type'];
      // 官方 EasyInputMessage 的 type 可省略（默认 message）；只接受带 role/content 的对象。
      // 既保留未知 type 的显式报错，也不再把合法 role/content 误判为 undefined 类型。
      const easyInput = type === undefined && ('role' in item || 'content' in item);
      if (type === 'message' || easyInput) {
        flushCalls();
        const role = item['role'];
        if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'developer') {
          throw new ResponsesRequestError(
            `${param}.role`,
            easyInput && role === undefined
              ? 'EasyInputMessage 缺少 role（支持 user/assistant/system/developer）'
              : `不支持的 input message 角色：${String(role)}`,
          );
        }
        messages.push({
          role: role === 'developer' ? 'system' : role,
          content: normalizeMessageContent(item['content'], `${param}.content`),
        });
        return;
      }
      if (type === 'function_call') {
        if (item['namespace'] != null) {
          throw new ResponsesRequestError(`${param}.namespace`, '仅支持独立 function 调用，namespace 不可用');
        }
        const callId = item['call_id'];
        const name = item['name'];
        if (typeof callId !== 'string' || !callId) {
          throw new ResponsesRequestError(`${param}.call_id`, 'function_call.call_id 必须是非空字符串');
        }
        if (typeof name !== 'string' || !name) {
          throw new ResponsesRequestError(`${param}.name`, 'function_call.name 必须是非空字符串');
        }
        const args = textOf(item['arguments'], `${param}.arguments`);
        pendingCalls.push({
          id: callId,
          type: 'function',
          function: { name, arguments: args || '{}' },
        });
        return;
      }
      if (type === 'function_call_output') {
        flushCalls();
        const callId = item['call_id'];
        if (typeof callId !== 'string' || !callId) {
          throw new ResponsesRequestError(`${param}.call_id`, 'function_call_output.call_id 必须是非空字符串');
        }
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: textOf(item['output'], `${param}.output`),
        });
        return;
      }
      // 不静默跳过 reasoning / item_reference 等有语义的 item。
      throw new ResponsesRequestError(`${param}.type`, `暂不支持该 input item 类型：${String(type)}`);
    });
    flushCalls();
  }

  if (messages.length === 0) throw new ResponsesRequestError('input', 'input 至少产生一条消息');
  return messages;
}

const FunctionToolFields = {
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, 'name 必须是 1–64 个字母、数字、下划线或连字符'),
  description: z.string().nullish(),
  parameters: z.custom<Record<string, unknown>>(
    (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value)),
    'parameters 必须是 JSON Schema 对象',
  ).nullish(),
  strict: z.boolean().nullish(),
};
const FunctionTool = z.strictObject({ type: z.literal('function'), ...FunctionToolFields });
const WrappedFunctionTool = z.strictObject({
  type: z.literal('function'),
  function: z.strictObject(FunctionToolFields),
});

function normalizeTools(raw: unknown[] | undefined, degraded: string[]): ChatCompletionRequest['tools'] {
  if (raw === undefined) return undefined;
  return raw.map((item, index) => {
    const param = `tools[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ResponsesRequestError(param, 'tool 必须是对象');
    }
    if (!('type' in item) || item.type !== 'function') {
      throw new ResponsesRequestError(
        `${param}.type`,
        'Responses 网关仅支持 function 工具。namespace、web_search、tool_search 等类型不可用。',
      );
    }
    const parsed = 'function' in item
      ? WrappedFunctionTool.safeParse(item)
      : FunctionTool.safeParse(item);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const path = [param, ...issue.path].join('.');
      if (issue.code === 'unrecognized_keys') {
        throw new ResponsesRequestError(path, 'function 工具仅接受 name、description、parameters、strict，不支持额外字段');
      }
      throw new ResponsesRequestError(path, issue.message);
    }
    const { name, description, parameters, strict } =
      'function' in parsed.data ? parsed.data.function : parsed.data;
    if (strict === true) degrade(degraded, 'tools.strict');
    return {
      type: 'function',
      function: {
        name,
        ...(description == null ? {} : { description }),
        ...(parameters == null ? {} : { parameters }),
      },
    };
  });
}

function normalizeToolChoice(raw: unknown, degraded: string[]): void {
  if (raw === undefined || raw === 'auto') return;
  if (raw === 'none' || raw === 'required') {
    degrade(degraded, 'tool_choice');
    return;
  }
  if (raw && typeof raw === 'object') {
    const choice = raw as Record<string, unknown>;
    if (choice['type'] === 'function' && typeof choice['name'] === 'string') {
      degrade(degraded, 'tool_choice');
      return;
    }
  }
  throw new ResponsesRequestError('tool_choice', `暂不支持该 tool_choice：${JSON.stringify(raw)}`);
}

/** 校验并翻译 Responses 请求；所有拒绝都带精确 param，避免静默丢字段。 */
export function normalizeResponsesRequest(raw: unknown): NormalizedResponsesRequest {
  const parsed = ResponsesSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.map(String).join('.') || '';
    if (issue?.code === 'unrecognized_keys') {
      const keys = (issue as unknown as { keys?: string[] }).keys ?? [];
      throw new ResponsesRequestError(path || keys[0] || 'body', `不支持的 Responses 请求字段：${keys.join(', ')}`);
    }
    throw new ResponsesRequestError(path || 'body', issue?.message ?? '请求参数校验失败');
  }
  const body = parsed.data;
  if (body.store === true) {
    throw new ResponsesRequestError('store', 'store=true 不支持：Daxe 网关不保存 Responses 状态，请传 store=false 并在 input 中携带完整历史');
  }
  if (body.previous_response_id !== undefined) {
    throw new ResponsesRequestError(
      'previous_response_id',
      'previous_response_id 不支持：请在 input 中重放 function_call / function_call_output 等完整历史',
    );
  }
  if (body.background === true) {
    throw new ResponsesRequestError('background', 'background=true 不支持：仅支持同步 POST 与 SSE');
  }
  if (body.truncation !== undefined && body.truncation !== 'auto') {
    throw new ResponsesRequestError('truncation', `暂不支持 truncation=${body.truncation}`);
  }

  const degraded: string[] = [];
  if (body.include !== undefined) {
    for (const value of body.include) {
      if (!INCLUDE_ALLOWED.has(value)) {
        throw new ResponsesRequestError('include', `暂不支持 include=${value}`);
      }
      degrade(degraded, `include=${value}`);
    }
  }
  if (body.reasoning !== undefined) {
    if (!body.reasoning || typeof body.reasoning !== 'object' || Array.isArray(body.reasoning)) {
      throw new ResponsesRequestError('reasoning', 'reasoning 必须是对象');
    }
    const reasoning = body.reasoning as Record<string, unknown>;
    if (reasoning['effort'] !== undefined && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(String(reasoning['effort']))) {
      throw new ResponsesRequestError('reasoning.effort', `暂不支持 reasoning.effort=${String(reasoning['effort'])}`);
    }
    degrade(degraded, 'reasoning');
  }
  if (body.metadata !== undefined) degrade(degraded, 'metadata');
  // The shared ChatGateway does not guarantee either hint across its upstream protocols.
  if (body.prompt_cache_key !== undefined) degrade(degraded, 'prompt_cache_key');
  if (body.client_metadata !== undefined) degrade(degraded, 'client_metadata');
  if (body.user !== undefined) degrade(degraded, 'user');
  if (body.top_p !== undefined) degrade(degraded, 'top_p');
  if (body.parallel_tool_calls !== undefined) degrade(degraded, 'parallel_tool_calls');
  if (body.truncation !== undefined) degrade(degraded, 'truncation');
  if (body.max_tokens !== undefined) degrade(degraded, 'max_tokens');

  normalizeToolChoice(body.tool_choice, degraded);
  const tools = normalizeTools(body.tools, degraded);
  const messages = normalizeInput(body.input as string | unknown[], body.instructions);

  const chat: ChatCompletionRequest = {
    model: body.model ?? '',
    messages,
    stream: body.stream === true,
    ...(tools ? { tools } : {}),
    ...(body.max_output_tokens !== undefined
      ? { max_tokens: body.max_output_tokens }
      : body.max_tokens !== undefined
        ? { max_tokens: body.max_tokens }
        : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
  };

  return { chat, stream: body.stream === true, degraded, store: false };
}

// ---------------------------------------------------------------------------
// Responses 对象与事件
// ---------------------------------------------------------------------------

export type ResponsesStatus = 'in_progress' | 'completed' | 'incomplete' | 'failed' | 'cancelled';

export interface ResponsesTextPart {
  type: 'output_text';
  text: string;
  annotations: unknown[];
  logprobs: unknown[];
}

export interface ResponsesMessageItem {
  type: 'message';
  id: string;
  status: 'in_progress' | 'completed';
  role: 'assistant';
  content: ResponsesTextPart[];
}

export interface ResponsesFunctionCallItem {
  type: 'function_call';
  id: string;
  call_id: string;
  name: string;
  arguments: string;
  status: 'in_progress' | 'completed';
}

export type ResponsesOutputItem = ResponsesMessageItem | ResponsesFunctionCallItem;

export interface ResponsesUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details: { cached_tokens: number };
  output_tokens_details: { reasoning_tokens: number };
}

export interface ResponsesObject {
  id: string;
  object: 'response';
  created_at: number;
  status: ResponsesStatus;
  model: string;
  output: ResponsesOutputItem[];
  output_text: string;
  usage: ResponsesUsage;
  parallel_tool_calls?: boolean;
  tool_choice?: string;
  store: false;
  error?: { code: string; message: string };
  incomplete_details?: { reason: string };
}

export interface ResponsesEvent {
  type: string;
  sequence_number: number;
  response?: ResponsesObject;
  item?: ResponsesOutputItem;
  part?: ResponsesTextPart;
  output_index?: number;
  content_index?: number;
  item_id?: string;
  delta?: string;
  text?: string;
  arguments?: string;
  code?: string;
  message?: string;
  param?: string | null;
}

function toResponsesUsage(usage: Usage | null | undefined): ResponsesUsage {
  const value = usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  return {
    input_tokens: value.prompt_tokens ?? 0,
    output_tokens: value.completion_tokens ?? 0,
    total_tokens: value.total_tokens ?? 0,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
}

function outputText(items: ResponsesOutputItem[]): string {
  return items
    .filter((item): item is ResponsesMessageItem => item.type === 'message')
    .flatMap((item) => item.content)
    .map((part) => part.text)
    .join('');
}

export function buildResponsesObject(options: {
  id: string;
  createdAt: number;
  model: string;
  status: ResponsesStatus;
  output: ResponsesOutputItem[];
  usage: ResponsesUsage;
  error?: { code: string; message: string };
  incompleteReason?: string;
}): ResponsesObject {
  return {
    id: options.id,
    object: 'response',
    created_at: options.createdAt,
    status: options.status,
    model: options.model,
    output: options.output,
    output_text: outputText(options.output),
    usage: options.usage,
    store: false,
    ...(options.error ? { error: options.error } : {}),
    ...(options.incompleteReason ? { incomplete_details: { reason: options.incompleteReason } } : {}),
  };
}

/** 逐事件构造 Responses SSE；sequence_number 从 0 递增。 */
export class ResponsesEventStream {
  private sequence = 0;
  readonly id: string;
  readonly createdAt: number;
  readonly model: string;

  constructor(model: string, now: () => Date) {
    this.id = `resp_${randomUUID()}`;
    this.createdAt = Math.floor(now().getTime() / 1000);
    this.model = model;
  }

  private emit(event: Omit<ResponsesEvent, 'sequence_number'>): ResponsesEvent {
    return { ...event, sequence_number: this.sequence++ };
  }

  responseEvent(status: ResponsesStatus, output: ResponsesOutputItem[], usage: ResponsesUsage): ResponsesEvent {
    return this.emit({
      type: `response.${status}`,
      response: buildResponsesObject({
        id: this.id,
        createdAt: this.createdAt,
        model: this.model,
        status,
        output,
        usage,
      }),
    });
  }

  created(output: ResponsesOutputItem[], usage: ResponsesUsage): ResponsesEvent {
    return this.emit({
      type: 'response.created',
      response: buildResponsesObject({
        id: this.id,
        createdAt: this.createdAt,
        model: this.model,
        status: 'in_progress',
        output,
        usage,
      }),
    });
  }

  inProgress(output: ResponsesOutputItem[], usage: ResponsesUsage): ResponsesEvent {
    return this.responseEvent('in_progress', output, usage);
  }

  outputItemAdded(item: ResponsesOutputItem, outputIndex: number): ResponsesEvent {
    return this.emit({ type: 'response.output_item.added', output_index: outputIndex, item });
  }

  outputItemDone(item: ResponsesOutputItem, outputIndex: number): ResponsesEvent {
    return this.emit({ type: 'response.output_item.done', output_index: outputIndex, item });
  }

  contentPartAdded(itemId: string, outputIndex: number, part: ResponsesTextPart): ResponsesEvent {
    return this.emit({
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part,
    });
  }

  contentPartDone(itemId: string, outputIndex: number, part: ResponsesTextPart): ResponsesEvent {
    return this.emit({
      type: 'response.content_part.done',
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part,
    });
  }

  textDelta(itemId: string, outputIndex: number, delta: string): ResponsesEvent {
    return this.emit({ type: 'response.output_text.delta', item_id: itemId, output_index: outputIndex, content_index: 0, delta });
  }

  textDone(itemId: string, outputIndex: number, text: string): ResponsesEvent {
    return this.emit({ type: 'response.output_text.done', item_id: itemId, output_index: outputIndex, content_index: 0, text });
  }

  functionArgumentsDelta(itemId: string, outputIndex: number, delta: string): ResponsesEvent {
    return this.emit({
      type: 'response.function_call_arguments.delta',
      item_id: itemId,
      output_index: outputIndex,
      delta,
    });
  }

  functionArgumentsDone(itemId: string, outputIndex: number, args: string): ResponsesEvent {
    return this.emit({
      type: 'response.function_call_arguments.done',
      item_id: itemId,
      output_index: outputIndex,
      arguments: args,
    });
  }

  completed(output: ResponsesOutputItem[], usage: ResponsesUsage): ResponsesEvent {
    return this.responseEvent('completed', output, usage);
  }

  incomplete(output: ResponsesOutputItem[], usage: ResponsesUsage, reason: string): ResponsesEvent {
    const response = buildResponsesObject({
      id: this.id,
      createdAt: this.createdAt,
      model: this.model,
      status: 'incomplete',
      output,
      usage,
      incompleteReason: reason,
    });
    return this.emit({ type: 'response.incomplete', response });
  }

  error(error: { code: string; message: string }): ResponsesEvent {
    return this.emit({ type: 'response.error', code: error.code, message: error.message, param: null });
  }

  failed(output: ResponsesOutputItem[], usage: ResponsesUsage, error: { code: string; message: string }): ResponsesEvent {
    const response = buildResponsesObject({
      id: this.id,
      createdAt: this.createdAt,
      model: this.model,
      status: 'failed',
      output,
      usage,
      error,
    });
    return this.emit({ type: 'response.failed', response });
  }

  cancelled(output: ResponsesOutputItem[], usage: ResponsesUsage): ResponsesEvent {
    const response = buildResponsesObject({
      id: this.id,
      createdAt: this.createdAt,
      model: this.model,
      status: 'cancelled',
      output,
      usage,
    });
    return this.emit({ type: 'response.cancelled', response });
  }
}

function gatewayErrorInfo(error: unknown): { code: string; message: string } {
  if (error instanceof GatewayError) return { code: error.code, message: error.message };
  if (error instanceof ResponsesRequestError) return { code: error.code, message: error.message };
  return { code: 'upstream', message: error instanceof Error ? error.message : '上游失败' };
}

// ---------------------------------------------------------------------------
// ResponsesGateway：复用既有 ChatGateway，不复制凭据/审计逻辑
// ---------------------------------------------------------------------------

export interface ResponsesResult {
  response: ResponsesObject;
  provider: string;
  attempts: number;
}

export interface ResponsesStreamResult {
  status: ResponsesStatus;
  provider: string;
  usage: ResponsesUsage;
  error?: { code: string; message: string };
}

export class ResponsesGateway {
  private readonly gateway: ChatGateway;
  private readonly now: () => Date;

  constructor(gateway: ChatGateway, now: () => Date = () => new Date()) {
    this.gateway = gateway;
    this.now = now;
  }

  async complete(
    request: NormalizedResponsesRequest,
    providerName?: string,
    meta?: UsageContext,
  ): Promise<ResponsesResult> {
    const result = await this.gateway.complete(request.chat, providerName, meta);
    const response = this.fromChatCompletion(result.response);
    return { response, provider: result.provider, attempts: result.attempts };
  }

  fromChatCompletion(source: ChatCompletionResponse): ResponsesObject {
    const output: ResponsesOutputItem[] = [];
    const choice = source.choices[0];
    const message = choice?.message;
    if (message?.content !== null && message?.content !== undefined && message.content !== '') {
      output.push({
        type: 'message',
        id: `msg_${randomUUID()}`,
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: message.content, annotations: [], logprobs: [] }],
      });
    }
    for (const call of message?.tool_calls ?? []) {
      output.push({
        type: 'function_call',
        id: `fc_${randomUUID()}`,
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
        status: 'completed',
      });
    }
    const reason =
      choice?.finish_reason === 'length'
        ? 'max_output_tokens'
        : choice?.finish_reason === 'content_filter'
          ? 'content_filter'
          : undefined;
    return buildResponsesObject({
      id: `resp_${randomUUID()}`,
      createdAt: source.created,
      model: source.model,
      status: reason ? 'incomplete' : 'completed',
      output,
      usage: toResponsesUsage(source.usage),
      incompleteReason: reason,
    });
  }

  /**
   * 流式：逐 chunk 生成 Responses 事件；终态只有 completed / incomplete / cancelled / failed 之一。
   * TAN-11106：onEvent 可返回 Promise（同步回调仍兼容）；逐事件 await 让下游背压暂停上游读取。
   * 暂存/序列/错误/终态语义保持不变，abort 后不再产生新的下游事件。
   */
  async stream(
    request: NormalizedResponsesRequest,
    onEvent: (event: ResponsesEvent) => void | Promise<void>,
    options: {
      provider?: string;
      signal?: AbortSignal;
      meta?: UsageContext;
      model?: string;
    } = {},
  ): Promise<ResponsesStreamResult> {
    const events = new ResponsesEventStream(options.model ?? request.chat.model ?? '', this.now);
    const output: ResponsesOutputItem[] = [];
    const emptyUsage = toResponsesUsage(null);
    let usage = emptyUsage;

    let cancelled = false;
    let aborted = false;
    let streamError: { code: string; message: string } | undefined;

    const onClientAbort = (): void => {
      aborted = true;
    };
    // 先挂 abort 监听：首帧 write 也可能等待下游 drain，期间断开必须能被看到。
    options.signal?.addEventListener('abort', onClientAbort, { once: true });
    const isAborted = (): boolean => aborted || Boolean(options.signal?.aborted);

    /**
     * 把一个事件交给下游。任何可能等待下游 drain 的 await 之后都复查 AbortSignal：
     * 返回 'aborted' 表示本次事件未交付、或交付期间已断开，调用方不得再产生输出帧。
     */
    const emit = async (event: ResponsesEvent): Promise<'sent' | 'aborted'> => {
      if (isAborted()) return 'aborted';
      await onEvent(event);
      return isAborted() ? 'aborted' : 'sent';
    };
    // 终态只交给下游一次；取消终态即使下游已断开也要交给路由层（由路由层丢弃实际写入）。
    const finish = async (
      event: ResponsesEvent,
      result: ResponsesStreamResult,
    ): Promise<ResponsesStreamResult> => {
      await onEvent(event);
      return result;
    };
    const cancelResult = async (): Promise<ResponsesStreamResult> =>
      finish(events.cancelled(output, usage), { status: 'cancelled', provider: '', usage });

    if ((await emit(events.created(output, usage))) === 'aborted') return cancelResult();
    if ((await emit(events.inProgress(output, usage))) === 'aborted') return cancelResult();

    let messageItem: ResponsesMessageItem | undefined;
    let messageIndex = -1;
    const calls = new Map<
      number,
      { item: ResponsesFunctionCallItem; outputIndex: number; emittedDone: boolean }
    >();
    let sawFinish = false;
    let finishReason: string | null = null;

    const drain = async (chunk: ChatCompletionChunk): Promise<void> => {
      if (isAborted()) return;
      if (chunk.usage) usage = toResponsesUsage(chunk.usage);
      const finish = chunk.choices.find((choice) => choice.finish_reason !== null && choice.finish_reason !== undefined)?.finish_reason;
      if (finish !== null && finish !== undefined) {
        sawFinish = true;
        finishReason = String(finish);
      }

      for (const choice of chunk.choices) {
        if (isAborted()) return;
        const delta = choice.delta;
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          if (!messageItem) {
            messageItem = {
              type: 'message',
              id: `msg_${randomUUID()}`,
              status: 'in_progress',
              role: 'assistant',
              content: [{ type: 'output_text', text: '', annotations: [], logprobs: [] }],
            };
            messageIndex = output.length;
            output.push(messageItem);
            if ((await emit(events.outputItemAdded(messageItem, messageIndex))) === 'aborted') return;
            if ((await emit(events.contentPartAdded(messageItem.id, messageIndex, messageItem.content[0]!))) === 'aborted') return;
          }
          // 等待背压期间可能断开：停止产生后续事件，已有 output 仍留给终态收口。
          if (isAborted()) return;
          const part = messageItem.content[0]!;
          part.text += delta.content;
          if ((await emit(events.textDelta(messageItem.id, messageIndex, delta.content))) === 'aborted') return;
        }

        for (const raw of delta.tool_calls ?? []) {
          if (isAborted()) return;
          const rawIndex = Number(raw.index);
          const index = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
          let state = calls.get(index);
          if (!state) {
            const item: ResponsesFunctionCallItem = {
              type: 'function_call',
              id: `fc_${randomUUID()}`,
              call_id: typeof raw.id === 'string' && raw.id ? raw.id : `call_${index + 1}`,
              name: typeof raw.function?.name === 'string' ? raw.function.name : '',
              arguments: '',
              status: 'in_progress',
            };
            const outputIndex = output.length;
            output.push(item);
            state = { item, outputIndex, emittedDone: false };
            calls.set(index, state);
            if ((await emit(events.outputItemAdded(item, outputIndex))) === 'aborted') return;
          } else {
            if (typeof raw.id === 'string' && raw.id) state.item.call_id = raw.id;
            if (typeof raw.function?.name === 'string' && raw.function.name) state.item.name = raw.function.name;
          }
          if (isAborted()) return;
          const args = raw.function?.arguments;
          if (args !== undefined && args !== null && args !== '') {
            const text = typeof args === 'string' ? args : JSON.stringify(args);
            state.item.arguments += text;
            if ((await emit(events.functionArgumentsDelta(state.item.id, state.outputIndex, text))) === 'aborted') return;
          }
        }
      }
    };

    try {
      const result = await this.gateway.stream(
        { ...request.chat, stream: true },
        drain,
        {
          ...(options.provider ? { provider: options.provider } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          meta: options.meta,
        },
      );
      if (result.usage) usage = toResponsesUsage(result.usage);
      cancelled = isAborted();
    } catch (error) {
      cancelled = isAborted();
      if (!cancelled) streamError = gatewayErrorInfo(error);
    } finally {
      options.signal?.removeEventListener('abort', onClientAbort);
    }

    // 客户端取消优先于一切其它终态：只发一次 response.cancelled，不发 completed/incomplete。
    if (cancelled) return cancelResult();

    // 上游错误后不收口为成功：发 error + failed；等待 error 期间断开则改发 cancelled。
    if (streamError) {
      if ((await emit(events.error(streamError))) === 'aborted') return cancelResult();
      return finish(events.failed(output, usage, streamError), {
        status: 'failed',
        provider: '',
        usage,
        error: streamError,
      });
    }

    // 按 output 顺序收口 item：先 arguments/text done，再 content_part/output_item done。
    // 每个收口事件都可能等待下游 drain；返回后必须复查，断开就停发并只收口 cancelled。
    for (const item of output) {
      if (isAborted()) return cancelResult();
      if (item.type === 'function_call') {
        const state = [...calls.values()].find((entry) => entry.item.id === item.id);
        if (state && !state.emittedDone) {
          if ((await emit(events.functionArgumentsDone(item.id, state.outputIndex, item.arguments))) === 'aborted') {
            return cancelResult();
          }
          state.emittedDone = true;
        }
        item.status = 'completed';
        if ((await emit(events.outputItemDone(item, state?.outputIndex ?? output.indexOf(item)))) === 'aborted') {
          return cancelResult();
        }
      } else if (item.type === 'message') {
        const index = output.indexOf(item);
        if ((await emit(events.textDone(item.id, index, item.content[0]?.text ?? ''))) === 'aborted') {
          return cancelResult();
        }
        if ((await emit(events.contentPartDone(item.id, index, item.content[0]!))) === 'aborted') {
          return cancelResult();
        }
        item.status = 'completed';
        if ((await emit(events.outputItemDone(item, index))) === 'aborted') return cancelResult();
      }
    }

    const reason =
      finishReason === 'length'
        ? 'max_output_tokens'
        : finishReason === 'content_filter'
          ? 'content_filter'
          : !sawFinish
            ? 'interrupted'
            : undefined;
    // 收口循环本身也可能在最后一个 await 期间被断开。
    if (isAborted()) return cancelResult();
    if (reason) {
      return finish(events.incomplete(output, usage, reason), {
        status: 'incomplete',
        provider: '',
        usage,
      });
    }
    return finish(events.completed(output, usage), { status: 'completed', provider: '', usage });
  }

  /** 在 SSE 已开始后发生错误时发一个终态 failed（调用方负责关闭流）。 */
  emitFailure(
    events: ResponsesEventStream,
    onEvent: (event: ResponsesEvent) => void,
    output: ResponsesOutputItem[],
    usage: ResponsesUsage,
    error: unknown,
  ): void {
    const info = gatewayErrorInfo(error);
    onEvent(events.error(info));
    onEvent(events.failed(output, usage, info));
  }
}

export { gatewayErrorInfo };
