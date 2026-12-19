import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatMessage,
  ToolCall,
} from './types.ts';

/** 消息归一化失败：路由层转成 400，网关直接调用时由调用方自行处理。 */
export class UnsupportedMessageError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.name = 'UnsupportedMessageError';
    this.path = path;
  }
}

/**
 * OpenAI Chat Completions 的消息/工具调用收敛。
 *
 * - `content` 允许字符串或 text 分段数组；仅接受文本分段，图片等分段明确拒绝。
 * - `tool_calls` 收敛为 `{id,type,function{name,arguments}}`；缺 id 时按顺序回填。
 * - `tool` 消息缺 `tool_call_id` 时，从此前唯一的 assistant 工具调用回填；
 *   同时回填 `name`，供 Google 的 functionResponse 关联。
 */
export function normalizeChatRequest(request: ChatCompletionRequest): ChatCompletionRequest {
  return { ...request, messages: normalizeChatMessages(request.messages) };
}

export function normalizeChatMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) {
    throw new UnsupportedMessageError('messages', 'messages 必须是数组');
  }

  const calls: Array<{ id: string; name: string }> = [];
  const usedCallIds = new Set<string>();

  return raw.map((item, index) => {
    const path = `messages[${index}]`;
    if (!item || typeof item !== 'object') {
      throw new UnsupportedMessageError(path, '消息必须是对象');
    }
    const message = item as Record<string, unknown>;
    const role = message['role'];
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') {
      throw new UnsupportedMessageError(`${path}.role`, `不支持的消息角色：${String(role)}`);
    }

    const out: ChatMessage = {
      role,
      content: normalizeContent(message['content'], `${path}.content`),
    };
    if (typeof message['name'] === 'string' && message['name']) out.name = message['name'];

    if (Array.isArray(message['tool_calls'])) {
      out.tool_calls = message['tool_calls'].map((call, callIndex) => {
        const normalized = normalizeToolCall(call, callIndex + 1, `${path}.tool_calls[${callIndex}]`);
        calls.push({ id: normalized.id, name: normalized.function.name });
        return normalized;
      });
    } else if (message['tool_calls'] !== undefined && message['tool_calls'] !== null) {
      throw new UnsupportedMessageError(`${path}.tool_calls`, 'tool_calls 必须是数组');
    }

    if (role === 'tool') {
      const pending = calls.filter((call) => !usedCallIds.has(call.id));
      let toolCallId = typeof message['tool_call_id'] === 'string' ? message['tool_call_id'] : '';
      if (!toolCallId) {
        if (pending.length !== 1) {
          throw new UnsupportedMessageError(
            `${path}.tool_call_id`,
            'tool 消息缺少 tool_call_id，且无法从历史 assistant tool_calls 唯一回填',
          );
        }
        toolCallId = pending[0]!.id;
      }
      out.tool_call_id = toolCallId;
      usedCallIds.add(toolCallId);
      if (!out.name) {
        out.name = calls.find((call) => call.id === toolCallId)?.name;
      }
    } else if (typeof message['tool_call_id'] === 'string' && message['tool_call_id']) {
      out.tool_call_id = message['tool_call_id'];
    }

    return out;
  });
}

function normalizeContent(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    value.forEach((part, index) => {
      if (typeof part === 'string') {
        parts.push(part);
        return;
      }
      if (!part || typeof part !== 'object') {
        throw new UnsupportedMessageError(`${path}[${index}]`, 'content 分段必须是对象或字符串');
      }
      const segment = part as Record<string, unknown>;
      if ((segment['type'] === 'text' || segment['type'] === 'input_text') && typeof segment['text'] === 'string') {
        parts.push(segment['text']);
        return;
      }
      throw new UnsupportedMessageError(
        `${path}[${index}]`,
        `暂不支持该 content 分段类型：${String(segment['type'])}`,
      );
    });
    return parts.join('');
  }
  throw new UnsupportedMessageError(path, 'content 必须是字符串、文本分段数组或 null');
}

function normalizeToolCall(raw: unknown, index: number, path: string): ToolCall {
  if (!raw || typeof raw !== 'object') {
    throw new UnsupportedMessageError(path, 'tool_call 必须是对象');
  }
  const call = raw as Record<string, unknown>;
  const fn = (call['function'] ?? {}) as Record<string, unknown>;
  const id = typeof call['id'] === 'string' && call['id'] ? call['id'] : `call_generated_${index}`;
  if (typeof fn.name !== 'string' || !fn.name) {
    throw new UnsupportedMessageError(`${path}.function.name`, 'tool_call.function.name 必须是非空字符串');
  }
  const args =
    typeof fn.arguments === 'string'
      ? fn.arguments
      : fn.arguments === undefined
        ? '{}'
        : JSON.stringify(fn.arguments);
  return { id, type: 'function', function: { name: fn.name, arguments: args } };
}

/** 流式 tool_call 增量状态：按 index 回填 id/name，保证 SDK 能聚合并行调用。 */
export interface StreamChunkState {
  toolCallsByIndex: Map<number, { id?: string; name?: string; type?: 'function' }>;
  sawToolCalls: boolean;
  sawFinish: boolean;
}

export function createStreamChunkState(): StreamChunkState {
  return { toolCallsByIndex: new Map(), sawToolCalls: false, sawFinish: false };
}

export function normalizeStreamChunk(
  chunk: ChatCompletionChunk,
  state: StreamChunkState,
): ChatCompletionChunk {
  return {
    ...chunk,
    choices: chunk.choices.map((choice) => {
      const delta = { ...choice.delta };
      const rawToolCalls = delta.tool_calls;
      if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
        state.sawToolCalls = true;
        let nextIndex = Math.max(-1, ...state.toolCallsByIndex.keys());
        const normalizedToolCalls = rawToolCalls.map((raw) => {
          const call = raw as {
            index?: unknown;
            id?: unknown;
            type?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          };
          const rawIndex = Number(call.index);
          const index = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : ++nextIndex;
          const previous = state.toolCallsByIndex.get(index) ?? {};
          const fn = call.function ?? {};
          const id = typeof call.id === 'string' && call.id ? call.id : previous.id;
          const name = typeof fn.name === 'string' && fn.name ? fn.name : previous.name;
          const type = call.type === 'function' || previous.type === 'function' ? ('function' as const) : undefined;
          if (id) previous.id = id;
          if (name) previous.name = name;
          if (type) previous.type = type;
          state.toolCallsByIndex.set(index, previous);

          return {
            ...(id ? { id } : {}),
            ...(type ? { type } : {}),
            ...(index >= 0 ? { index } : {}),
            function: {
              ...(name ? { name } : {}),
              ...(fn.arguments !== undefined
                ? { arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments) }
                : {}),
            },
          };
        }) as NonNullable<ChatCompletionChunk['choices'][number]['delta']['tool_calls']>;
        delta.tool_calls = normalizedToolCalls;
      }
      const finish = choice.finish_reason;
      if (finish !== null && finish !== undefined) state.sawFinish = true;
      const normalizedFinish =
        state.sawToolCalls && finish === 'stop' ? 'tool_calls' : finish ?? null;
      return { ...choice, delta, finish_reason: normalizedFinish };
    }),
  };
}
