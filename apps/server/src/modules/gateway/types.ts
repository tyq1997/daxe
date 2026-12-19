/** 网关对外契约：请求/响应/流式块全部按 OpenAI 形状定义，内部再翻译到各家。 */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  tools?: Array<{ type: 'function'; function: { name: string; description?: string; parameters?: unknown } }>;
  [key: string]: unknown;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /**
   * TAN-11095：上游明示的缓存/命中 token。
   * 未上报时为 undefined（未知）；上游明确返回 0 时保留 0，二者语义不同。
   */
  cached_tokens?: number;
}

export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] };
    finish_reason: string | null;
  }>;
  usage: Usage;
  /** TAN-11095：上游响应里真实回读的 model；缺失为 undefined（未知），不用请求模型顶替。 */
  upstreamModel?: string;
}

export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: { role?: 'assistant'; content?: string; tool_calls?: Array<Partial<ToolCall> & { index?: number }> };
    finish_reason: string | null;
  }>;
  usage?: Usage;
  /** TAN-11095：该帧上游回读的模型；缺失为 undefined（未知）。 */
  upstreamModel?: string;
}

/** 错误归一码：与验收要求一致（auth / rate_limit / context_length / network / upstream）。 */
export type GatewayErrorCode = 'auth' | 'rate_limit' | 'context_length' | 'network' | 'upstream';

/**
 * OpenAI SDK 能识别的错误包络：message/type/param/code 必填，
 * 额外保留 `provider` / `details` 作为 Daxe 扩展，不影响旧客户端按 code 分支。
 */
export function openAiErrorPayload(
  code: string,
  message: string,
  options: { type?: string; param?: string | null; details?: unknown; provider?: string } = {},
): { error: Record<string, unknown> } {
  return {
    error: {
      message,
      type: options.type ?? 'invalid_request_error',
      param: options.param ?? null,
      code,
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.details === undefined ? {} : { details: options.details }),
    },
  };
}

const GATEWAY_ERROR_TYPE: Record<GatewayErrorCode, string> = {
  auth: 'authentication_error',
  rate_limit: 'rate_limit_error',
  context_length: 'invalid_request_error',
  network: 'api_error',
  upstream: 'api_error',
};

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status: number;
  readonly provider?: string;
  readonly retryable: boolean;

  constructor(
    code: GatewayErrorCode,
    message: string,
    options: { status?: number; provider?: string; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.status = options.status ?? (code === 'rate_limit' ? 429 : code === 'auth' ? 401 : 502);
    this.provider = options.provider;
    this.retryable = options.retryable ?? (code === 'rate_limit' || code === 'network');
  }

  toJSON(): Record<string, unknown> {
    return openAiErrorPayload(this.code, this.message, {
      type: GATEWAY_ERROR_TYPE[this.code],
      ...(this.provider ? { provider: this.provider } : {}),
    });
  }
}

/** provider 家族：决定用哪个 translator。 */
export type ProviderFamily = 'openai' | 'anthropic' | 'google' | 'dashscope';

export function detectFamily(provider: string): ProviderFamily {
  const key = provider.toLowerCase();
  if (key.includes('anthropic') || key.includes('claude')) return 'anthropic';
  if (key.includes('google') || key.includes('gemini')) return 'google';
  if (key.includes('dashscope') || key.includes('qwen') || key.includes('bailian')) return 'dashscope';
  return 'openai';
}