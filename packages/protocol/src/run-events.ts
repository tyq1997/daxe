/** 统一 RunEvent：CLI / API 适配器都通过这组事件向监管器与前端输出。 */

export const RUN_EVENT_TYPES = [
  'status',
  'approval_required',
  'text',
  'tool_call',
  'tool_result',
  'usage',
  'artifact',
  'error',
  'done',
] as const;

export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

export type RunLifecycleStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'timeout';

/**
 * 账号级故障码：用于驱动账号冷却、熔断与安全接力。
 * - quota-exhausted / rate-limited：可接力（按 resetAt 或退避等待）；
 * - credentials-missing / permission-denied：立即熔断，等待人工处理登录或风控。
 */
export const AGENT_FAULT_CODES = [
  'quota-exhausted',
  'rate-limited',
  'credentials-missing',
  'permission-denied',
] as const;
export type AgentFaultCode = (typeof AGENT_FAULT_CODES)[number];

export interface RunEventPayloads {
  status: { status: RunLifecycleStatus; detail?: string; upstreamSessionId?: string };
  /** TAN-11057：App Server 服务端发起的一次性审批请求；决定走 approval 路由。 */
  approval_required: {
    /** 协议层审批 id；缺失时不填，不用 itemId / wire id 顶替。 */
    approvalId?: string;
    /** JSON-RPC wire request id，单次授权的绑定主体。 */
    requestId?: string;
    method?: string;
    command?: string;
    cwd?: string;
    reason?: string;
    upstreamSessionId?: string;
    /** 本次请求实际采用的决定；显式授权消费一次后即失效。 */
    decision?: 'accept' | 'reject';
  };
  text: { text: string };
  tool_call: { callId: string; name: string; arguments?: unknown };
  tool_result: { callId: string; ok: boolean; result?: unknown; error?: string };
  usage: { inputTokens?: number; outputTokens?: number; costMicroYuan?: number };
  artifact: { path: string; kind?: string; size?: number };
  error: {
    code: string;
    message: string;
    retryable?: boolean;
    /** 结构化账号故障码；仅在能确定时给出。 */
    faultCode?: AgentFaultCode;
    /** 上游给出的重置时间（ISO 8601 UTC）；仅在可解析时给出。 */
    resetAt?: string;
  };
  done: {
    status: Exclude<RunLifecycleStatus, 'queued' | 'running'>;
    exitCode?: number | null;
    faultCode?: AgentFaultCode;
    resetAt?: string;
  };
}

interface RunEventEnvelope<K extends RunEventType> {
  id: string;
  runId: string;
  /** 同一 run 内严格递增，从 1 开始；用于 Last-Event-ID 重放。 */
  seq: number;
  type: K;
  at: string;
  payload: RunEventPayloads[K];
}

export type RunEvent = {
  [K in RunEventType]: RunEventEnvelope<K>;
}[RunEventType];

export type RunEventInput = {
  [K in RunEventType]: { type: K; payload: RunEventPayloads[K] };
}[RunEventType];
