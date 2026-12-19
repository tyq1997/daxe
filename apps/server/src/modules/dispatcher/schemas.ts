import { z } from 'zod';

/** 每个智能体的自动处理模式。 */
export const AUTO_PROCESS_MODES = ['off', 'assigned', 'labeled', 'all'] as const;
export type AutoProcessMode = (typeof AUTO_PROCESS_MODES)[number];

export const DispatchControlSchema = z.object({
  scope: z.enum(['global', 'agent', 'project']),
  refId: z.string().max(128).optional(),
  paused: z.boolean(),
});
export type DispatchControlInput = z.infer<typeof DispatchControlSchema>;

export const AgentAutoModeSchema = z.object({
  mode: z.enum(AUTO_PROCESS_MODES),
  /** labeled 模式下允许的标签 id 列表。 */
  labelIds: z.array(z.string().min(1).max(128)).max(50).optional(),
});
export type AgentAutoModeInput = z.infer<typeof AgentAutoModeSchema>;

export interface DispatchJobView {
  issueId: string;
  agentId: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped';
  attempts: number;
  leaseUntil: string | null;
  nextAttemptAt: string | null;
  runId: string | null;
  lastError: string | null;
  /** TAN-11029：这条指派是谁给的；label/all/schedule 的指派在失败后允许换执行者。 */
  assignmentSource: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchAuditView {
  id: string;
  issueId: string | null;
  agentId: string | null;
  action: string;
  detail: string | null;
  createdAt: string;
}

export interface DispatcherConfig {
  /** 调度 tick 间隔（默认 5s，测试可缩短）。 */
  tickMs: number;
  /** 租约时长（默认 60s，期间需要续租）。 */
  leaseMs: number;
  /** 租约过期回收阈值（默认 10min）。 */
  leaseExpireMs: number;
  /** 最大尝试次数（超过则打 needs-human 并停止）。 */
  maxAttempts: number;
  /** 指数退避基数（默认 30s）。 */
  backoffBaseMs: number;
  /** 失败后打上的标签名（不存在时自动创建）。 */
  needsHumanLabel: string;
}

export const DEFAULT_CONFIG: DispatcherConfig = {
  tickMs: 5_000,
  leaseMs: 60_000,
  leaseExpireMs: 10 * 60_000,
  maxAttempts: 2,
  backoffBaseMs: 30_000,
  needsHumanLabel: 'needs-human',
};

export const PRIORITY_RANK: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  normal: 2,
  low: 3,
  none: 4,
};

/** 已完成的 issue 状态：blocked_by 关联到这些状态时可派单。 */
export const TERMINAL_STATES = ['done', 'canceled'] as const;