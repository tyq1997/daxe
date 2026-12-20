import type { AgentFaultCode, RunEvent, RunEventInput } from '@daex/protocol';

/** 适配器能力声明；supervisor 只按这些能力调度，不猜 CLI/API 差异。 */
export interface AgentCapabilities {
  /** 是否支持逐段文本事件。 */
  streaming: boolean;
  /** 是否会上报 tool_call/tool_result。 */
  toolCalls: boolean;
  /** 是否支持 resume（从 Last-Event-ID 继续）。 */
  resumable: boolean;
}

/** 一次 start/resume 的上下文；emit 会由 supervisor 分配 seq 并持久化。 */
export interface AgentRunInput {
  runId: string;
  prompt: string;
  signal: AbortSignal;
  /** 适配器只负责产出业务事件；seq/id/at 由 supervisor 统一生成。 */
  emit: (event: RunEventInput) => void;
  /** 长任务心跳；supervisor 用它判断适配器是否还活着。 */
  heartbeat: () => void;
}

/** 适配器结束结果；协议适配器可直接报告终态，CLI 可仅提供退出码。 */
export interface AgentRunResult {
  exitCode: number | null;
  signal?: string | null;
  status?: 'succeeded' | 'failed' | 'canceled';
  errorCode?: string;
  errorMessage?: string;
  /** TAN-11214：结构化账号故障码；供冷却状态机 / 安全接力直接使用。 */
  faultCode?: AgentFaultCode;
  /** 上游额度/限流可解析出的重置时间（ISO 8601 UTC）。 */
  resetAt?: string;
}

export interface AgentAdapter {
  readonly id: string;
  readonly name: string;
  /** 探测 CLI/API 是否可用；false 时 supervisor 拒绝入队。 */
  detect(): Promise<boolean>;
  capabilities(): AgentCapabilities;
  start(input: AgentRunInput): Promise<AgentRunResult>;
  cancel(runId: string): Promise<void>;
  /** 断线重连：从 lastEventId 之后继续；不支持时抛错由 supervisor 记录。 */
  resume(runId: string, lastEventId: number, input: AgentRunInput): Promise<AgentRunResult>;
}

/** run_events 的持久化抽象；生产用 SQLite，测试可用内存实现。 */
export interface RunEventStore {
  append(event: RunEvent): void;
  /** 返回 seq > afterSeq 的事件，按 seq 升序。 */
  list(runId: string, afterSeq?: number): RunEvent[];
  lastSeq(runId: string): number;
}

/** 进程适配器的命令描述；supervisor 负责 spawn/kill 树。 */
export interface ProcessSpec {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}
