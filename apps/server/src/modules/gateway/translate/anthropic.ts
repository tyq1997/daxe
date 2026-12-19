import {
  extractData,
  type TranslateContext,
  type Translator,
  type UpstreamRequest,
} from './base.ts';
import { normalizeUsage } from './openai.ts';
import type { ChatCompletionChunk, ChatCompletionResponse, ChatMessage, ToolCall } from '../types.ts';

/**
 * Anthropic Messages API 适配。
 *
 * 差异点：
 * - system 是顶层字段，不在 messages 里；
 * - assistant 的工具调用是 `tool_use` block，工具结果必须是 `user` 消息里的 `tool_result` block；
 * - 响应 content 是 block 数组（text / tool_use），要摊平成 OpenAI 的 content + tool_calls；
 * - 流式事件：content_block_start(tool_use) / input_json_delta / content_block_delta / message_delta。
 */
export const anthropicTranslator: Translator = {
  family: 'anthropic',

  buildRequest(ctx: TranslateContext): UpstreamRequest {
    const system = ctx.request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content ?? '')
      .join('\n\n');

    const messages = ctx.request.messages
      .filter((m) => m.role !== 'system')
      .map((m: ChatMessage) => toAnthropicMessage(m))
      .filter((m) => m.content.length > 0 || m.role === 'assistant');

    const body: Record<string, unknown> = {
      model: ctx.model,
      max_tokens: ctx.request.max_tokens ?? 1024,
      messages,
      ...(system ? { system } : {}),
      ...(ctx.request.temperature !== undefined ? { temperature: ctx.request.temperature } : {}),
      ...(ctx.request.stream === true ? { stream: true } : {}),
    };

    if (ctx.request.tools?.length) {
      body['tools'] = ctx.request.tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description ?? '',
        input_schema: tool.function.parameters ?? { type: 'object', properties: {} },
      }));
    }

    return {
      url: `${ctx.baseUrl.replace(/\/+$/, '')}/messages`,
      headers: {
        'content-type': 'application/json',
        'x-api-key': ctx.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body,
    };
  },

  parseResponse(body, ctx): ChatCompletionResponse {
    const raw = (body ?? {}) as Record<string, unknown>;
    const blocks = Array.isArray(raw['content']) ? (raw['content'] as Array<Record<string, unknown>>) : [];

    const text = blocks
      .filter((b) => b['type'] === 'text')
      .map((b) => String(b['text'] ?? ''))
      .join('');

    const toolCalls: ToolCall[] = blocks
      .filter((b) => b['type'] === 'tool_use')
      .map((b) => ({
        id: String(b['id'] ?? ''),
        type: 'function' as const,
        function: { name: String(b['name'] ?? ''), arguments: JSON.stringify(b['input'] ?? {}) },
      }));

    const stopReason = typeof raw['stop_reason'] === 'string' ? raw['stop_reason'] : null;
    return {
      id: typeof raw['id'] === 'string' ? raw['id'] : ctx.id,
      object: 'chat.completion',
      created: ctx.created,
      model: typeof raw['model'] === 'string' ? raw['model'] : ctx.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: text.length > 0 ? text : null,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: mapStopReason(stopReason, toolCalls.length > 0),
        },
      ],
      usage: normalizeUsage(raw['usage']),
      ...(typeof raw['model'] === 'string' && raw['model'] ? { upstreamModel: raw['model'] } : {}),
    };
  },

  parseStreamLine(line, ctx): ChatCompletionChunk | null {
    const data = extractData(line);
    if (!data) return null;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return null;
    }

    const type = String(event['type'] ?? '');

    if (type === 'content_block_start') {
      const block = (event['content_block'] ?? {}) as Record<string, unknown>;
      if (block['type'] !== 'tool_use') return null;
      const index = Number(event['index'] ?? 0);
      return chunk(ctx, {
        tool_calls: [
          {
            index,
            id: String(block['id'] ?? ''),
            type: 'function',
            function: { name: String(block['name'] ?? ''), arguments: '' },
          },
        ],
      }, null);
    }

    if (type === 'content_block_delta') {
      const delta = (event['delta'] ?? {}) as Record<string, unknown>;
      const index = Number(event['index'] ?? 0);
      if (delta['type'] === 'text_delta') {
        return chunk(ctx, { content: String(delta['text'] ?? '') }, null);
      }
      if (delta['type'] === 'input_json_delta') {
        return chunk(ctx, {
          tool_calls: [{ index, function: { name: '', arguments: String(delta['partial_json'] ?? '') } }],
        }, null);
      }
      return null;
    }

    if (type === 'message_delta') {
      const delta = (event['delta'] ?? {}) as Record<string, unknown>;
      const stop = typeof delta['stop_reason'] === 'string' ? delta['stop_reason'] : null;
      const out = chunk(ctx, {}, mapStopReason(stop, false));
      // Anthropic 的 usage 在 message_delta 上（message_start 只有 input_tokens），
      // 这里归一后塞进 chunk.usage，让上层能记账。
      const usage = normalizeUsage(event['usage']);
      if (usage.total_tokens > 0) out.usage = usage;
      return out;
    }

    return null;
  },
};

function toAnthropicMessage(m: ChatMessage): { role: 'user' | 'assistant'; content: unknown[] } {
  if (m.role === 'tool') {
    return {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: m.tool_call_id ?? '', content: m.content ?? '' },
      ],
    };
  }

  if (m.role === 'assistant' && m.tool_calls?.length) {
    const blocks: unknown[] = [];
    if (m.content) blocks.push({ type: 'text', text: m.content });
    for (const call of m.tool_calls) {
      blocks.push({
        type: 'tool_use',
        id: call.id,
        name: call.function.name,
        input: safeJson(call.function.arguments),
      });
    }
    return { role: 'assistant', content: blocks };
  }

  return { role: m.role === 'assistant' ? 'assistant' : 'user', content: [{ type: 'text', text: m.content ?? '' }] };
}

function safeJson(text: string): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function chunk(
  ctx: { model: string; id: string; created: number },
  delta: ChatCompletionChunk['choices'][number]['delta'],
  finishReason: string | null,
): ChatCompletionChunk {
  return {
    id: ctx.id,
    object: 'chat.completion.chunk',
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function mapStopReason(stop: string | null, hasToolCalls: boolean): string | null {
  if (hasToolCalls) return 'tool_calls';
  switch (stop) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    default:
      return stop;
  }
}