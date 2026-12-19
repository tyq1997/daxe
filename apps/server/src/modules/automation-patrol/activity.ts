/**
 * TAN-11162 轮巡卡死识别。
 *
 * 一轮执行可能有四种证据：会话接收、首个响应、有效工具进展（工具调用/文件写入/提交）、
 * 验证子进程。心跳只说明通道还活着，不能用来无限续期。这里把“证据时间”和“是否卡死”
 * 做成纯函数，服务层只负责采集证据、持久化和停止/恢复动作。
 */

import { patrolTurnLimit } from './turn-limit.ts';

export const DEFAULT_EXECUTION_LIMITS = {
  /** 接收后多久仍无首个响应即视为卡死（长编译通常已有首个响应或工具调用）。 */
  firstResponseMs: 15 * 60_000,
  /** 首个响应/有效进展后，多久没有新的有效进展即视为卡死。 */
  progressSilenceMs: 25 * 60_000,
  /**
   * 构建/编译类事项的静默窗口：单次工具调用可能长时间没有新事件，
   * 用更长窗口区分“真的在编译”和“进程僵死”，但仍受 hardTimeoutMs 约束。
   */
  longBuildSilenceMs: 45 * 60_000,
  /** 单轮绝对硬超时，任何活动都不能突破。 */
  hardTimeoutMs: patrolTurnLimit(),
  /** 请求停止后等待原会话确认空闲的最长时间；超时转人工，不开第二会话。 */
  stopConfirmMs: 5 * 60_000,
} as const;

export type ExecutionLimits = {
  firstResponseMs: number;
  progressSilenceMs: number;
  longBuildSilenceMs: number;
  hardTimeoutMs: number;
  stopConfirmMs: number;
};

export type ProgressSource = 'response' | 'tool' | 'session' | 'worktree' | 'delivery' | 'verification';

export type VerificationTrace = {
  status: 'running' | 'passed' | 'failed' | 'git-checked';
  /** Git 检查结果只对本次交付有效，不代表项目测试通过。 */
  head?: string;
  startedAt: string;
  finishedAt?: string;
  detail?: string;
};

export type ExecutionTrace = {
  /** 接收：智能体已确认开始处理本回合。 */
  acceptedAt?: string;
  /** 首个响应：首个非空正文/工具事件。 */
  firstResponseAt?: string;
  /** 有效工具进展：工具调用、会话新消息、工作树变化、提交或验证子进程状态变化。 */
  lastProgressAt?: string;
  /** 最后活动：包含心跳与状态事件，仅用于展示，不参与卡死判定。 */
  lastActivityAt?: string;
  /** 心跳：只能证明通道存活。 */
  heartbeatAt?: string;
  progressSource?: ProgressSource;
  /** A snapshot may restamp the same response when the session metadata changes. */
  sessionProgressKey?: string;
  /** 工作树指纹，用于发现工具写入；只有变化时才算进展。 */
  worktree?: string;
  verification?: VerificationTrace;
  /** 最近一次卡死判定。 */
  stall?: {
    kind: 'no-first-response' | 'no-progress' | 'hard-timeout';
    detectedAt: string;
    evidence: string;
  };
  stopRequestedAt?: string;
  stopRequestedBy?: 'daxe' | 'user';
  stopConfirmedAt?: string;
  cancelRequestedAt?: string;
  delivery?: { head: string; at: string; recovered: boolean };
};

export type ExecutionActivityEvent = {
  kind: 'accepted' | 'response' | 'tool' | 'heartbeat' | 'verification-start' | 'verification-end';
  detail?: string;
  ok?: boolean;
  textLength?: number;
};

export type StallKind = NonNullable<ExecutionTrace['stall']>['kind'];

/** 构建/验证类事项允许更长的无事件窗口；普通事项维持默认窗口。 */
export function executionLimitsFor(limits: ExecutionLimits, text: string): ExecutionLimits {
  if (!/构建|编译|build|verify|typecheck|类型检查|全量测试/i.test(text)) return limits;
  return { ...limits, progressSilenceMs: Math.max(limits.progressSilenceMs, limits.longBuildSilenceMs) };
}

export type StallAssessment = {
  stalled: boolean;
  kind?: StallKind;
  evidence: string;
  heartbeatOnly: boolean;
  acceptedAt?: string;
  firstResponseAt?: string;
  lastProgressAt?: string;
  lastActivityAt?: string;
  elapsedMs: number;
  silenceMs?: number;
};

const timestamp = (value: string | undefined) => {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : undefined;
};

const latest = (...values: Array<string | undefined>) => {
  let result: { at: string; time: number } | undefined;
  for (const value of values) {
    const time = timestamp(value);
    if (time !== undefined && (!result || time > result.time)) result = { at: value!, time };
  }
  return result;
};

function duration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1_000);
  if (minutes >= 1) return `${minutes} 分 ${seconds} 秒`;
  return `${Math.max(0, seconds)} 秒`;
}

/**
 * 记录一条活动证据。心跳只更新最后活动；
 * 首个响应/工具/验证才续期“有效进展”，从而避免假活跃无限续期。
 */
export function recordExecutionActivity(trace: ExecutionTrace | undefined, event: ExecutionActivityEvent,
  at: string): ExecutionTrace {
  const next: ExecutionTrace = { ...(trace ?? {}), lastActivityAt: at };
  switch (event.kind) {
    case 'accepted':
      next.acceptedAt ??= at;
      break;
    case 'response':
    case 'tool':
      next.acceptedAt ??= at;
      next.firstResponseAt ??= at;
      next.lastProgressAt = at;
      next.progressSource = event.kind === 'tool' ? 'tool' : 'response';
      break;
    case 'heartbeat':
      next.heartbeatAt = at;
      break;
    case 'verification-start':
      next.acceptedAt ??= at;
      next.verification = { status: 'running', startedAt: at,
        ...(event.detail ? { detail: event.detail } : {}) };
      next.lastProgressAt = at;
      next.progressSource = 'verification';
      break;
    case 'verification-end':
      next.verification = {
        status: event.ok === false ? 'failed' : 'passed',
        startedAt: trace?.verification?.startedAt ?? at,
        finishedAt: at,
        ...(event.detail ? { detail: event.detail } : trace?.verification?.detail ? { detail: trace.verification.detail } : {}),
      };
      next.lastProgressAt = at;
      next.progressSource = 'verification';
      break;
  }
  return next;
}

/** 会话快照/工作树出现新证据时，续期有效进展。 */
export function recordProgress(trace: ExecutionTrace | undefined, at: string,
  source: Exclude<ProgressSource, 'response' | 'tool' | 'verification'>, detail?: string): ExecutionTrace {
  return {
    ...(trace ?? {}),
    acceptedAt: trace?.acceptedAt ?? at,
    firstResponseAt: trace?.firstResponseAt ?? at,
    lastProgressAt: at,
    lastActivityAt: at,
    progressSource: source,
    ...(source === 'worktree' && detail ? { worktree: detail } : {}),
  };
}

/**
 * 判定当前执行是否卡死。
 * - 硬超时优先级最高，任何心跳都不能突破。
 * - 验证子进程仍在运行视为有效进展（但同样不能突破硬超时）。
 * - 接收后无首个响应 → no-first-response。
 * - 有首个响应但长时间无工具/会话/工作树/提交进展 → no-progress；心跳不续期。
 */
export function evaluateExecution(trace: ExecutionTrace | undefined, now: Date,
  limits: ExecutionLimits = DEFAULT_EXECUTION_LIMITS): StallAssessment {
  const nowMs = now.getTime();
  const accepted = timestamp(trace?.acceptedAt);
  if (accepted === undefined) {
    return { stalled: false, evidence: '尚无接收回执，沿用旧的超时核对。', heartbeatOnly: false, elapsedMs: 0 };
  }
  const elapsedMs = nowMs - accepted;
  const firstResponse = timestamp(trace?.firstResponseAt);
  const verificationStart = trace?.verification?.status === 'running' ? trace.verification.startedAt : undefined;
  const progress = latest(trace?.lastProgressAt, trace?.firstResponseAt, verificationStart);
  const heartbeatOnly = timestamp(trace?.heartbeatAt) !== undefined &&
    (progress === undefined || timestamp(trace!.heartbeatAt)! > progress.time);
  const evidenceBase = {
    heartbeatOnly,
    ...(trace?.acceptedAt ? { acceptedAt: trace.acceptedAt } : {}),
    ...(trace?.firstResponseAt ? { firstResponseAt: trace.firstResponseAt } : {}),
    ...(trace?.lastProgressAt ? { lastProgressAt: trace.lastProgressAt } : {}),
    ...(trace?.lastActivityAt ? { lastActivityAt: trace.lastActivityAt } : {}),
    elapsedMs,
  };
  if (elapsedMs >= limits.hardTimeoutMs) {
    return { ...evidenceBase, stalled: true, kind: 'hard-timeout',
      evidence: `硬超时：本轮已运行 ${duration(elapsedMs)}，超过 ${Math.round(limits.hardTimeoutMs / 60_000)} 分钟上限。` };
  }
  if (trace?.verification?.status === 'running') {
    return { ...evidenceBase, stalled: false,
      evidence: `验证子进程运行中（${duration(nowMs - timestamp(trace.verification.startedAt)!)}）。` };
  }
  if (progress === undefined) {
    if (elapsedMs >= limits.firstResponseMs) {
      return { ...evidenceBase, stalled: true, kind: 'no-first-response',
        evidence: `接收后 ${duration(elapsedMs)} 仍无首个响应${heartbeatOnly ? '，仅收到心跳' : ''}。` };
    }
    return { ...evidenceBase, stalled: false,
      evidence: `等待首个响应（已 ${duration(elapsedMs)}）。` };
  }
  const silenceMs = nowMs - progress.time;
  if (silenceMs >= limits.progressSilenceMs) {
    return { ...evidenceBase, stalled: true, kind: 'no-progress', silenceMs,
      evidence: `最后有效进展在 ${duration(silenceMs)} 前，${heartbeatOnly ? '期间仅收到心跳' : '之后没有工具或提交证据'}。` };
  }
  return { ...evidenceBase, stalled: false, silenceMs,
    evidence: firstResponse === undefined ? '等待首个响应。' : `最近有效进展 ${duration(silenceMs)} 前。` };
}

// 兼容读屏/调试：返回可直接写日志的一行摘要。
export function describeTrace(trace: ExecutionTrace | undefined) {
  if (!trace) return '无活动记录';
  const fields = [
    trace.acceptedAt && `接收 ${trace.acceptedAt}`,
    trace.firstResponseAt && `首个响应 ${trace.firstResponseAt}`,
    trace.lastProgressAt && `有效进展 ${trace.lastProgressAt}（${trace.progressSource ?? '未知'}）`,
    trace.lastActivityAt && `最后活动 ${trace.lastActivityAt}`,
    trace.heartbeatAt && `心跳 ${trace.heartbeatAt}`,
    trace.verification && `验证 ${trace.verification.status} ${trace.verification.startedAt}`,
    trace.stopRequestedAt && `请求停止 ${trace.stopRequestedAt}`,
    trace.stopConfirmedAt && `确认停止 ${trace.stopConfirmedAt}`,
  ].filter(Boolean);
  return fields.length ? fields.join(' · ') : '无活动记录';
}

/** 判断 abort 原因是否来自 Daxe 的卡死处置。服务层用它决定阻塞原因与恢复按钮。 */
export class PatrolStalled extends Error {
  readonly evidence: string;
  readonly kind: StallKind;
  constructor(kind: StallKind, evidence: string) {
    super(`疑似卡死：${evidence}`);
    this.name = 'PatrolStalled';
    this.kind = kind;
    this.evidence = evidence;
  }
}

/** 用户显式取消本轮，不是超时，也不能被自动恢复。 */
export class PatrolCancelled extends Error {
  constructor(message = '用户已取消本轮执行') {
    super(message);
    this.name = 'PatrolCancelled';
  }
}
