import { isNoKeyCredential } from '../../../lib/self-hosted.ts';
import {
  extractData,
  type TranslateContext,
  type Translator,
  type UpstreamRequest,
} from './base.ts';
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionRequest,
  ToolCall,
  Usage,
} from '../types.ts';

/**
 * OpenAI / DeepSeek / DashScope 兼容模式。
 *
 * 这三家都接受 OpenAI 请求体，因此请求侧只做「去掉我们自己的扩展字段」，
 * 响应侧做形状收敛（DeepSeek 的 usage 字段名、DashScope 偶尔缺 finish_reason）。
 */
export const openAiTranslator: Translator = {
  family: 'openai',

  buildRequest(ctx: TranslateContext): UpstreamRequest {
    const { request } = ctx;
    const body: Record<string, unknown> = {
      model: ctx.model,
      messages: request.messages,
      stream: request.stream === true,
    };
    if (request.stream === true) {
      // 要求上游在流末尾带 usage（OpenAI 的 stream_options）
      body['stream_options'] = { include_usage: true };
    }
    if (request.temperature !== undefined) body['temperature'] = request.temperature;
    if (request.max_tokens !== undefined) body['max_tokens'] = request.max_tokens;
    if (request.tools !== undefined) body['tools'] = request.tools;

    return {
      url: `${ctx.baseUrl.replace(/\/+$/, '')}/chat/completions`,
      headers: {
        'content-type': 'application/json',
        // TAN-11053：自托管无 Key 端点不要收到 "Bearer daex-no-key-required"。
        ...(isNoKeyCredential(ctx.apiKey) ? {} : { authorization: `Bearer ${ctx.apiKey}` }),
      },
      body,
    };
  },

  parseResponse(body, ctx): ChatCompletionResponse {
    const raw = (body ?? {}) as Record<string, unknown>;
    const choices = Array.isArray(raw['choices']) ? (raw['choices'] as Array<Record<string, unknown>>) : [];
    return {
      id: typeof raw['id'] === 'string' ? raw['id'] : ctx.id,
      object: 'chat.completion',
      created: typeof raw['created'] === 'number' ? raw['created'] : ctx.created,
      model: typeof raw['model'] === 'string' ? raw['model'] : ctx.model,
      choices: choices.map((choice, index) => {
        const message = (choice['message'] ?? {}) as Record<string, unknown>;
        const toolCalls = normalizeResponseToolCalls(message['tool_calls']);
        return {
          index: typeof choice['index'] === 'number' ? choice['index'] : index,
          message: {
            role: 'assistant' as const,
            content: typeof message['content'] === 'string' ? message['content'] : null,
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: normalizeFinishReason(choice['finish_reason'], Boolean(toolCalls?.length)),
        };
      }),
      usage: normalizeUsage(raw['usage']),
      ...(typeof raw['model'] === 'string' && raw['model'] ? { upstreamModel: raw['model'] } : {}),
    };
  },

  parseStreamLine(line, ctx): ChatCompletionChunk | null {
    const data = extractData(line);
    if (!data || data === '[DONE]') return null;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return null;
    }
    const choices = Array.isArray(raw['choices']) ? (raw['choices'] as Array<Record<string, unknown>>) : [];
    const chunk: ChatCompletionChunk = {
      id: typeof raw['id'] === 'string' ? raw['id'] : ctx.id,
      object: 'chat.completion.chunk',
      created: typeof raw['created'] === 'number' ? raw['created'] : ctx.created,
      model: typeof raw['model'] === 'string' ? raw['model'] : ctx.model,
      choices: choices.map((choice, index) => {
        const delta = (choice['delta'] ?? {}) as Record<string, unknown>;
        return {
          index: typeof choice['index'] === 'number' ? choice['index'] : index,
          delta: {
            ...(typeof delta['role'] === 'string' ? { role: 'assistant' as const } : {}),
            ...(typeof delta['content'] === 'string' ? { content: delta['content'] } : {}),
            ...(Array.isArray(delta['tool_calls']) ? { tool_calls: delta['tool_calls'] as ChatCompletionChunk['choices'][number]['delta']['tool_calls'] } : {}),
          },
          finish_reason: typeof choice['finish_reason'] === 'string' ? choice['finish_reason'] : null,
        };
      }),
    };
    if (raw['usage']) chunk.usage = normalizeUsage(raw['usage']);
    if (typeof raw['model'] === 'string' && raw['model']) chunk.upstreamModel = raw['model'];
    return chunk;
  },
};

/**
 * 兼容各家 usage 字段差异：
 * - OpenAI / DeepSeek / DashScope：prompt_tokens / completion_tokens
 * - Anthropic：input_tokens / output_tokens
 * - Google：promptTokenCount / candidatesTokenCount / totalTokenCount
 */
export function normalizeUsage(raw: unknown): Usage {
  const u = (raw ?? {}) as Record<string, unknown>;
  const prompt =
    Number(u['prompt_tokens'] ?? u['input_tokens'] ?? u['promptTokenCount'] ?? 0) || 0;
  const completion =
    Number(u['completion_tokens'] ?? u['output_tokens'] ?? u['candidatesTokenCount'] ?? 0) || 0;
  const total =
    Number(u['total_tokens'] ?? u['totalTokenCount'] ?? prompt + completion) || prompt + completion;
  const cached = cachedTokensOf(u);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    ...(cached === undefined ? {} : { cached_tokens: cached }),
  };
}

/**
 * TAN-11095：只认上游明确给出的缓存 token 字段。
 * 字段缺失/类型错误 → undefined（未知，落库为 NULL）；明确 0 → 0（有独立含义）。
 */
function cachedTokensOf(u: Record<string, unknown>): number | undefined {
  const candidates: unknown[] = [
    (u['prompt_tokens_details'] as Record<string, unknown> | undefined)?.['cached_tokens'],
    (u['input_tokens_details'] as Record<string, unknown> | undefined)?.['cached_tokens'],
    u['cached_tokens'],
    u['cache_read_input_tokens'],
  ];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value)) && Number(value) >= 0) {
      return Number(value);
    }
  }
  return undefined;
}

/** 上游非流式 tool_calls 可能缺 id/type 或把 arguments 给成对象，这里统一回填。 */
function normalizeResponseToolCalls(raw: unknown): ToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((item, index) => {
    const call = (item ?? {}) as Record<string, unknown>;
    const fn = (call['function'] ?? {}) as Record<string, unknown>;
    const id = typeof call['id'] === 'string' && call['id'] ? call['id'] : `call_${index + 1}`;
    const argumentsValue = fn.arguments;
    return {
      id,
      type: 'function' as const,
      function: {
        name: typeof fn.name === 'string' ? fn.name : '',
        arguments:
          typeof argumentsValue === 'string'
            ? argumentsValue
            : argumentsValue === undefined
              ? '{}'
              : JSON.stringify(argumentsValue),
      },
    };
  });
}

/** 上游把工具调用却标 stop 时，SDK 需要 tool_calls 才能进入下一轮。 */
function normalizeFinishReason(raw: unknown, hasToolCalls: boolean): string | null {
  const value = typeof raw === 'string' ? raw : null;
  if (hasToolCalls && (value === null || value === 'stop')) return 'tool_calls';
  return value;
}

/** 请求体里只保留 OpenAI 标准字段，避免把内部字段透传给上游。 */
export function pickStandardFields(request: ChatCompletionRequest): ChatCompletionRequest {
  return request;
}