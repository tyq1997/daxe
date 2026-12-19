import {
  extractData,
  type TranslateContext,
  type Translator,
  type UpstreamRequest,
} from './base.ts';
import { normalizeUsage } from './openai.ts';
import type { ChatCompletionChunk, ChatCompletionResponse, ChatMessage, ToolCall } from '../types.ts';

/**
 * Google Gemini generateContent 适配。
 *
 * 差异点：
 * - 角色是 user / model，system 放 systemInstruction；
 * - assistant 的工具调用是 parts[].functionCall，工具结果是 parts[].functionResponse（role=user）；
 * - 响应在 candidates[0].content.parts，可能多段；
 * - 流式是 `alt=sse` 下的 data 行，每行一个完整的 candidate 增量。
 */
export const googleTranslator: Translator = {
  family: 'google',

  buildRequest(ctx: TranslateContext): UpstreamRequest {
    const system = ctx.request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content ?? '')
      .join('\n\n');

    const contents = ctx.request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => toGoogleContent(m));

    const body: Record<string, unknown> = {
      contents,
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig: {
        ...(ctx.request.temperature !== undefined ? { temperature: ctx.request.temperature } : {}),
        ...(ctx.request.max_tokens !== undefined ? { maxOutputTokens: ctx.request.max_tokens } : {}),
      },
    };

    if (ctx.request.tools?.length) {
      body['tools'] = [
        {
          functionDeclarations: ctx.request.tools.map((tool) => ({
            name: tool.function.name,
            description: tool.function.description ?? '',
            parameters: tool.function.parameters ?? { type: 'object', properties: {} },
          })),
        },
      ];
    }

    const method = ctx.request.stream === true ? 'streamGenerateContent' : 'generateContent';
    const suffix = ctx.request.stream === true ? '?alt=sse' : '';
    return {
      url: `${ctx.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(ctx.model)}:${method}${suffix}`,
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': ctx.apiKey,
      },
      body,
    };
  },

  parseResponse(body, ctx): ChatCompletionResponse {
    return fromCandidate(body, ctx);
  },

  parseStreamLine(line, ctx): ChatCompletionChunk | null {
    const data = extractData(line);
    if (!data || data === '[DONE]') return null;
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return null;
    }
    const full = fromCandidate(raw, ctx);
    const choice = full.choices[0];
    if (!choice) return null;
    return {
      id: full.id,
      object: 'chat.completion.chunk',
      created: full.created,
      model: full.model,
      choices: [
        {
          index: 0,
          delta: {
            ...(choice.message.content ? { content: choice.message.content } : {}),
            ...(choice.message.tool_calls ? { tool_calls: choice.message.tool_calls } : {}),
          },
          finish_reason: choice.finish_reason,
        },
      ],
      ...(full.usage.total_tokens > 0 ? { usage: full.usage } : {}),
      ...(full.upstreamModel ? { upstreamModel: full.upstreamModel } : {}),
    };
  },
};

/** OpenAI 消息 → Google content（含工具调用与工具结果）。 */
function toGoogleContent(m: ChatMessage): { role: 'user' | 'model'; parts: unknown[] } {
  if (m.role === 'tool') {
    return {
      role: 'user',
      parts: [
        {
          functionResponse: {
            // Google 要求用函数名而不是 call id 关联结果；优先用 name，缺省回退 call_id。
            name: m.name ?? m.tool_call_id ?? 'tool',
            response: { result: m.content ?? '' },
          },
        },
      ],
    };
  }

  if (m.role === 'assistant' && m.tool_calls?.length) {
    const parts: unknown[] = [];
    if (m.content) parts.push({ text: m.content });
    for (const call of m.tool_calls) {
      parts.push({
        functionCall: { name: call.function.name, args: safeJson(call.function.arguments) },
      });
    }
    return { role: 'model', parts };
  }

  return { role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content ?? '' }] };
}

function safeJson(text: string): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function fromCandidate(
  body: unknown,
  ctx: { model: string; id: string; created: number },
): ChatCompletionResponse {
  const raw = (body ?? {}) as Record<string, unknown>;
  const candidates = Array.isArray(raw['candidates']) ? (raw['candidates'] as Array<Record<string, unknown>>) : [];
  const first = candidates[0] ?? {};
  const content = (first['content'] ?? {}) as Record<string, unknown>;
  const parts = Array.isArray(content['parts']) ? (content['parts'] as Array<Record<string, unknown>>) : [];

  const text = parts
    .filter((p) => typeof p['text'] === 'string')
    .map((p) => String(p['text']))
    .join('');

  const toolCalls: ToolCall[] = parts
    .filter((p) => p['functionCall'])
    .map((p, index) => {
      const call = p['functionCall'] as Record<string, unknown>;
      return {
        id: `call_${index}`,
        type: 'function' as const,
        function: { name: String(call['name'] ?? ''), arguments: JSON.stringify(call['args'] ?? {}) },
      };
    });

  const finish = typeof first['finishReason'] === 'string' ? first['finishReason'] : null;
  return {
    id: ctx.id,
    object: 'chat.completion',
    created: ctx.created,
    model: ctx.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text.length > 0 ? text : null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: mapFinish(finish, toolCalls.length > 0),
      },
    ],
    usage: normalizeUsage(raw['usageMetadata']),
    ...(typeof raw['modelVersion'] === 'string' && raw['modelVersion']
      ? { upstreamModel: raw['modelVersion'] }
      : {}),
  };
}

function mapFinish(finish: string | null, hasToolCalls: boolean): string | null {
  if (hasToolCalls) return 'tool_calls';
  switch (finish) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    default:
      return finish;
  }
}