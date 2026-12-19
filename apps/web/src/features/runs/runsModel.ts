/** 运行控制台的纯逻辑：日志分级/过滤、工具调用配对、汇总、事件合并。 */
import type { RunState } from './api.ts';

export const RUN_STATE_LABELS: Record<RunState, string> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  canceled: '已取消',
};

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogLine {
  seq: number;
  at: string;
  level: LogLevel;
  text: string;
}

export interface RunSummaryInput {
  state: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  costMicroYuan?: number;
}

export interface RunSummary {
  state: string;
  durationMs: number;
  tokens: number;
  costYuan: number;
  exitCode: number | null;
  durationText: string;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function detectLevel(text: string): LogLevel {
  if (/\b(error|fatal|失败|异常)\b/i.test(text) || /^\s*E\//.test(text)) return 'error';
  if (/\b(warn|warning|警告)\b/i.test(text) || /^\s*W\//.test(text)) return 'warn';
  if (/\b(debug|trace)\b/i.test(text)) return 'debug';
  return 'info';
}

/**
 * 把 run events 里的文本事件展开成日志行。
 * 非文本事件（tool_call/tool_result/status）不在这里渲染。
 */
export function toLogLines(events: readonly { seq: number; type: string; payload: unknown; at: string }[]): LogLine[] {
  const lines: LogLine[] = [];
  for (const event of events) {
    if (event.type !== 'text' && event.type !== 'log' && event.type !== 'stderr') continue;
    const payload = event.payload as { text?: unknown; line?: unknown } | null;
    const raw = typeof payload?.text === 'string' ? payload.text : typeof payload?.line === 'string' ? payload.line : '';
    if (!raw) continue;
    for (const text of raw.split('\n')) {
      if (!text.trim()) continue;
      lines.push({ seq: event.seq, at: event.at, level: detectLevel(text), text });
    }
  }
  return lines;
}

/** 级别过滤：minLevel 及以上；`all` 不过滤。 */
export function filterLines(lines: readonly LogLine[], minLevel: LogLevel | 'all'): LogLine[] {
  if (minLevel === 'all') return [...lines];
  return lines.filter((line) => LEVEL_ORDER[line.level] >= LEVEL_ORDER[minLevel]);
}

/** 按 seq 合并增量事件（SSE 重连会重放，必须去重）。 */
export function mergeEvents<T extends { seq: number }>(existing: readonly T[], incoming: readonly T[]): T[] {
  const bySeq = new Map<number, T>();
  for (const event of existing) bySeq.set(event.seq, event);
  for (const event of incoming) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export interface ToolCallCard {
  callId: string;
  name: string;
  input: unknown;
  output: unknown;
  status: 'running' | 'ok' | 'error';
  durationMs: number | null;
}

interface ToolEvent {
  seq: number;
  type: string;
  payload: unknown;
  at: string;
}

/**
 * 工具调用配对：`tool_call` 建立卡片，`tool_result` 按 callId 回填输出/耗时。
 * 找不到对应 call 的 result 也会生成卡片（避免丢日志）。
 */
export function groupToolCalls(events: readonly ToolEvent[]): ToolCallCard[] {
  const cards = new Map<string, ToolCallCard>();
  for (const event of events) {
    const payload = (event.payload ?? {}) as {
      callId?: string;
      id?: string;
      name?: string;
      input?: unknown;
      arguments?: unknown;
      output?: unknown;
      result?: unknown;
      ok?: boolean;
      error?: string;
      durationMs?: number;
    };
    const callId = payload.callId ?? payload.id;
    if (!callId) continue;

    if (event.type === 'tool_call') {
      cards.set(callId, {
        callId,
        name: payload.name ?? 'tool',
        input: payload.input ?? payload.arguments,
        output: undefined,
        status: 'running',
        durationMs: null,
      });
    } else if (event.type === 'tool_result') {
      const current = cards.get(callId) ?? {
        callId,
        name: payload.name ?? 'tool',
        input: undefined,
        output: undefined,
        status: 'running' as const,
        durationMs: null,
      };
      cards.set(callId, {
        ...current,
        output: payload.output ?? payload.result,
        status: payload.error || payload.ok === false ? 'error' : 'ok',
        durationMs: payload.durationMs ?? null,
      });
    }
  }
  return [...cards.values()];
}

export function summarizeRun(run: RunSummaryInput): RunSummary {
  const started = run.startedAt ? Date.parse(run.startedAt) : Number.NaN;
  const finished = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  const durationMs =
    Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, finished - started) : 0;
  const tokens = (run.inputTokens ?? 0) + (run.outputTokens ?? 0);
  return {
    state: run.state,
    durationMs,
    tokens,
    costYuan: (run.costMicroYuan ?? 0) / 1_000_000,
    exitCode: run.exitCode ?? null,
    durationText: formatDuration(durationMs),
  };
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}m${String(rest).padStart(2, '0')}s`;
}

export function formatCost(yuan: number): string {
  return yuan <= 0 ? '¥0' : `¥${yuan.toFixed(yuan < 0.01 ? 6 : 2)}`;
}

/** 运行状态是否已结束（决定是否停止 SSE）。 */
export function isTerminal(state: string): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'canceled';
}
