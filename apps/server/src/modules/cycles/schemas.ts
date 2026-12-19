import { z } from 'zod';

/** TAN-11022：周期状态。active 由 now 与起止时间派生。 */
export const CYCLE_STATUSES = ['upcoming', 'active', 'completed'] as const;
export type CycleStatus = (typeof CYCLE_STATUSES)[number];

export const CARRYOVER_RULES = ['rollover', 'none'] as const;
export type CarryoverRule = (typeof CARRYOVER_RULES)[number];

export interface CycleView {
  id: string;
  teamId: string;
  name: string;
  number: number;
  startsAt: string;
  endsAt: string;
  timezone: string;
  status: CycleStatus;
  enabled: boolean;
  carryoverRule: CarryoverRule;
  /** 周期内事项总数。 */
  issueCount: number;
  /** 已完成事项数。 */
  completedCount: number;
  /** 进度 0..1。 */
  progress: number;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface CycleActivityView {
  id: string;
  kind: string;
  actorId: string;
  reason: string | null;
  createdAt: string;
}

export const CreateCycleSchema = z
  .object({
    teamId: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(120).optional(),
    startsAt: z.string().datetime({ offset: true }).optional(),
    endsAt: z.string().datetime({ offset: true }).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    cycleLengthDays: z.number().int().min(1).max(180).optional(),
    enabled: z.boolean().optional(),
    carryoverRule: z.enum(CARRYOVER_RULES).optional(),
  })
  .strict();
export type CreateCycleInput = z.infer<typeof CreateCycleSchema>;

export const UpdateCycleSchema = z
  .object({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    startsAt: z.string().datetime({ offset: true }).optional(),
    endsAt: z.string().datetime({ offset: true }).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
    carryoverRule: z.enum(CARRYOVER_RULES).optional(),
  })
  .strict();
export type UpdateCycleInput = z.infer<typeof UpdateCycleSchema>;

export const AddIssueSchema = z.object({
  issueId: z.string().trim().min(1).max(128),
  /** 传 null 表示从周期移除。 */
  cycleId: z.string().trim().min(1).max(128).nullable(),
  reason: z.string().trim().min(1).max(2000).optional(),
}).strict();
export type AddIssueInput = z.infer<typeof AddIssueSchema>;

/**
 * HTTP 手动结转：必须显式指定单个团队，不接受 now（时间只能由服务端注入）。
 * 全局结转与 now 仅通过内部入口 CycleService.rolloverInternal 供 cron/测试使用。
 */
export const RolloverSchema = z
  .object({
    teamId: z.string().trim().min(1).max(128),
  })
  .strict();
export type RolloverRequest = z.infer<typeof RolloverSchema>;

/** 内部结转入口参数（cron/测试）：可注入 now、可全局扫描所有团队。 */
export interface RolloverInput {
  now?: string;
  teamId?: string;
  /** 仅自动调度器使用：跳过这些已按团队暂停的团队；手工 HTTP 结转不受影响。 */
  skipTeamIds?: readonly string[];
}

export interface RolloverResult {
  processed: number;
  created: string[];
  moved: number;
  completed: number;
}

/** TAN-11022 返修：真实进程自动结转调度器的可观测状态。 */
export interface CycleSchedulerStatus {
  running: boolean;
  /** 查询范围内的有效暂停：进程级暂停或该团队暂停。 */
  paused: boolean;
  /** 运维配置的进程级暂停（DAEX_CYCLE_LOOP_PAUSED）。 */
  processPaused: boolean;
  /** 按团队运行时暂停（仅自动结转跳过该团队，手工结转不受影响）。 */
  teamPaused: boolean;
  tickMs: number;
  /** ISO 生效时间；null 表示立即生效。 */
  effectiveAt: string | null;
}

export class CycleServiceError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR';
  readonly details?: unknown;
  constructor(code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR', message: string, details?: unknown) {
    super(message);
    this.name = 'CycleServiceError';
    this.code = code;
    this.details = details;
  }
}
