import type { RunEventInput } from '@daex/protocol';

/** DSH `--json` 输出的 NDJSON 事件（按 0.2.2-rc.5 实测采样）。 */
export type DshJsonEvent =
  | { type: 'session'; sessionId: string; cwd?: string }
  | {
      type: 'status';
      phase: 'turn_start' | 'step_start' | 'step_end' | 'turn_end';
      turn?: number;
      step?: number;
      usage?: DshUsage;
      reason?: DshReason;
    }
  | { type: 'thinking'; text?: string }
  | { type: 'text'; text: string }
  | { type: 'tool_call'; callId: string; tool: string; input?: unknown }
  | { type: 'tool_result'; callId: string; status?: string; result?: unknown; error?: unknown }
  | { type: 'final'; sessionId?: string; text?: string; reason?: DshReason }
  | { type: 'error'; code?: string; message?: string };

export interface DshUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

export interface DshReason {
  kind?: 'completed' | 'error' | 'aborted' | string;
  error?: { code?: string; message?: string };
}

/** 内嵌形态：CLI headless / 本地 HTTP / WebSocket；降级为原生 agent loop。 */
export type DshEmbedMode = 'cli' | 'http' | 'ws' | 'native';

export interface DshEmbedOptions {
  mode?: DshEmbedMode;
  /** CLI：profile 名，默认 headless。 */
  profile?: string;
  /** CLI：可执行文件，默认 `dsh`。 */
  bin?: string;
  /** 工作目录与额外参数。 */
  cwd?: string;
  extraArgs?: string[];
  /** HTTP / WS 端点（mode=http/ws 时必填）。 */
  endpoint?: string;
  /** 认证头（HTTP/WS）；CLI 用环境变量里的模型 Key，不在此注入。 */
  authToken?: string;
  /** 单轮超时。 */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** 一行 NDJSON → 0..n 个 Daex 事件；坏行返回空数组（由调用方计数）。 */
export function mapDshEvent(event: DshJsonEvent): RunEventInput[] {
  switch (event.type) {
    case 'session':
      return [{ type: 'status', payload: { status: 'running', detail: `session ${event.sessionId}` } }];
    case 'thinking':
      // 推理内容不当正文；仅在非空时作为可折叠 text 输出。
      return event.text && event.text.trim().length > 0
        ? [{ type: 'text', payload: { text: event.text } }]
        : [];
    case 'text':
      return event.text.length > 0 ? [{ type: 'text', payload: { text: event.text } }] : [];
    case 'tool_call':
      return [
        {
          type: 'tool_call',
          payload: {
            callId: event.callId,
            name: event.tool,
            ...(event.input === undefined ? {} : { arguments: event.input }),
          },
        },
      ];
    case 'tool_result':
      return [
        {
          type: 'tool_result',
          payload: {
            callId: event.callId,
            ok: (event.status ?? 'completed') === 'completed' && event.error === undefined,
            ...(event.result === undefined ? {} : { result: event.result }),
            ...(event.error === undefined
              ? {}
              : { error: typeof event.error === 'string' ? event.error : JSON.stringify(event.error) }),
          },
        },
      ];
    case 'status': {
      if (event.phase === 'step_end' && event.usage) {
        return [
          {
            type: 'usage',
            payload: {
              inputTokens: event.usage.inputTokens ?? 0,
              outputTokens: event.usage.outputTokens ?? 0,
            },
          },
        ];
      }
      if (event.phase === 'turn_end' && event.reason?.kind === 'error') {
        return [
          {
            type: 'error',
            payload: {
              code: event.reason.error?.code ?? 'DSH_TURN_FAILED',
              message: event.reason.error?.message ?? 'DSH 本轮失败',
              retryable: false,
            },
          },
        ];
      }
      return [];
    }
    case 'final': {
      // 只做收尾：正文由 text 事件流式给出，final.text 与 text 重复，不能二次输出。
      const out: RunEventInput[] = [];
      if (event.reason?.kind === 'error') {
        out.push({
          type: 'error',
          payload: {
            code: event.reason.error?.code ?? 'DSH_FAILED',
            message: event.reason.error?.message ?? 'DSH 执行失败',
            retryable: false,
          },
        });
      }
      out.push({
        type: 'done',
        payload: { status: event.reason?.kind === 'error' ? 'failed' : 'succeeded' },
      });
      return out;
    }
    case 'error':
      return [
        {
          type: 'error',
          payload: {
            code: event.code ?? 'DSH_ERROR',
            message: event.message ?? 'DSH 错误',
            retryable: false,
          },
        },
      ];
    default:
      return [];
  }
}

/** 解析一段 NDJSON；坏行计入 invalid，不抛错。 */
export function parseDshJsonl(chunk: string): { events: DshJsonEvent[]; invalid: number } {
  const events: DshJsonEvent[] = [];
  let invalid = 0;
  for (const line of chunk.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && typeof (parsed as { type?: unknown }).type === 'string') {
        events.push(parsed as DshJsonEvent);
      } else {
        invalid += 1;
      }
    } catch {
      invalid += 1;
    }
  }
  return { events, invalid };
}

/** 把命令行拼装与版本探测独立出来，便于单测与文档引用。 */
export function buildDshCliArgs(options: DshEmbedOptions, task: string | null): string[] {
  const args = ['--profile', options.profile ?? 'headless', '--json'];
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  args.push(task === null ? '-' : task);
  return args;
}

export function resolveDshBin(options: DshEmbedOptions = {}): string {
  return options.bin?.trim() || options.env?.['DAEX_DSH_BIN']?.trim() || process.env['DAEX_DSH_BIN']?.trim() || 'dsh';
}

/** 版本兼容窗口：spike 实测 0.2.2-rc.5；仅 0.2.x 视为已验证，0.3+/1.x 一律降级。 */
export function isSupportedDshVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major === 0 && minor === 2;
}
