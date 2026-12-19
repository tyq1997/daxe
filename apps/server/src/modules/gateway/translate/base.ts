import { GatewayError, type ChatCompletionRequest, type ChatCompletionResponse, type ChatCompletionChunk, type ProviderFamily } from '../types.ts';

export interface UpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface TranslateContext {
  baseUrl: string;
  apiKey: string;
  model: string;
  request: ChatCompletionRequest;
}

/** 各 family 的请求构造 + 响应归一 + 流式归一。 */
export interface Translator {
  readonly family: ProviderFamily;
  buildRequest(ctx: TranslateContext): UpstreamRequest;
  /** 非流式：把上游响应体解析成 OpenAI 形状。 */
  parseResponse(body: unknown, ctx: { model: string; id: string; created: number }): ChatCompletionResponse;
  /** 流式：把上游一行数据翻译成 OpenAI chunk（返回 null 表示忽略该行）。 */
  parseStreamLine(line: string, ctx: { model: string; id: string; created: number }): ChatCompletionChunk | null;
}

/** 上游错误体解析成归一错误；各 family 的错误结构不同，统一在这里收敛。 */
export function normalizeError(
  status: number,
  body: unknown,
  provider: string,
): GatewayError {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  const lower = text.toLowerCase();

  if (status === 401 || status === 403 || lower.includes('invalid api key') || lower.includes('unauthorized')) {
    return new GatewayError('auth', `上游鉴权失败（${status}）：请检查该 provider 的 API Key`, { status: 401, provider });
  }
  if (status === 429 || lower.includes('rate limit') || lower.includes('quota')) {
    return new GatewayError('rate_limit', `上游限流（${status}），已重试仍失败，请稍后再试`, { status: 429, provider, retryable: true });
  }
  if (
    lower.includes('context length') ||
    lower.includes('context_length') ||
    lower.includes('maximum context') ||
    lower.includes('too many tokens')
  ) {
    return new GatewayError('context_length', '请求超出模型上下文长度，请缩短对话或改用更大窗口的模型', {
      status: 400,
      provider,
      retryable: false,
    });
  }
  if (status >= 500) {
    return new GatewayError('upstream', `上游服务错误（${status}），请稍后重试`, { status: 502, provider, retryable: true });
  }
  return new GatewayError('upstream', `上游返回错误（${status}）：${text.slice(0, 300) || '无响应体'}`, {
    status: 502,
    provider,
    retryable: false,
  });
}

export function networkError(error: unknown, provider: string): GatewayError {
  const message = error instanceof Error ? error.message : String(error);
  return new GatewayError('network', `连接上游失败：${message}`, { status: 502, provider, retryable: true });
}

/** 解析 SSE 的 `data:` 行；非 data 行返回 null。 */
export function extractData(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const payload = trimmed.slice(5).trim();
  return payload.length > 0 ? payload : null;
}